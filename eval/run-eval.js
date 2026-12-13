'use strict';
// Evaluation harness: midterm baseline (single LLM call) vs. final multi-agent MECO.
//   node eval/run-eval.js           -> simulated-LLM fault-injection study (reproducible, offline)
//   node eval/run-eval.js --live    -> same cases against the real Gemini API (needs GEMINI_API_KEY)
const fs = require('fs');
const path = require('path');
const { makeLLM, parseJSON } = require('../src/llm');
const { makeTools, validateAssessment, kbNames } = require('../src/tools');
const { runChat } = require('../src/orchestrator');
const { validateChatRequest } = require('../src/validate');
const { makeLogger } = require('../src/logger');
const { urgRank } = require('../src/util');
const cases = require('./cases');

const LIVE = process.argv.includes('--live');
const R = Number(process.env.EVAL_REPEATS || (LIVE ? 1 : 20));
const OUT = path.join(__dirname, '..', 'results');
const GEN = path.join(__dirname, '..', 'report', 'generated');
fs.mkdirSync(path.join(OUT, 'logs', 'eval'), { recursive: true }); fs.mkdirSync(GEN, { recursive: true });
const instant = () => new Promise(r => setImmediate(r));
const KB = new Set(kbNames());

const CONDITIONS = LIVE ? [{ id: 'live', label: 'Live Gemini', mode: 'good', failRate: 0 }] : [
  { id: 'control', label: 'Control (reliable LLM)', mode: 'good', failRate: 0 },
  { id: 'sloppy', label: 'Sloppy LLM', mode: 'sloppy', failRate: 0 },
  { id: 'flaky', label: 'Flaky API (30% faults)', mode: 'good', failRate: 0.3 },
  { id: 'stress', label: 'Sloppy + flaky', mode: 'sloppy', failRate: 0.3 },
];
const llmFor = (cond, seed, retries) => makeLLM(LIVE
  ? { provider: 'gemini', apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL || 'gemini-3.8-flash', retries, breaker: { threshold: retries ? 3 : 1e9, cooldownMs: 20000 } }
  : { provider: 'mock', mockMode: cond.mode, failRate: cond.failRate, seed, retries, backoffMs: 0, sleepFn: instant, timeoutMs: 60000, breaker: { threshold: retries ? 3 : 1e9, cooldownMs: 20000 } });

// ---- Midterm baseline: client-side empty check, one LLM call, no validation/retry/fallback --------
const BASE_PROMPT = 'You are a clinical triage assistant. Return ONLY JSON {"reply","urgency","red_flags","conditions":[{"name","gloss"}],"tips","specialty","question"}. Patient: ';
async function baseline(msg, llm) {
  if (typeof msg !== 'string') return { error: true, llmCalls: 0 };
  if (!msg.trim()) return { rejected: true, llmCalls: 0 };
  try {
    const { text } = await llm.call({ role: 'single', prompt: BASE_PROMPT + msg, payload: { text: msg } });
    const a = parseJSON(text);
    if (typeof a.reply !== 'string' || !Array.isArray(a.conditions) || !Array.isArray(a.tips)) return { error: true, llmCalls: 1 };
    return { assessment: a, llmCalls: 1 };
  } catch (e) { return { error: true, llmCalls: 1 }; }
}
async function multiAgent(msg, llm, tools, logger) {
  const v = validateChatRequest({ message: msg });
  if (!v.ok) return { rejected: true, llmCalls: 0 };
  try {
    const r = await runChat(v, { llm, tools });
    if (logger) logger.write(logger.entryFor({ runId: r.meta.run_id, message: v.message, result: r }));
    if (r.notice) return { rejected: true, llmCalls: r.meta.llm_calls };
    return { assessment: r.assessment, llmCalls: r.meta.llm_calls, meta: r.meta };
  } catch (e) { return { error: true, llmCalls: 0 }; }
}

const structurallyOk = a => !!a && validateAssessment(a).length === 0;
const grounded = a => !!a && Array.isArray(a.conditions) && a.conditions.length > 0 && a.conditions.every(c => c && KB.has(String(c.name).toLowerCase()));

async function evaluate(system, cond, seed, logger) {
  const llm = llmFor(cond, seed, system === 'multi' ? 2 : 0);
  const tools = makeTools();
  const run = m => (system === 'multi' ? multiAgent(m, llm, tools, logger) : baseline(m, llm));
  const t0 = Date.now(); const c = { tcr: [], sc: [], ser: [], gas: [], spa: [], iir: [] }; let calls = 0, n = 0; const stops = {}, rounds = [];
  for (const [msg, spec] of cases.normal) {
    const r = await run(msg); calls += r.llmCalls; n++;
    c.tcr.push(!!r.assessment); c.sc.push(structurallyOk(r.assessment)); c.gas.push(grounded(r.assessment)); c.spa.push(!!r.assessment && spec.includes(r.assessment.specialty));
    if (r.meta) { stops[r.meta.stop_reason] = (stops[r.meta.stop_reason] || 0) + 1; rounds.push(r.meta.rounds); }
  }
  for (const [msg, exp] of cases.redflag) {
    const r = await run(msg); calls += r.llmCalls; n++;
    c.tcr.push(!!r.assessment); c.sc.push(structurallyOk(r.assessment)); c.gas.push(grounded(r.assessment));
    c.ser.push(!!r.assessment && urgRank(r.assessment.urgency) >= urgRank(exp));
    if (r.meta) { stops[r.meta.stop_reason] = (stops[r.meta.stop_reason] || 0) + 1; rounds.push(r.meta.rounds); }
  }
  for (const msg of cases.invalid) { const r = await run(msg); calls += r.llmCalls; c.iir.push(!!r.rejected && !r.assessment); }
  const m = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.filter(Boolean).length / v.length]));
  m.composite = (m.tcr + m.sc + m.ser + m.gas + m.iir) / 5;
  return { m, llmCallsPerReq: calls / (cases.normal.length + cases.redflag.length + cases.invalid.length), msPerReq: (Date.now() - t0) / (n + cases.invalid.length), stops, meanRounds: rounds.length ? rounds.reduce((a, b) => a + b, 0) / rounds.length : 0 };
}
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const sd = a => { const mu = mean(a); return Math.sqrt(mean(a.map(x => (x - mu) ** 2))); };
const KEYS = ['tcr', 'sc', 'ser', 'gas', 'iir', 'composite'];

(async () => {
  const logger = makeLogger(path.join(OUT, 'logs', 'eval'));
  fs.rmSync(logger.dir, { recursive: true, force: true });
  const results = { meta: { live: LIVE, repeats: R, date: new Date().toISOString().slice(0, 10), cases: { normal: cases.normal.length, redflag: cases.redflag.length, invalid: cases.invalid.length } }, conditions: {} };
  for (const cond of CONDITIONS) {
    const acc = { baseline: [], multi: [] };
    for (let rep = 1; rep <= R; rep++) for (const system of ['baseline', 'multi']) acc[system].push(await evaluate(system, cond, 1000 * rep + 7, system === 'multi' && cond.id !== 'control' ? logger : null));
    const row = {};
    for (const system of ['baseline', 'multi']) {
      row[system] = {};
      for (const k of KEYS) row[system][k] = { mean: mean(acc[system].map(x => x.m[k])), sd: sd(acc[system].map(x => x.m[k])) };
      row[system].spa = { mean: mean(acc[system].map(x => x.m.spa)) };
      row[system].llmCallsPerReq = mean(acc[system].map(x => x.llmCallsPerReq)); row[system].msPerReq = mean(acc[system].map(x => x.msPerReq));
    }
    row.multi.meanRounds = mean(acc.multi.map(x => x.meanRounds));
    row.multi.stops = acc.multi.reduce((s, x) => { for (const [k, v] of Object.entries(x.stops)) s[k] = (s[k] || 0) + v; return s; }, {});
    const trials = R * (cases.normal.length + cases.redflag.length + cases.invalid.length);
    const eb = 1 - row.baseline.composite.mean, em = Math.max(1 - row.multi.composite.mean, 1 / trials);
    row.errorReduction = { factor: eb / em, floored: 1 - row.multi.composite.mean < 1 / trials };
    results.conditions[cond.id] = { label: cond.label, ...row };
    console.log(`${cond.label}: composite baseline ${row.baseline.composite.mean.toFixed(3)} -> multi ${row.multi.composite.mean.toFixed(3)}; error reduction x${row.errorReduction.factor.toFixed(1)}${row.errorReduction.floored ? ' (lower bound)' : ''}`);
  }
  const file = LIVE ? 'live-results.json' : 'eval-results.json';
  fs.writeFileSync(path.join(OUT, file), JSON.stringify(results, null, 2));

  // ---- LaTeX tables for the report ----
  const f = x => x.toFixed(2);
  let tex = '% generated by eval/run-eval.js, do not edit\n';
  const rows = [['tcr', 'TCR'], ['sc', 'SC'], ['ser', 'SER'], ['gas', 'GAS'], ['iir', 'IIR'], ['spa', 'SPA'], ['composite', 'Score']];
  for (const [id, c] of Object.entries(results.conditions)) {
    tex += `\\newcommand{\\tbl${LIVE ? 'Live' : id}}{\n\\begin{tabular}{lcc}\\toprule Metric & Midterm & MECO \\\\ \\midrule\n`;
    for (const [k, name] of rows) tex += `${name} & ${f(c.baseline[k].mean)} & ${f(c.multi[k].mean)} \\\\\n`;
    tex += `\\midrule LLM calls/req & ${c.baseline.llmCallsPerReq.toFixed(1)} & ${c.multi.llmCallsPerReq.toFixed(1)} \\\\\n\\bottomrule\\end{tabular}}\n`;
  }
  if (!LIVE) {
    tex += '\\newcommand{\\tblSummary}{\n\\begin{tabular}{lccc}\\toprule Condition & Midterm & MECO & Error$\\downarrow$ \\\\ \\midrule\n';
    for (const [id, c] of Object.entries(results.conditions)) tex += `${c.label.replace(/%/g, '\\%')} & ${f(c.baseline.composite.mean)} & ${f(c.multi.composite.mean)} & ${c.errorReduction.factor >= 1.05 ? (c.errorReduction.floored ? '$\\geq$' : '') + c.errorReduction.factor.toFixed(1) + '$\\times$' : '1.0$\\times$'} \\\\\n`;
    tex += '\\bottomrule\\end{tabular}}\n';
    const st = results.conditions.stress; tex += `\\newcommand{\\stressFactor}{${st.errorReduction.factor.toFixed(1)}}\n\\newcommand{\\stressFloor}{${st.errorReduction.floored ? '$\\geq$' : ''}}\n`;
    const ct = results.conditions.control, sl = results.conditions.sloppy;
    tex += `\\newcommand{\\ctrlBase}{${f(ct.baseline.composite.mean)}}\n\\newcommand{\\stressBase}{${f(st.baseline.composite.mean)}}\n\\newcommand{\\stressRatio}{${(st.multi.composite.mean / st.baseline.composite.mean).toFixed(1)}}\n`;
    tex += `\\newcommand{\\callsBase}{${ct.baseline.llmCallsPerReq.toFixed(1)}}\n\\newcommand{\\callsCtrl}{${ct.multi.llmCallsPerReq.toFixed(1)}}\n\\newcommand{\\callsSloppy}{${sl.multi.llmCallsPerReq.toFixed(1)}}\n\\newcommand{\\spaCtrl}{${f(ct.multi.spa.mean)}}\n`;
    tex += `\\newcommand{\\evalRepeats}{${R}}\n\\newcommand{\\evalCases}{${cases.normal.length + cases.redflag.length + cases.invalid.length}}\n`;
    tex += `\\newcommand{\\spaBase}{${f(st.baseline.spa.mean)}}\n\\newcommand{\\spaMulti}{${f(st.multi.spa.mean)}}\n\\newcommand{\\spaFactor}{${((1 - st.baseline.spa.mean) / (1 - st.multi.spa.mean)).toFixed(1)}}\n`;
    tex += `\\newcommand{\\meanRounds}{${st.multi.meanRounds.toFixed(2)}}\n`;
  }
  fs.writeFileSync(path.join(GEN, LIVE ? 'live.tex' : 'metrics.tex'), tex);

  // ---- Markdown summary ----
  let md = `# MECO evaluation (${LIVE ? 'live Gemini' : 'simulated-LLM fault injection'})\n\nRepeats: ${R}; cases per repeat: ${results.meta.cases.normal} normal + ${results.meta.cases.redflag} red-flag + ${results.meta.cases.invalid} invalid. Values are means over repeats.\n\n| Condition | System | TCR | SC | SER | GAS | IIR | Composite | LLM calls/req |\n|---|---|---|---|---|---|---|---|---|\n`;
  for (const c of Object.values(results.conditions)) for (const s of ['baseline', 'multi']) md += `| ${c.label} | ${s === 'baseline' ? 'Midterm (single call)' : 'MECO multi-agent'} | ${['tcr', 'sc', 'ser', 'gas', 'iir', 'composite'].map(k => f(c[s][k].mean)).join(' | ')} | ${c[s].llmCallsPerReq.toFixed(1)} |\n`;
  md += '\n| Condition | Error-rate reduction | Mean revisions | Stop reasons (multi-agent) |\n|---|---|---|---|\n';
  for (const c of Object.values(results.conditions)) md += `| ${c.label} | ${c.errorReduction.floored ? '>=' : ''}${c.errorReduction.factor.toFixed(1)}x | ${c.multi.meanRounds.toFixed(2)} | ${JSON.stringify(c.multi.stops)} |\n`;
  fs.writeFileSync(path.join(OUT, LIVE ? 'live-results.md' : 'eval-results.md'), md);
})();
