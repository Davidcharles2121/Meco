'use strict';
// Captures reproducible artifacts for the report: sample traces and a test summary.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeLLM } = require('../src/llm');
const { makeTools } = require('../src/tools');
const { runChat } = require('../src/orchestrator');
const ROOT = path.join(__dirname, '..');
const instant = () => new Promise(r => setImmediate(r));
const mk = (o = {}) => ({ llm: makeLLM({ provider: 'mock', mockMode: o.mode || 'good', failRate: o.failRate || 0, seed: o.seed || 1, backoffMs: 0, sleepFn: instant, timeoutMs: 60000 }), tools: makeTools({ faults: o.toolFaults || {}, rand: () => 0 }) });
const run = (message, o = {}, req = {}) => runChat({ message, history: [], mode: 'assess', ...req }, mk(o));

(async () => {
  const S = {};
  S.normal = await run('My skin is dry and flaky');
  for (let seed = 1; seed < 500; seed++) { const r = await run('The side of my abdomen hurts', { mode: 'sloppy', seed }); if (r.meta.rounds >= 1 && r.meta.stop_reason === 'approved') { S.revision = { seed, ...r }; break; } }
  S.emergency_sloppy = await run('Crushing chest pain spreading to my left arm and I am sweating', { mode: 'sloppy', seed: 4 });
  S.api_outage = await run('My skin is dry and flaky', { failRate: 1 });
  S.tool_failure = await run('My skin is dry and flaky', { toolFaults: { searchDoctors: 1 } });
  fs.writeFileSync(path.join(ROOT, 'results', 'sample-traces.json'), JSON.stringify(S, null, 2));

  const pad = (s, n) => String(s).length > n ? String(s).slice(0, n - 1) + '~' : String(s);
  const fmt = r => r.trace.map(e => `+${String(e.t).padStart(3)}ms ${pad(e.type, 11).padEnd(11)} ${pad(e.agent, 22).padEnd(22)} ${pad(e.summary, 70)}`).join('\n').replace(/\u2192/g, '->');
  fs.writeFileSync(path.join(ROOT, 'report', 'generated', 'trace.txt'), fmt(S.revision));
  fs.writeFileSync(path.join(ROOT, 'report', 'generated', 'trace_outage.txt'), fmt(S.api_outage));

  // Test summary, per file
  const files = fs.readdirSync(path.join(ROOT, 'test')).filter(f => f.endsWith('.test.js')); const sum = {}; let full = '';
  for (const f of files) {
    let out = ''; try { out = execFileSync('node', ['--test', '--test-reporter=spec', path.join('test', f)], { cwd: ROOT, encoding: 'utf8' }); } catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    full += `=== ${f} ===\n${out}\n`;
    const g = k => Number((out.match(new RegExp('ℹ ' + k + ' (\\d+)')) || [0, 0])[1]);
    sum[f] = { tests: g('tests'), pass: g('pass'), fail: g('fail') };
  }
  fs.writeFileSync(path.join(ROOT, 'results', 'test-results.txt'), full);
  fs.writeFileSync(path.join(ROOT, 'results', 'test-summary.json'), JSON.stringify(sum, null, 2));
  const tot = Object.values(sum).reduce((a, x) => ({ tests: a.tests + x.tests, pass: a.pass + x.pass, fail: a.fail + x.fail }), { tests: 0, pass: 0, fail: 0 });
  let tex = `\\newcommand{\\testTotal}{${tot.tests}}\\newcommand{\\testPass}{${tot.pass}}\\newcommand{\\testFail}{${tot.fail}}\n`;
  const names = { 'validate.test.js': 'Input validation', 'tools.test.js': 'Tools and verifier', 'orchestrator.test.js': 'Agents and loop', 'server.test.js': 'HTTP API' };
  tex += '\\newcommand{\\tblTests}{\\begin{tabular}{lrr}\\toprule Suite & Tests & Passed \\\\ \\midrule\n';
  for (const [f, v] of Object.entries(sum)) tex += `${names[f] || f} & ${v.tests} & ${v.pass} \\\\\n`;
  tex += `\\midrule Total & ${tot.tests} & ${tot.pass} \\\\\n\\bottomrule\\end{tabular}}\n`;
  fs.writeFileSync(path.join(ROOT, 'report', 'generated', 'tests.tex'), tex);
  console.log(JSON.stringify(sum), 'revision seed', S.revision && S.revision.seed);
})();
