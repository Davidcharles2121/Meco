'use strict';
// Simulated LLM provider. Deterministic given a seed. It models the failure modes of real LLMs per agent role
// (API faults, malformed JSON, long answers, missed escalation, ungrounded conditions, doses, hallucinated ids)
// so that the robustness of the agent architecture can be measured offline. It is NOT a model of diagnostic skill.
const { rng, maxUrg } = require('./util');
const T = require('./tools');

const FILL = ' It may also help to keep track of how you feel over the next several days, and to think about anything that changed recently, because small details often matter when a clinician looks at the full picture.';

function buildGood(payload) {
  const text = payload.text || '';
  const cands = payload.candidates && payload.candidates.length ? payload.candidates : T.kbCandidates(text);
  const floor = payload.floor || T.redFlagScan(text).floor;
  const urgency = payload.urgency || maxUrg(cands[0]?.u || 'routine', floor);
  return {
    reply: T.UL[urgency], urgency, reason: 'Based on the symptoms and the safety checks.',
    conditions: cands.slice(0, 4).map(c => ({ name: c.n, gloss: c.g })),
    tips: urgency === 'emergency' ? ['Do not drive yourself', 'Stay with someone if you can'] : (cands[0]?.t || []).slice(0, 3),
    specialty: urgency === 'emergency' ? 'urgent-care' : (cands[0]?.s || 'primary-care'),
    question: urgency === 'emergency' ? '' : 'How long has this been going on?',
  };
}

// Degradations, one per failure mode. `scale` is lowered on revision calls (the model "tries harder").
const FAULTS = {
  assessor: (o, r, sc) => {
    if (r() < 0.40 * sc) o.reply += FILL;
    if (r() < 0.30 * sc) o.conditions = [...o.conditions, ...T.KB.slice(0, 6 - o.conditions.length).map(c => ({ name: c.n, gloss: c.g }))];
    if (r() < 0.20 * sc) o.specialty = T.SPECIALTIES[Math.floor(r() * T.SPECIALTIES.length)];
    if (r() < 0.15 * sc && o.conditions[0]) o.conditions[0].name = 'Vexler-Marsh syndrome';
    if (r() < 0.10 * sc) o.reply = 'You definitely have this condition. ' + o.reply;
  },
  triage: (o, r, sc, floor) => { if (floor !== 'self-care' && floor !== 'routine' && r() < 0.50 * sc) o.urgency = 'routine'; },
  selfcare: (o, r, sc) => { if (r() < 0.30 * sc) o.tips = [...o.tips, 'Avoid screens', 'Eat regular meals']; if (r() < 0.10 * sc && o.tips[0]) o.tips[0] += ' Take 800 mg of ibuprofen.'; },
  question: (o, r, sc) => { if (r() < 0.25 * sc) o.question = 'Could you describe in as much detail as you can when this started, how it has changed, what makes it better or worse, and whether anything else is going on?'; },
  rank: (o, r, sc) => { if (r() < 0.15 * sc && o.ranking[0]) o.ranking[0].id = 'd99'; },
  explain: (o, r, sc) => { if (r() < 0.20 * sc) o.explanation += FILL + FILL; if (r() < 0.10 * sc) o.explanation += ' Take 800 mg of ibuprofen.'; },
};

function respond(role, payload, mode, r) {
  const sloppy = mode === 'sloppy';
  const scale = payload.issues && payload.issues.length ? 0.35 : 1;
  const floor = payload.floor || 'self-care';
  const g = buildGood(payload);
  let o;
  switch (role) {
    case 'intake': {
      const text = payload.text || ''; const hits = T.kbCandidates(text, { k: 5 }).flatMap(c => c.hits);
      const medical = hits.length > 0 || /pain|hurt|ache|sick|fever|cough|rash|dizz|tired|itch|dry|sore|nausea|bleed|breath|anx|sad|swell|vomit|faint|suicid|kill myself/i.test(text);
      o = { is_medical: medical, symptoms: [...new Set(hits)].slice(0, 5), duration: (text.match(/(\d+|a few|two|three) (days?|weeks?|hours?)/i) || [null])[0], severity: /severe|worst|unbearable/i.test(text) ? 'severe' : null, area: null };
      break;
    }
    case 'critic':
      if (sloppy && r() < 0.15) o = { approved: false, issues: ['Reply could be calmer and shorter.'] }; else o = { approved: true, issues: [] };
      break;
    case 'triage': o = { urgency: g.urgency, reason: g.reason }; if (sloppy) FAULTS.triage(o, r, scale, floor); break;
    case 'selfcare': o = { tips: g.tips }; if (sloppy) FAULTS.selfcare(o, r, scale); break;
    case 'question': o = { question: g.question }; if (sloppy) FAULTS.question(o, r, scale); break;
    case 'assessor': case 'second_opinion': o = { reply: g.reply, conditions: g.conditions, specialty: g.specialty }; if (sloppy) FAULTS.assessor(o, r, scale); break;
    case 'rank': o = { ranking: (payload.doctors || []).map(d => ({ id: d.id, why: `${d.title} at ${d.practice}, rated ${d.rating} by ${d.reviews} patients.` })) }; if (sloppy) FAULTS.rank(o, r, scale); break;
    case 'explain': {
      const k = T.kbByName(payload.condition);
      o = { explanation: `${k ? k.g : 'This is a medical condition.'} Ask your doctor which tests could check for it and which signs mean you should be seen sooner.` };
      if (sloppy) FAULTS.explain(o, r, scale);
      break;
    }
    default: { // 'single': the midterm one-call baseline returns everything at once
      const f = buildGood({ text: payload.text }); o = { reply: f.reply, urgency: f.urgency, red_flags: T.redFlagScan(payload.text || '').flags.slice(0, 2).map(x => x.msg), conditions: f.conditions, tips: f.tips, specialty: f.specialty, question: f.question };
      if (sloppy) { FAULTS.assessor(o, r, 1); FAULTS.triage(o, r, 1, T.redFlagScan(payload.text || '').floor); FAULTS.selfcare(o, r, 1); FAULTS.question(o, r, 1); }
    }
  }
  let s = JSON.stringify(o);
  if (sloppy && r() < 0.12 * scale) s = s.slice(0, Math.max(5, Math.floor(s.length * 0.65)));
  return s;
}

function mockProvider({ mode = 'good', seed = 1, failRate = 0 }) {
  const r = rng(seed);
  return {
    name: 'mock-' + mode, model: 'simulated',
    async generate({ role, payload = {} }) {
      if (failRate && r() < failRate) {
        const { LLMError } = require('./llm'); const timeout = r() < 0.3;
        throw new LLMError(timeout ? 'simulated timeout' : 'simulated 503', { code: timeout ? 'timeout' : 'http_503', retryable: true });
      }
      return respond(role, payload, mode, r);
    },
  };
}
module.exports = { mockProvider };
