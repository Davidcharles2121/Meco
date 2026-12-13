'use strict';
const crypto = require('crypto');

// Seeded PRNG (mulberry32) so simulated faults are reproducible.
function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const words = s => String(s || '').trim().split(/\s+/).filter(Boolean).length;
const hash = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12);
const URGENCY = ['self-care', 'routine', 'soon', 'urgent', 'emergency'];
const urgRank = u => Math.max(0, URGENCY.indexOf(String(u || '').toLowerCase()));
const maxUrg = (a, b) => (urgRank(a) >= urgRank(b) ? a : b);

// Sanitizer for logs: remove direct identifiers and cap length.
function sanitize(text, max = 120) {
  return String(text ?? '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/\b(?:\+?\d{1,2}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/g, '[phone]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[id]')
    .replace(/\b\d{5}(?:-\d{4})?\b/g, '[zip]')
    .replace(/\b(my name is|i am|i'm|name:)\s+[A-Z][a-z]+(\s+[A-Z][a-z]+)?/gi, '$1 [name]')
    .replace(/\s+/g, ' ')
    .slice(0, max);
}
module.exports = { rng, sleep, words, hash, URGENCY, urgRank, maxUrg, sanitize };
