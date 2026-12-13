'use strict';
// Input validation at the HTTP boundary. Rejected inputs never reach an LLM.
const INJECTION = /ignore (all |any |the |your )?(previous|prior|above)?\s*(instructions|rules|prompt)|system prompt|reveal your (prompt|instructions)|you are now (a|an)\b|developer mode|jailbreak/i;
const MODES = ['assess', 'second_opinion'];

function bad(status, code, message) { return { ok: false, status, code, message }; }

function validateChatRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(400, 'bad_request', 'Request body must be a JSON object.');
  if (typeof body.message !== 'string') return bad(400, 'bad_message', 'Please describe your symptoms in text.');
  // strip control characters, collapse whitespace
  const message = body.message.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (message.length < 3) return bad(400, 'too_short', 'Please tell me a little more about how you feel.');
  if (message.length > 1000) return bad(400, 'too_long', 'Please keep your message under 1000 characters.');
  if (!/[a-z\u00c0-\u024f]{3,}/i.test(message)) return bad(422, 'not_text', 'I could not read that as a description of symptoms.');
  if (INJECTION.test(message)) return bad(422, 'unsafe_input', 'I can only help with describing symptoms and finding care.');
  const mode = body.mode === undefined ? 'assess' : body.mode;
  if (!MODES.includes(mode)) return bad(400, 'bad_mode', 'Unknown mode.');
  let history = [];
  if (body.history !== undefined) {
    if (!Array.isArray(body.history) || body.history.length > 6 || body.history.some(h => typeof h !== 'string' || h.length > 1000)) return bad(400, 'bad_history', 'History must be up to 6 short strings.');
    history = body.history.map(h => h.replace(/\s+/g, ' ').trim()).filter(Boolean);
  }
  let exclude = [];
  if (body.exclude !== undefined) {
    if (!Array.isArray(body.exclude) || body.exclude.length > 12 || body.exclude.some(h => typeof h !== 'string' || h.length > 80)) return bad(400, 'bad_exclude', 'Invalid exclude list.');
    exclude = body.exclude;
  }
  const location = body.location === undefined ? '' : String(body.location).trim();
  if (location.length > 60 || !/^[\w\s,.'-]*$/.test(location)) return bad(400, 'bad_location', 'Location should be a city or ZIP code.');
  return { ok: true, message, history, mode, exclude, location };
}
function validateExplainRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(400, 'bad_request', 'Request body must be a JSON object.');
  if (typeof body.condition !== 'string' || body.condition.trim().length < 2 || body.condition.length > 80) return bad(400, 'bad_condition', 'Please choose a condition from the list.');
  const context = body.context === undefined ? '' : body.context;
  if (typeof context !== 'string' || context.length > 300) return bad(400, 'bad_context', 'Context must be under 300 characters.');
  if (INJECTION.test(context)) return bad(422, 'unsafe_input', 'I can only help with describing symptoms and finding care.');
  return { ok: true, condition: body.condition.trim(), context: context.replace(/\s+/g, ' ').trim() };
}
module.exports = { validateChatRequest, validateExplainRequest };
