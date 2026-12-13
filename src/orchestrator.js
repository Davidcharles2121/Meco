'use strict';
// Coordinator: runs the agent pipeline with a feedback/revision loop, stopping rules and recovery rules.
// Flow: SafetyTool -> Intake -> KnowledgeTool -> Triage -> [Assessor | SelfCare | FollowUp] (parallel)
//       -> Verifier + SafetyCritic loop (revisions routed to the agent that owns each issue) -> Matcher -> DoctorRank.
const crypto = require('crypto');
const T = require('./tools');
const A = require('./agents');
const { ToolError } = T;

const DEFAULT_CFG = { maxRounds: 3, maxLLMCalls: 14, deadlineMs: 20000 };
const EMERGENCY_TIPS = ['Do not drive yourself', 'Stay with someone if you can'];
// Which agent owns which verifier issue (used to route revisions).
const OWNER = { urgency_floor: 'triage', schema_urgency: 'triage', dose: 'selfcare', tips_count: 'selfcare', tip_long: 'selfcare', schema_tips: 'selfcare', question_long: 'question' };

function makeTrace() {
  const t0 = Date.now(); const events = [];
  return { events, add(agent, type, summary, extra = {}) { events.push({ t: Date.now() - t0, agent, type, summary, ...extra }); } };
}

async function runChat(req, deps) {
  const cfg = { ...DEFAULT_CFG, ...(deps.cfg || {}) };
  const t0 = Date.now();
  const runId = crypto.randomBytes(4).toString('hex');
  const trace = makeTrace();
  const ctx = { llm: deps.llm, tools: deps.tools, trace, cfg, stats: { llmCalls: 0 } };
  const { message, history = [], mode = 'assess', exclude = [], location = '' } = req;
  const hasContext = history.length > 0 || !!req.lastReply;
  const relevant = h => T.redFlagScan(h).flags.length > 0 || ['symptom', 'self_care_request'].includes(T.classifyIntent(h));
  const scanText = history.filter(relevant).concat(message).join(' . ');
  const meta = { run_id: runId, mode, intent: null, rounds: 0, stop_reason: null, degraded: false, llm_calls: 0, ms: 0, floor: 'self-care' };
  const finish = r => { meta.llm_calls = ctx.stats.llmCalls; meta.ms = Date.now() - t0; return { ...r, meta, trace: trace.events }; };
  const budgetLeft = () => cfg.maxLLMCalls - ctx.stats.llmCalls;
  const timeUp = () => Date.now() - t0 >= cfg.deadlineMs;
  const stop = reason => { meta.stop_reason = reason; trace.add('Coordinator', 'stop', `stop: ${reason}`); };

  trace.add('Coordinator', 'handoff', 'Coordinator -> SafetyTool: scan for red flags');
  trace.add('SafetyTool', 'tool_call', 'redFlagScan');
  const { flags, floor } = T.redFlagScan(scanText);
  meta.floor = floor;
  trace.add('SafetyTool', 'tool_result', flags.length ? `floor=${floor}; flags: ${flags.map(f => f.id).join(', ')}` : 'no red flags');

  let intent = flags.length || req.forceAssessment || mode === 'second_opinion' ? 'symptom' : T.classifyIntent(message, { hasContext });
  trace.add('RouterTool', 'tool_result', `intent=${intent}`);
  const CHAT = ['greeting', 'health_question', 'self_care_request'];
  let intake = { is_medical: true, symptoms: [] };
  if (!CHAT.includes(intent) || intent === 'self_care_request') {
    trace.add('Coordinator', 'handoff', 'Coordinator -> IntakeAgent');
    intake = await A.intakeAgent(ctx, scanText);
    if (intent === 'off_topic' && !flags.length && intake.intent && intake.intent !== 'off_topic') intent = intake.intent;
    else if (intent === 'off_topic' && !flags.length && intake.is_medical) intent = 'symptom';
  }
  meta.intent = intent;
  if (intent === 'off_topic') {
    stop('not_medical');
    return finish({ intent, notice: { type: 'not_medical', message: 'I can help with health questions and symptoms. Try asking about exercise, sleep or stress, or tell me how you are feeling.' } });
  }
  if (CHAT.includes(intent)) {
    const cands = intent === 'self_care_request' ? T.kbCandidates(message, { k: 3 }) : [];
    trace.add('Coordinator', 'handoff', 'Coordinator -> ConversationAgent');
    let c;
    if (budgetLeft() < 1 || timeUp()) { c = { ...T.fallbackChat(intent, { candidates: cands }), fallback: true }; trace.add('Coordinator', 'recovery', 'budget or deadline reached; using built-in answer'); }
    else c = await A.conversationAgent(ctx, { message, history, lastReply: req.lastReply, intent, candidates: cands });
    let issues = c.fallback ? [] : T.validateChat(c);
    if (!c.fallback) trace.add('VerifierTool', 'critique', issues.length ? `${issues.length} issue(s): ${issues.map(i => i.id).join(', ')}` : 'verifier passed');
    let revisions = 0;
    if (issues.length && budgetLeft() >= 1 && !timeUp()) {
      revisions = 1; trace.add('Coordinator', 'revision', `revision 1/1 -> conversation: ${issues.map(i => i.msg).join('; ')}`.slice(0, 220));
      c = await A.conversationAgent(ctx, { message, history, lastReply: req.lastReply, intent, candidates: cands, previous: c, issues: issues.map(i => i.msg) });
      issues = c.fallback ? [] : T.validateChat(c);
    }
    const chat = T.enforceChat(c, intent, { candidates: cands });
    if (c.fallback || issues.length) meta.degraded = true;
    meta.rounds = revisions;
    stop(c.fallback ? 'chat_fallback' : issues.length ? 'chat_repaired' : revisions ? 'chat_revised' : 'chat_ok');
    return finish({ intent, chat });
  }

  trace.add('Coordinator', 'handoff', 'Coordinator -> KnowledgeTool: retrieve candidate conditions');
  trace.add('KnowledgeTool', 'tool_call', `kbCandidates(rare=${mode === 'second_opinion'}, exclude=${exclude.length})`);
  const candidates = T.kbCandidates(scanText, { rare: mode === 'second_opinion', exclude, k: 4 });
  trace.add('KnowledgeTool', 'tool_result', `${candidates.length} candidates: ${candidates.map(c => c.n).join('; ')}`);
  const candNames = candidates.map(c => c.n.toLowerCase());
  const candSpecs = [...new Set([...candidates.map(c => c.s), 'urgent-care', 'primary-care'])];
  const verify = a => T.validateAssessment(a, { floor, candidateNames: candNames, candidateSpecialties: candSpecs });
  const emergency = floor === 'emergency';
  const maxRevisions = emergency ? 1 : cfg.maxRounds;
  const base = { text: scanText, intake, candidates, floor, flags };

  let reason = null, urgency = null;
  const parts = { assessor: null, tips: null, question: null };
  let revisions = 0;

  // ---- Stage 1: Triage ----------------------------------------------------------------------
  if (budgetLeft() < 1) reason = 'llm_budget'; else if (timeUp()) reason = 'deadline';
  if (!reason) {
    trace.add('Coordinator', 'handoff', 'Coordinator -> TriageAgent');
    const tri = await A.triageAgent(ctx, base);
    urgency = tri.urgency;
  }

  // ---- Stage 2: parallel specialists ----------------------------------------------------------
  const callAssessor = async (previous, issues) => {
    for (let i = 0; i < 2; i++) {
      try { return await A.assessorAgent(ctx, { ...base, urgency, previous, issues, mode }); }
      catch (e) {
        if (e.code === 'bad_json' && i === 0 && budgetLeft() > 0) { trace.add('Coordinator', 'recovery', 'malformed JSON; asking the agent once more'); continue; }
        throw e;
      }
    }
  };
  if (!reason) {
    if (budgetLeft() < (emergency ? 1 : 3)) reason = 'llm_budget'; else if (timeUp()) reason = 'deadline';
  }
  if (!reason) {
    trace.add('Coordinator', 'handoff', `Coordinator -> ${emergency ? 'AssessorAgent' : (mode === 'second_opinion' ? 'SecondOpinionAgent' : 'AssessorAgent')}${emergency ? '' : ', SelfCareAgent, FollowUpAgent (parallel)'}`);
    const [a, tips, q] = await Promise.all([
      callAssessor().catch(e => ({ error: e })),
      emergency ? Promise.resolve(EMERGENCY_TIPS) : A.selfCareAgent(ctx, { ...base, urgency }),
      emergency ? Promise.resolve('') : A.followUpAgent(ctx, { ...base, urgency }),
    ]);
    if (a.error) { trace.add('Coordinator', 'recovery', `assessor unavailable (${a.error.code || 'error'}); switching to deterministic fallback`); reason = 'assessor_failed'; }
    else { parts.assessor = a; parts.tips = tips; parts.question = q; }
  }

  // ---- Stage 3: verification / critique / revision loop --------------------------------------
  const assemble = () => ({ reply: parts.assessor.reply, urgency, red_flags: flags.slice(0, 2).map(f => f.msg), conditions: parts.assessor.conditions, tips: parts.tips, specialty: parts.assessor.specialty, question: parts.question });
  let draft = null;
  while (!reason && parts.assessor) {
    draft = assemble();
    const vIssues = verify(draft);
    trace.add('VerifierTool', 'critique', vIssues.length ? `${vIssues.length} issue(s): ${vIssues.map(i => i.id).join(', ')}` : 'verifier passed');
    const owners = {};
    if (!vIssues.length) {
      if (emergency) { reason = 'emergency_fast_path'; break; }
      if (budgetLeft() < 1) { reason = 'llm_budget'; break; }
      trace.add('Coordinator', 'handoff', 'Coordinator -> SafetyCritic');
      const c = await A.criticAgent(ctx, { text: scanText, assessment: draft });
      trace.add('SafetyCritic', 'critique', c.approved ? 'approved' : `requested changes: ${c.issues.join('; ')}`);
      if (c.approved) { reason = 'approved'; break; }
      owners.assessor = c.issues.length ? c.issues : ['Make the reply calmer and shorter.'];
    } else for (const i of vIssues) (owners[OWNER[i.id] || 'assessor'] = owners[OWNER[i.id] || 'assessor'] || []).push(i.msg);
    if (revisions >= maxRevisions) { reason = 'max_rounds'; break; }
    const n = Object.keys(owners).length;
    if (budgetLeft() < n) { reason = 'llm_budget'; break; }
    if (timeUp()) { reason = 'deadline'; break; }
    revisions++;
    trace.add('Coordinator', 'revision', `revision ${revisions}/${maxRevisions} -> ${Object.keys(owners).join(', ')}: ${Object.values(owners).flat().join('; ')}`.slice(0, 220));
    await Promise.all(Object.entries(owners).map(async ([who, issues]) => {
      if (who === 'assessor') { try { parts.assessor = await callAssessor(parts.assessor, issues); } catch (e) { trace.add('Coordinator', 'recovery', `assessor revision failed (${e.code || 'error'}); keeping previous draft`); } }
      else if (who === 'selfcare') parts.tips = await A.selfCareAgent(ctx, { ...base, urgency, previous: parts.tips, issues });
      else if (who === 'question') parts.question = await A.followUpAgent(ctx, { ...base, urgency, previous: parts.question, issues });
      else if (who === 'triage') { const t = await A.triageAgent(ctx, { ...base, previous: urgency, issues }); urgency = t.urgency; }
    }));
  }
  meta.rounds = revisions;

  // ---- Finalization: deterministic repair guarantees a valid answer -----------------------------
  let final;
  const leftover = draft ? verify(draft) : [{ id: 'no_draft' }];
  if (!draft) { final = T.fallbackAssessment(scanText, { floor, exclude, rare: mode === 'second_opinion' }); meta.degraded = true; trace.add('Coordinator', 'recovery', 'using deterministic knowledge-base assessment'); }
  else if (leftover.length) { final = T.enforce(draft, { floor, candidates, text: scanText }); meta.degraded = true; trace.add('Coordinator', 'recovery', `deterministic repair applied for: ${leftover.map(i => i.id).join(', ')}`); }
  else final = draft;
  if (verify(final).length) { final = T.fallbackAssessment(scanText, { floor, exclude, rare: mode === 'second_opinion' }); meta.degraded = true; }
  final.urgency = String(final.urgency).toLowerCase();
  final.specialist = final.specialty;
  stop(reason);

  // ---- Matching and ranking ---------------------------------------------------------------------
  trace.add('Coordinator', 'handoff', 'Coordinator -> MatcherAgent');
  const m = await A.matcherAgent(ctx, { specialty: final.specialty, location });
  if (m.degraded) meta.degraded = true;
  let doctors = m.doctors;
  if (doctors.length > 1) {
    if (budgetLeft() >= 1 && !timeUp()) { trace.add('Coordinator', 'handoff', 'Coordinator -> DoctorRankAgent'); doctors = await A.rankAgent(ctx, { doctors, specialty: final.specialty, text: scanText, assessment: final }); }
    else trace.add('Coordinator', 'recovery', 'doctor ranking skipped (budget or deadline); keeping rating order');
  }
  return finish({ intent, assessment: final, doctors, flags });
}

// On-demand explanation for a condition the patient pressed (ExplainerAgent).
async function runExplain({ condition, context = '' }, deps) {
  const k = T.kbByName(condition);
  if (!k) throw new ToolError('Unknown condition', 400, 'unknown_condition');
  const trace = makeTrace();
  const ctx = { llm: deps.llm, tools: deps.tools, trace, cfg: deps.cfg || {}, stats: { llmCalls: 0 } };
  trace.add('Coordinator', 'handoff', 'Coordinator -> ExplainerAgent');
  const explanation = await A.explainerAgent(ctx, { condition: k.n, gloss: k.g, context });
  return { condition: k.n, explanation, trace: trace.events, meta: { llm_calls: ctx.stats.llmCalls } };
}
module.exports = { runChat, runExplain, DEFAULT_CFG };
