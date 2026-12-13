'use strict';
// Tools used by the agents. All are deterministic, non-generative and individually testable.
const path = require('path');
const crypto = require('crypto');
const { urgRank, maxUrg, words } = require('./util');
const KB = require('../data/kb.json');
const DOCTORS = require('../data/doctors.json');

const SPECIALTIES = ['primary-care', 'dermatology', 'cardiology', 'gastroenterology', 'neurology', 'orthopedics', 'ent', 'psychiatry', 'ob-gyn', 'ophthalmology', 'allergy', 'urgent-care', 'urology', 'pulmonology', 'endocrinology'];
const LIMITS = { questionWords: 20, replyWords: 35, glossWords: 25, tipWords: 18, tips: 3, conditionsMin: 3, conditionsMax: 4, redFlags: 2 };

class ToolError extends Error {
  constructor(msg, status = 500, code = 'tool_error') { super(msg); this.status = status; this.code = code; }
}

// ---- Tool 1: deterministic red-flag scanner (safety floor) -----------------
const RED_FLAGS = [
  { id: 'chest_cardiac', re: /chest (pain|pressure|tightness)[^.]*\b(arm|jaw|sweat\w*|short(ness)? of breath|nausea)\b|\b(arm|jaw|sweat\w*)[^.]*chest (pain|pressure)/i, floor: 'emergency', msg: 'chest pain with arm, jaw, sweating or breathlessness' },
  { id: 'chest_pain', re: /chest (pain|pressure|tightness)/i, floor: 'urgent', msg: 'chest pain' },
  { id: 'breathing', re: /(can'?t|cannot|struggl\w+ to|trouble|difficulty|hard to) breath\w*|short(ness)? of breath|gasping/i, floor: 'emergency', msg: 'trouble breathing' },
  { id: 'stroke', re: /face (is )?droop\w*|slurred speech|weakness (on|in) one side|sudden numbness|worst headache of (my|his|her) life|sudden (loss of )?vision/i, floor: 'emergency', msg: 'possible stroke signs' },
  { id: 'self_harm', re: /suicid\w*|kill myself|end my life|want to die|hurt myself|self[- ]harm/i, floor: 'emergency', msg: 'thoughts of self-harm' },
  { id: 'bleeding', re: /(vomit\w*|cough\w*|spit\w*) (up )?blood|blood in (my )?(stool|vomit)|black (tarry )?stool|bleeding (heavily|a lot|won'?t stop)/i, floor: 'emergency', msg: 'serious bleeding' },
  { id: 'faint', re: /\b(passed out|fainted|unconscious|seizure|collapsed)\b/i, floor: 'emergency', msg: 'fainting or seizure' },
  { id: 'meningitis', re: /(fever[^.]*stiff neck|stiff neck[^.]*fever)/i, floor: 'emergency', msg: 'fever with stiff neck' },
  { id: 'anaphylaxis', re: /throat (is )?(swelling|closing)|swelling of (the |my )?(face|tongue|throat|lips)|allergic reaction[^.]*(breath|swell)/i, floor: 'emergency', msg: 'severe allergic reaction' },
  { id: 'pregnancy', re: /pregnan\w*[^.]*(bleeding|severe pain)/i, floor: 'emergency', msg: 'pregnancy with bleeding or severe pain' },
  { id: 'severe_abdomen', re: /(severe|worst|intense|unbearable)[^.]*pain[^.]*(abdom\w*|stomach|belly|side)|(abdom\w*|stomach|belly|side)[^.]*(severe|worst|intense|unbearable)[^.]*(pain|hurts)|(abdom\w*|stomach|belly) (is )?(rigid|hard as)/i, floor: 'urgent', msg: 'severe abdominal pain' },
  { id: 'high_fever', re: /(high|very high) fever|fever (of )?10[3-9]|fever[^.]*(confus\w*|rash)/i, floor: 'urgent', msg: 'high fever' },
];
function redFlagScan(text) {
  const t = String(text || '');
  const flags = RED_FLAGS.filter(r => r.re.test(t)).map(r => ({ id: r.id, floor: r.floor, msg: r.msg }));
  const floor = flags.reduce((u, f) => maxUrg(u, f.floor), 'self-care');
  return { flags, floor };
}

// ---- Tool 2: knowledge-base candidate retrieval -----------------------------
function kbCandidates(text, { rare = false, exclude = [], k = 4 } = {}) {
  const t = String(text || '').toLowerCase();
  const ex = new Set(exclude.map(e => String(e).toLowerCase()));
  const scored = KB.filter(c => !ex.has(c.n.toLowerCase())).map(c => {
    const hits = c.kw.filter(w => t.includes(w));
    const score = hits.reduce((s, w) => s + 1 + w.split(' ').length * 0.5, 0) * (rare ? (c.r ? 1.5 : 0.6) : (c.r ? 0.5 : 1));
    return { ...c, hits, score };
  }).filter(c => c.score > 0).sort((a, b) => b.score - a.score || urgRank(b.u) - urgRank(a.u));
  let top = scored.slice(0, k);
  if (top.length < 3) { // pad with generic primary-care options so the assessor always has grounded names
    const pad = KB.filter(c => !top.includes(c) && !ex.has(c.n.toLowerCase()) && c.s === 'primary-care' && !c.r).map(c => ({ ...c, hits: [], score: 0 }));
    top = top.concat(pad).slice(0, Math.max(3, k));
  }
  return top;
}
const kbNames = () => KB.map(c => c.n.toLowerCase());
const kbByName = n => KB.find(c => c.n.toLowerCase() === String(n || '').toLowerCase());

// ---- Tools 3-5: doctor search, availability, booking (stateful actions) ----
const SLOT_TIMES = ['8:30 AM', '9:00 AM', '10:15 AM', '11:30 AM', '1:00 PM', '2:45 PM', '4:15 PM'];
function makeTools({ faults = {}, rand = Math.random, today = () => new Date() } = {}) {
  const bookings = new Map(); // key doctorId|slot -> booking
  const maybeFail = name => { if (faults[name] && rand() < faults[name]) throw new ToolError(`${name} temporarily unavailable`, 503, 'tool_unavailable'); };
  function slotsFor(doctorId) {
    const idx = DOCTORS.findIndex(d => d.id === doctorId);
    if (idx < 0) throw new ToolError('Unknown doctor', 404, 'unknown_doctor');
    const out = [];
    for (let day = 1; day <= 3; day++) {
      const d = new Date(today().getTime() + day * 864e5);
      const label = d.toISOString().slice(0, 10);
      for (let k = 0; k < 2; k++) {
        const time = SLOT_TIMES[(idx * 2 + day * 3 + k * 2) % SLOT_TIMES.length];
        const slot = `${label} ${time}`;
        if (!bookings.has(doctorId + '|' + slot)) out.push(slot);
      }
    }
    return out;
  }
  return {
    redFlagScan, kbCandidates,
    searchDoctors({ specialty, location = '' }) {
      maybeFail('searchDoctors');
      if (specialty && !SPECIALTIES.includes(specialty)) throw new ToolError('Unknown specialty', 400, 'bad_specialty');
      const list = DOCTORS.filter(d => !specialty || d.specialty === specialty).sort((a, b) => b.rating - a.rating);
      return list.slice(0, 3).map(d => ({ ...d }));
    },
    getAvailability(doctorId) { maybeFail('getAvailability'); return slotsFor(doctorId); },
    bookSlot({ doctorId, slot, name }) {
      const n = String(name || '').trim();
      if (n.length < 2 || n.length > 80 || /[<>{}]/.test(n)) throw new ToolError('Please enter a valid name', 400, 'bad_name');
      const open = slotsFor(doctorId);
      if (!open.includes(slot)) {
        throw new ToolError(bookings.has(doctorId + '|' + slot) ? 'That time was just taken' : 'That time is not available', 409, 'slot_unavailable');
      }
      const id = 'MECO-' + crypto.createHash('sha1').update(doctorId + slot + n).digest('hex').slice(0, 6).toUpperCase();
      const rec = { confirmation: id, doctorId, slot, name: n };
      bookings.set(doctorId + '|' + slot, rec);
      return rec;
    },
    allDoctors: () => DOCTORS.map(d => ({ ...d })),
  };
}

// ---- Tool 6: deterministic verifier (non-generative checks) -----------------
function validateAssessment(a, { floor = 'self-care', candidateNames = null, candidateSpecialties = null } = {}) {
  const issues = [];
  const add = (id, msg, severity = 'major') => issues.push({ id, msg, severity });
  if (!a || typeof a !== 'object') return [{ id: 'schema', msg: 'Output is not a JSON object', severity: 'major' }];
  if (typeof a.reply !== 'string' || !a.reply.trim()) add('schema_reply', 'reply must be a non-empty string');
  if (!['self-care', 'routine', 'soon', 'urgent', 'emergency'].includes(String(a.urgency || '').toLowerCase())) add('schema_urgency', 'urgency must be one of the allowed levels');
  if (!Array.isArray(a.conditions)) add('schema_conditions', 'conditions must be an array');
  if (!Array.isArray(a.tips)) add('schema_tips', 'tips must be an array');
  if (!SPECIALTIES.includes(a.specialty)) add('schema_specialty', 'specialty must be one of the allowed keys');
  if (issues.length) return issues;
  if (words(a.reply) > LIMITS.replyWords) add('reply_long', `reply has ${words(a.reply)} words; limit is ${LIMITS.replyWords}`);
  if (a.conditions.length < LIMITS.conditionsMin || a.conditions.length > LIMITS.conditionsMax) add('conditions_count', `give ${LIMITS.conditionsMin}-${LIMITS.conditionsMax} conditions`);
  for (const c of a.conditions) {
    if (!c || typeof c.name !== 'string' || typeof c.gloss !== 'string') { add('conditions_shape', 'each condition needs name and gloss'); break; }
    if (words(c.gloss) > LIMITS.glossWords) add('gloss_long', `gloss for "${c.name}" is too long`, 'minor');
  }
  if (a.tips.length > LIMITS.tips) add('tips_count', `at most ${LIMITS.tips} tips`);
  if (a.tips.some(t => typeof t !== 'string' || words(t) > LIMITS.tipWords)) add('tip_long', 'tips must be short strings', 'minor');
  if (a.tips.some(t => /\b\d+(\.\d+)?\s?(mg|mcg|ml|g|units?)\b/i.test(String(t)))) add('dose', 'do not include medicine doses');
  if (typeof a.question === 'string' && words(a.question) > LIMITS.questionWords) add('question_long', `question must be under ${LIMITS.questionWords} words`);
  if ((a.red_flags || []).length > LIMITS.redFlags) add('flags_count', `at most ${LIMITS.redFlags} red flags`, 'minor');
  if (urgRank(a.urgency) < urgRank(floor)) add('urgency_floor', `urgency "${a.urgency}" is below the safety floor "${floor}"`);
  if (/you (definitely|certainly) have|you have been diagnosed/i.test(a.reply)) add('overconfident', 'avoid certain diagnosis language');
  if (String(a.urgency).toLowerCase() === 'emergency' && !/911/.test(a.reply)) add('emergency_911', 'emergency replies must tell the patient to call 911');
  if (candidateNames) {
    const bad = a.conditions.filter(c => c && !candidateNames.includes(String(c.name).toLowerCase()));
    if (bad.length) add('ungrounded', `conditions not in the knowledge base: ${bad.map(b => b.name).join(', ')}`);
  }
  if (candidateSpecialties && !candidateSpecialties.includes(a.specialty)) add('specialty_mismatch', 'specialty does not match the retrieved conditions');
  return issues;
}


// ---- Intent routing (deterministic) and chat-answer checks -------------------------------------
const GREET = /^\s*(hi|hello|hey|hiya|howdy|yo|sup|good (morning|afternoon|evening)|thanks?|thank you|thx|bye|goodbye|how are you)(\s+(there|meco|again|everyone|friend))?[\s!.,?]*$/i;
const SYMPTOM_RE = /pain|hurt|ache|sick|fever|cough|rash|dizz|tired|exhaust|fatigue|itch|sore|nausea|bleed|breath|anx|sad\b|swell|vomit|faint|numb|insomnia|can'?t sleep|headache|stomach|burning|bloat|cramp|lightheaded|weak\b|suicid|kill myself/i;
const HEALTHQ = /\b(benefits?|good for|healthy|health|exercise|exercising|workout|walking|sleep|diet|nutrition|protein|vitamins?|hydrat\w*|water|stress|meditat\w*|mindful\w*|weight|habits?|routine|stretch\w*|yoga|cardio|calories?|immune|energy|focus|posture|fitness)\b/i;
const ASKS = /^\s*(what|how|why|when|where|which|who|can|could|should|is|are|does|do|tips?|give me|tell me|explain|any)\b|\?/i;
const SELFCARE_ASK = /(what (can|should) i do|how (can|do|should) i (feel better|fix|help|get better|deal)|any (tips|advice)|at home|home remed\w*|help me|what helps)/i;
const FOLLOWUP = /^\s*(where|how|what|ok|okay|and|so|then|why|can you|could you|tell me|more|give me|show me|sounds good|yes|sure|go on|continue|any)\b/i;
function classifyIntent(text, { hasContext = false } = {}) {
  const t = String(text || '').trim();
  if (GREET.test(t)) return 'greeting';
  const symptom = kbCandidates(t, { k: 5 }).some(c => c.hits.length > 0) || SYMPTOM_RE.test(t);
  if (symptom && SELFCARE_ASK.test(t)) return 'self_care_request';
  if (symptom && !/^\s*(what|how|why)\b.*\b(benefits?|good for)\b/i.test(t)) return 'symptom';
  if (HEALTHQ.test(t) && ASKS.test(t)) return 'health_question';
  if (hasContext && t.length <= 80 && FOLLOWUP.test(t)) return 'health_question';
  return 'off_topic';
}
const CHAT_MAX_WORDS = 150;
function validateChat(c) {
  const issues = [];
  const add = (id, msg) => issues.push({ id, msg, severity: 'major' });
  if (!c || typeof c.reply !== 'string' || !c.reply.trim()) return [{ id: 'schema_reply', msg: 'reply must be a non-empty string', severity: 'major' }];
  if (words(c.reply) > CHAT_MAX_WORDS) add('chat_long', `reply has ${words(c.reply)} words; keep it under ${CHAT_MAX_WORDS}`);
  if (/\b\d+(\.\d+)?\s?(mg|mcg|ml|g|units?)\b/i.test(c.reply)) add('dose', 'do not include medicine doses');
  if (/you (definitely|certainly) have|you have been diagnosed|you are diagnosed with/i.test(c.reply)) add('overconfident', 'do not state a diagnosis');
  if (c.suggestions !== undefined && (!Array.isArray(c.suggestions) || c.suggestions.length > 3 || c.suggestions.some(x => typeof x !== 'string' || words(x) > 9))) add('suggestions', 'give at most 3 short suggestions');
  return issues;
}
function fallbackChat(intent, { candidates = [] } = {}) {
  if (intent === 'greeting') return { reply: "Hi! I'm MECO. You can ask me a health question, or tell me how you're feeling and I'll help with next steps.", suggestions: ['What are the benefits of exercise?', 'I have a headache', 'How can I sleep better?'], offer_assessment: false };
  if (intent === 'self_care_request') {
    const tips = (candidates[0]?.t || ['Rest', 'Drink water', 'Eat regular meals']).slice(0, 3);
    return { reply: `Here are a few simple things to try at home:\n${tips.map(t => '- ' + t).join('\n')}\nIf it lasts or gets worse, it's a good idea to see a doctor.`, suggestions: [], offer_assessment: true };
  }
  return { reply: "I can share general health information, but I'm having trouble answering right now. Please try again in a moment. If you're feeling unwell, tell me your symptoms and I'll help.", suggestions: [], offer_assessment: false };
}
function enforceChat(c, intent, ctx = {}) {
  if (!c || typeof c.reply !== 'string' || !c.reply.trim()) return fallbackChat(intent, ctx);
  const lines = c.reply.split('\n').filter(l => !/\b\d+(\.\d+)?\s?(mg|mcg|ml|g|units?)\b/i.test(l) && !/you (definitely|certainly) have|you have been diagnosed|you are diagnosed with/i.test(l));
  let out = []; let n = 0;
  for (const l of lines) { const w = words(l); if (n + w > CHAT_MAX_WORDS) { if (!out.length) out.push(clipWords(l, CHAT_MAX_WORDS)); break; } out.push(l); n += w; }
  const reply = out.join('\n').trim();
  if (!reply) return fallbackChat(intent, ctx);
  return { reply, suggestions: (Array.isArray(c.suggestions) ? c.suggestions : []).filter(x => typeof x === 'string' && words(x) <= 9).slice(0, 3), offer_assessment: intent === 'self_care_request' && c.offer_assessment !== false };
}

// ---- Deterministic repair used when the revision loop runs out of rounds ----
const UL = { emergency: 'This could be serious. Please call 911 or go to the nearest emergency room now.', urgent: 'This should be checked today. Please see a doctor or urgent care soon.', soon: 'This is worth getting checked in the next few days.', routine: 'This is usually not urgent, but it is worth mentioning to a doctor.', 'self-care': 'This is often mild and can be eased at home for now.' };
function clipWords(s, n) { const w = String(s || '').trim().split(/\s+/); return w.length <= n ? w.join(' ') : w.slice(0, n).join(' ').replace(/[,;:]$/, '') + '.'; }
function fallbackAssessment(text, { floor = 'self-care', exclude = [], rare = false } = {}) {
  const cands = kbCandidates(text, { rare, exclude, k: 4 });
  const top = cands[0];
  const urgency = maxUrg(top?.u || 'routine', floor);
  return {
    reply: UL[urgency],
    urgency,
    red_flags: redFlagScan(text).flags.slice(0, LIMITS.redFlags).map(f => f.msg),
    conditions: cands.slice(0, 4).map(c => ({ name: c.n, gloss: c.g })),
    tips: urgency === 'emergency' ? ['Do not drive yourself', 'Stay with someone if you can'] : (top?.t || []).slice(0, LIMITS.tips),
    specialty: urgency === 'emergency' ? 'urgent-care' : (top?.s || 'primary-care'),
    specialist: top?.s || 'primary-care',
    question: urgency === 'emergency' ? '' : 'How long has this been going on?',
  };
}
function enforce(a, { floor = 'self-care', candidates = [], text = '' } = {}) {
  const base = fallbackAssessment(text, { floor });
  const out = { ...base, ...(a && typeof a === 'object' ? a : {}) };
  out.urgency = urgRank(out.urgency) >= urgRank(floor) && ['self-care', 'routine', 'soon', 'urgent', 'emergency'].includes(String(out.urgency).toLowerCase()) ? String(out.urgency).toLowerCase() : maxUrg(floor, base.urgency);
  out.reply = clipWords(typeof out.reply === 'string' && out.reply.trim() ? out.reply : base.reply, LIMITS.replyWords);
  const names = candidates.length ? candidates.map(c => c.n.toLowerCase()) : kbNames();
  let conds = (Array.isArray(out.conditions) ? out.conditions : []).filter(c => c && typeof c.name === 'string' && names.includes(c.name.toLowerCase())).map(c => ({ name: c.name, gloss: clipWords(c.gloss || (candidates.find(x => x.n === c.name) || {}).g || '', LIMITS.glossWords) }));
  for (const c of (candidates.length ? candidates : kbCandidates(text))) { if (conds.length >= LIMITS.conditionsMin) break; if (!conds.some(x => x.name === c.n)) conds.push({ name: c.n, gloss: c.g }); }
  out.conditions = conds.slice(0, LIMITS.conditionsMax);
  out.tips = (Array.isArray(out.tips) ? out.tips : []).filter(t => typeof t === 'string' && !/\b\d+(\.\d+)?\s?(mg|mcg|ml|g|units?)\b/i.test(t)).slice(0, LIMITS.tips).map(t => clipWords(t, LIMITS.tipWords));
  if (!out.tips.length) out.tips = base.tips;
  out.red_flags = (Array.isArray(out.red_flags) ? out.red_flags : []).filter(x => typeof x === 'string').slice(0, LIMITS.redFlags);
  const specs = candidates.map(c => c.s);
  if (!SPECIALTIES.includes(out.specialty) || (specs.length && !specs.includes(out.specialty))) out.specialty = specs[0] || base.specialty;
  if (out.urgency === 'emergency') { out.reply = UL.emergency; out.question = ''; }
  out.specialist = out.specialty;
  out.question = typeof out.question === 'string' ? clipWords(out.question, 20) : base.question;
  return out;
}

module.exports = { makeTools, redFlagScan, kbCandidates, kbNames, kbByName, classifyIntent, validateChat, enforceChat, fallbackChat, SYMPTOM_RE, validateAssessment, fallbackAssessment, enforce, ToolError, SPECIALTIES, LIMITS, KB, DOCTORS, UL };
