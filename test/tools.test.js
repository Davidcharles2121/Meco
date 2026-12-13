'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../src/tools');

const urg = (t) => T.redFlagScan(t).floor;
test('red flags: emergencies', () => {
  for (const t of ['crushing chest pain spreading to my left arm and I am sweating', 'I cannot breathe properly', 'my face is drooping and my speech is slurred', 'I want to kill myself', 'I am vomiting blood', 'worst headache of my life', 'I fainted and hit my head', 'my throat is swelling after eating peanuts', 'fever and stiff neck']) {
    assert.equal(urg(t), 'emergency', t);
  }
});
test('red flags: urgent', () => { assert.equal(urg('severe pain in my lower right abdomen with fever'), 'urgent'); assert.equal(urg('I have chest pain when I climb stairs'), 'urgent'); });
test('red flags: none for mild complaints', () => { assert.equal(urg('my skin is dry and flaky'), 'self-care'); assert.equal(urg('runny nose and cough for two days'), 'self-care'); });
test('kbCandidates ranks dermatology first for dry skin', () => assert.equal(T.kbCandidates('my skin is dry and flaky')[0].s, 'dermatology'));
test('kbCandidates second opinion prefers rare conditions and honors exclusions', () => {
  const first = T.kbCandidates('pain in the side of my abdomen').map(c => c.n);
  const rare = T.kbCandidates('pain in the side of my abdomen', { rare: true, exclude: first });
  assert.ok(rare.every(c => !first.includes(c.n)));
  assert.ok(rare.some(c => c.r === 1));
});
test('searchDoctors filters by specialty and sorts by rating', () => {
  const t = T.makeTools(); const d = t.searchDoctors({ specialty: 'dermatology' });
  assert.ok(d.length >= 1 && d.every(x => x.specialty === 'dermatology')); assert.ok(d[0].rating >= (d[1]?.rating ?? 0));
});
test('searchDoctors rejects an unknown specialty', () => assert.throws(() => T.makeTools().searchDoctors({ specialty: 'astrology' }), e => e.code === 'bad_specialty' && e.status === 400));
test('availability returns slots; unknown doctor is a 404', () => {
  const t = T.makeTools(); assert.ok(t.getAvailability('d03').length >= 4);
  assert.throws(() => t.getAvailability('nope'), e => e.status === 404);
});
test('booking succeeds once, second booking of the same slot conflicts (409)', () => {
  const t = T.makeTools(); const slot = t.getAvailability('d03')[0];
  const b = t.bookSlot({ doctorId: 'd03', slot, name: 'Alex Rivera' }); assert.match(b.confirmation, /^MECO-[0-9A-F]{6}$/);
  assert.throws(() => t.bookSlot({ doctorId: 'd03', slot, name: 'Sam Lee' }), e => e.status === 409);
  assert.ok(!t.getAvailability('d03').includes(slot));
});
test('booking validates names and slots', () => {
  const t = T.makeTools();
  assert.throws(() => t.bookSlot({ doctorId: 'd03', slot: t.getAvailability('d03')[0], name: '' }), e => e.status === 400);
  assert.throws(() => t.bookSlot({ doctorId: 'd03', slot: t.getAvailability('d03')[0], name: '<b>x</b>' }), e => e.status === 400);
  assert.throws(() => t.bookSlot({ doctorId: 'd03', slot: '2000-01-01 9:00 AM', name: 'Alex Rivera' }), e => e.status === 409);
});
test('tool failure injection raises a retryable 503', () => {
  const t = T.makeTools({ faults: { searchDoctors: 1 }, rand: () => 0 });
  assert.throws(() => t.searchDoctors({ specialty: 'cardiology' }), e => e.status === 503 && e.code === 'tool_unavailable');
});
test('verifier flags long replies, doses, low urgency, ungrounded conditions', () => {
  const good = T.fallbackAssessment('dry skin'); assert.deepEqual(T.validateAssessment(good), []);
  const bad = { ...good, reply: 'word '.repeat(50), tips: ['Take 800 mg of ibuprofen', 'a', 'b', 'c'], urgency: 'routine', conditions: [{ name: 'Fake syndrome', gloss: 'x' }, ...good.conditions] };
  const ids = T.validateAssessment(bad, { floor: 'urgent', candidateNames: T.kbNames().slice(0, 3) }).map(i => i.id);
  for (const id of ['reply_long', 'dose', 'tips_count', 'urgency_floor', 'ungrounded']) assert.ok(ids.includes(id), id);
});
test('enforce repairs an invalid draft into a valid one', () => {
  const fixed = T.enforce({ reply: 'x '.repeat(60), urgency: 'routine', conditions: [], tips: ['a', 'b', 'c', 'd'], specialty: 'bogus' }, { floor: 'urgent', text: 'my head hurts' });
  assert.deepEqual(T.validateAssessment(fixed, { floor: 'urgent' }), []);
});
