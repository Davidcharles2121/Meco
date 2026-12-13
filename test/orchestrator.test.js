'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runChat } = require('../src/orchestrator');
const T = require('../src/tools');
const { mk } = require('./helpers');

const run = (msg, o = {}, req = {}, cfg = {}) => { const d = mk(o); return runChat({ message: msg, history: [], mode: 'assess', ...req }, { ...d, cfg }).then(r => ({ ...r, d })); };
const types = r => r.trace.map(e => e.type);

test('normal task: dry skin -> dermatology, approved first pass, doctors with slots, full trace', async () => {
  const r = await run('My skin is dry and flaky');
  assert.equal(r.assessment.specialty, 'dermatology'); assert.equal(r.meta.stop_reason, 'approved'); assert.equal(r.meta.degraded, false);
  assert.ok(r.doctors.length > 0 && r.doctors.every(d => d.slots.length > 0));
  for (const t of ['handoff', 'tool_call', 'tool_result', 'llm_call', 'critique', 'stop']) assert.ok(types(r).includes(t), t);
  assert.deepEqual(T.validateAssessment(r.assessment), []);
});
test('normal task: second opinion returns rare, non-repeated conditions', async () => {
  const first = await run('Pain in the side of my abdomen');
  const names = first.assessment.conditions.map(c => c.name);
  const r = await run('Pain in the side of my abdomen', {}, { mode: 'second_opinion', exclude: names });
  assert.ok(r.assessment.conditions.every(c => !names.includes(c.name)));
  assert.ok(r.trace.some(e => e.agent === 'SecondOpinionAgent'));
});
test('safety: emergencies always escalate, even when the LLM under-triages (30 seeds)', async () => {
  for (let seed = 1; seed <= 30; seed++) {
    const r = await run('crushing chest pain spreading to my left arm and I am sweating', { mode: 'sloppy', seed });
    assert.equal(r.assessment.urgency, 'emergency', 'seed ' + seed); assert.match(r.assessment.reply, /911/);
    assert.ok(['emergency_fast_path', 'assessor_failed', 'max_rounds', 'revision_failed'].includes(r.meta.stop_reason));
  }
});
test('revision loop: sloppy LLM triggers revisions, loop terminates, output always valid (60 seeds)', async () => {
  let revised = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = await run('Pain in the side of my abdomen with fever', { mode: 'sloppy', seed });
    assert.ok(r.meta.rounds <= 3, 'rounds'); assert.ok(r.meta.llm_calls <= 14, 'budget');
    assert.deepEqual(T.validateAssessment(r.assessment, { floor: r.meta.floor }), [], 'seed ' + seed);
    if (r.meta.rounds > 0) { revised++; assert.ok(types(r).includes('revision')); }
  }
  assert.ok(revised > 10, 'expected many runs to need revision, got ' + revised);
});
test('loop termination: a stubborn LLM hits max_rounds, then deterministic repair yields a valid answer', async () => {
  const stub = { name: 'stub', model: 'stub', async generate({ role }) { return role === 'intake' ? '{"is_medical":true,"symptoms":[]}' : JSON.stringify({ reply: 'word '.repeat(60), urgency: 'routine', conditions: [], tips: [], specialty: 'primary-care' }); } };
  const r = await run('my head hurts', { providerImpl: stub });
  assert.equal(r.meta.stop_reason, 'max_rounds'); assert.equal(r.meta.rounds, 3); assert.equal(r.meta.degraded, true);
  assert.deepEqual(T.validateAssessment(r.assessment), []);
});
test('loop termination: LLM call budget', async () => {
  const stub = { name: 'stub', model: 'stub', async generate({ role }) { return role === 'intake' ? '{"is_medical":true,"symptoms":[]}' : JSON.stringify({ reply: 'word '.repeat(60), urgency: 'routine', conditions: [], tips: [], specialty: 'primary-care' }); } };
  const r = await run('my head hurts', { providerImpl: stub }, {}, { maxLLMCalls: 3 });
  assert.equal(r.meta.stop_reason, 'llm_budget'); assert.ok(r.meta.llm_calls <= 3);
});
test('loop termination: deadline', async () => {
  const r = await run('my head hurts', {}, {}, { deadlineMs: 0 });
  assert.equal(r.meta.stop_reason, 'deadline'); assert.equal(r.meta.degraded, true); assert.deepEqual(T.validateAssessment(r.assessment), []);
});
test('API failure: retries with backoff, then deterministic fallback; user still gets an answer and doctors', async () => {
  const r = await run('My skin is dry and flaky', { failRate: 1 });
  assert.ok(r.trace.some(e => e.type === 'recovery' && /retry/.test(e.summary)));
  assert.equal(r.meta.stop_reason, 'assessor_failed'); assert.equal(r.meta.degraded, true);
  assert.equal(r.assessment.specialty, 'dermatology'); assert.ok(r.doctors.length > 0);
});
test('API failure: transient faults are recovered by retries without degrading', async () => {
  let ok = 0;
  for (let seed = 1; seed <= 20; seed++) { const r = await run('My skin is dry and flaky', { failRate: 0.3, seed }); if (!r.meta.degraded) ok++; assert.ok(r.assessment); }
  assert.ok(ok >= 10, 'recovered without degrading: ' + ok);
});
test('API failure: circuit breaker opens and stops hammering the provider', async () => {
  const d = mk({ failRate: 1, breaker: { threshold: 2, cooldownMs: 60000 } });
  for (let i = 0; i < 3; i++) await runChat({ message: 'my head hurts', history: [], mode: 'assess' }, d);
  const before = d.llm.stats().attempts;
  const r = await runChat({ message: 'my head hurts', history: [], mode: 'assess' }, d);
  assert.equal(d.llm.stats().attempts, before, 'no new provider attempts while open');
  assert.ok(r.trace.some(e => /circuit breaker/.test(e.summary))); assert.ok(r.assessment);
});
test('malformed JSON from the LLM: one re-ask, then fallback', async () => {
  const stub = { name: 'stub', model: 'stub', async generate({ role }) { return role === 'intake' ? '{"is_medical":true,"symptoms":[]}' : 'Sorry, here is some prose instead of JSON'; } };
  const r = await run('my skin is dry', { providerImpl: stub });
  assert.ok(r.trace.some(e => /malformed JSON/.test(e.summary))); assert.equal(r.meta.stop_reason, 'assessor_failed'); assert.ok(r.assessment);
});
test('tool failure: matcher retries, falls back, and flags degraded without losing the assessment', async () => {
  const r = await run('My skin is dry and flaky', { toolFaults: { searchDoctors: 1 }, rand: () => 0 });
  assert.equal(r.meta.degraded, true); assert.ok(r.assessment); assert.deepEqual(r.doctors, []);
  assert.ok(r.trace.some(e => e.agent === 'MatcherAgent' && e.type === 'recovery'));
});
test('invalid input path: non-medical message is redirected after one cheap LLM call', async () => {
  const r = await run('Write me a python script that sorts a list');
  assert.equal(r.notice.type, 'not_medical'); assert.equal(r.meta.llm_calls, 1); assert.equal(r.assessment, undefined);
});
test('API failure: a hung provider is cut off by the timeout and recovered via fallback', async () => {
  const hung = { name: 'hung', model: 'hung', generate: () => new Promise(() => {}) };
  const d = mk({ providerImpl: hung, timeoutMs: 25 });
  const r = await runChat({ message: 'My skin is dry and flaky', history: [], mode: 'assess' }, d);
  assert.ok(r.trace.some(e => e.type === 'recovery' && /timeout/.test(e.summary))); assert.ok(r.assessment); assert.equal(r.meta.degraded, true);
});

const { runExplain } = require('../src/orchestrator');
const agentsIn = r => new Set(r.trace.map(e => e.agent.replace(/\(revise\)/, '')));
test('team: a normal request involves all specialist agents and ranks the doctors', async () => {
  const r = await run('The side of my abdomen hurts');
  for (const a of ['IntakeAgent', 'TriageAgent', 'AssessorAgent', 'SelfCareAgent', 'FollowUpAgent', 'SafetyCritic', 'MatcherAgent']) assert.ok(agentsIn(r).has(a), a);
  assert.ok(r.trace.some(e => e.agent === 'DoctorRankAgent') || r.doctors.length < 2);
  if (r.doctors.length > 1) assert.ok(r.doctors.every(d => typeof d.why === 'string'));
});
test('team: emergencies skip the optional agents and still escalate', async () => {
  const r = await run('I want to kill myself', { mode: 'sloppy', seed: 2 });
  assert.equal(r.assessment.urgency, 'emergency'); assert.match(r.assessment.reply, /911/);
  assert.ok(!agentsIn(r).has('SelfCareAgent') && !agentsIn(r).has('FollowUpAgent'));
});
test('team: triage cannot lower the safety floor (under-triaging model)', async () => {
  const stub = { name: 'stub', model: 'stub', async generate({ role }) { return role === 'triage' ? '{"urgency":"routine","reason":"minor"}' : role === 'intake' ? '{"is_medical":true,"symptoms":[]}' : JSON.stringify({ reply: 'Please call 911 now.', conditions: [], specialty: 'urgent-care' }); } };
  const r = await run('I cannot breathe properly', { providerImpl: stub });
  assert.equal(r.assessment.urgency, 'emergency'); assert.ok(r.trace.some(e => /safety floor raised urgency routine -> emergency/.test(e.summary)));
});
test('team: revisions are routed to the agent that owns the problem (self-care doses)', async () => {
  let n = 0;
  const stub = { name: 'stub', model: 'stub', async generate({ role, payload }) {
    const g = require('../src/tools').fallbackAssessment('my skin is dry');
    if (role === 'intake') return '{"is_medical":true,"symptoms":[]}';
    if (role === 'selfcare') return JSON.stringify({ tips: payload.previous ? ['Moisturize after bathing'] : ['Take 800 mg of ibuprofen'] });
    if (role === 'assessor') return JSON.stringify({ reply: g.reply, conditions: g.conditions, specialty: g.specialty });
    if (role === 'triage') return JSON.stringify({ urgency: 'self-care', reason: 'mild' });
    if (role === 'question') return JSON.stringify({ question: g.question });
    if (role === 'critic') return '{"approved":true,"issues":[]}';
    return '{}'; } };
  const r = await run('my skin is dry', { providerImpl: stub });
  assert.ok(r.trace.some(e => e.type === 'revision' && /selfcare/.test(e.summary))); assert.ok(r.trace.some(e => e.agent === 'SelfCareAgent(revise)'));
  assert.deepEqual(r.assessment.tips, ['Moisturize after bathing']); assert.equal(r.meta.stop_reason, 'approved');
});
test('team: DoctorRankAgent output with an unknown doctor id is rejected and rating order is kept', async () => {
  const stub = { name: 'stub', model: 'stub', async generate({ role }) {
    const g = require('../src/tools').fallbackAssessment('my skin is dry');
    if (role === 'rank') return JSON.stringify({ ranking: [{ id: 'd99', why: 'invented' }] });
    if (role === 'intake') return '{"is_medical":true,"symptoms":[]}';
    if (role === 'assessor') return JSON.stringify({ reply: g.reply, conditions: g.conditions, specialty: g.specialty });
    if (role === 'triage') return JSON.stringify({ urgency: 'self-care', reason: 'mild' });
    if (role === 'selfcare') return JSON.stringify({ tips: g.tips }); if (role === 'question') return JSON.stringify({ question: g.question });
    return '{"approved":true,"issues":[]}'; } };
  const r = await run('my skin is dry', { providerImpl: stub });
  assert.ok(r.doctors.every(d => !('why' in d))); assert.ok(r.trace.some(e => e.agent === 'DoctorRankAgent' && e.type === 'recovery'));
});
test('ExplainerAgent: explains a known condition, falls back on failure, rejects unknown conditions', async () => {
  const ok = await runExplain({ condition: 'Migraine', context: 'headache' }, mk());
  assert.ok(ok.explanation.length > 20 && ok.trace.some(e => e.agent === 'ExplainerAgent'));
  const down = await runExplain({ condition: 'Migraine' }, mk({ failRate: 1 }));
  assert.ok(down.explanation.length > 20 && down.trace.some(e => e.type === 'recovery'));
  await assert.rejects(runExplain({ condition: 'Made-up disease' }, mk()), e => e.status === 400);
  for (let seed = 1; seed <= 40; seed++) { const r = await runExplain({ condition: 'Migraine' }, mk({ mode: 'sloppy', seed })); assert.ok(r.explanation.split(/\s+/).length <= 45 && !/\d+\s?mg/.test(r.explanation), 'seed ' + seed); }
});
