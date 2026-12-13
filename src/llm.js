'use strict';
// LLM access layer: providers (Gemini, simulated), retries with backoff, timeouts, circuit breaker, JSON repair.
const { sleep } = require('./util');
const { mockProvider } = require('./mock');

class LLMError extends Error {
  constructor(msg, { retryable = true, code = 'llm_error', status = 502 } = {}) { super(msg); this.retryable = retryable; this.code = code; this.status = status; }
}

function parseJSON(text) {
  let s = String(text ?? '').replace(/```json|```/gi, '').trim();
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) throw new LLMError('Response contained no JSON object', { code: 'bad_json', retryable: false });
  s = m[0];
  try { return JSON.parse(s); } catch (_) { /* try light repair */ }
  try { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1')); } catch (e) {
    throw new LLMError('Response was not valid JSON', { code: 'bad_json', retryable: false });
  }
}

function geminiProvider({ apiKey, model = 'gemini-3.8-flash', timeoutMs = 15000 }) {
  return {
    name: 'gemini', model,
    async generate({ prompt }) {
      if (!apiKey) throw new LLMError('GEMINI_API_KEY is not set', { retryable: false, code: 'no_key', status: 500 });
      let r;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.3 } }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) { throw new LLMError(e.name === 'TimeoutError' ? 'Gemini request timed out' : 'Network error calling Gemini', { code: e.name === 'TimeoutError' ? 'timeout' : 'network' }); }
      if (!r.ok) {
        const retryable = r.status === 429 || r.status >= 500;
        throw new LLMError(`Gemini HTTP ${r.status}`, { retryable, code: r.status === 429 ? 'rate_limited' : 'http_' + r.status, status: r.status });
      }
      const data = await r.json();
      const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
      if (!text) throw new LLMError('Empty Gemini response', { code: 'empty', retryable: true });
      return text;
    },
  };
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new LLMError('LLM call timed out', { code: 'timeout' })), Math.min(ms, 2 ** 31 - 1));
    promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

function makeLLM(opts = {}) {
  const { provider = 'mock', apiKey, model, mockMode = 'good', seed = 1, failRate = 0, timeoutMs = 15000, retries = 2, backoffMs = 200,
    breaker = { threshold: 3, cooldownMs: 20000 }, now = Date.now, sleepFn = sleep, tools } = opts;
  const p = opts.providerImpl || (provider === 'gemini' ? geminiProvider({ apiKey, model, timeoutMs }) : mockProvider({ mode: mockMode, seed, failRate, tools }));
  const st = { calls: 0, attempts: 0, retries: 0, failures: 0, consecutive: 0, openUntil: 0 };
  return {
    provider: p.name, model: p.model, stats: () => ({ ...st }),
    async call(args, emit = () => {}) {
      if (now() < st.openUntil) { emit({ type: 'recovery', summary: 'circuit breaker open, skipping LLM call' }); throw new LLMError('Circuit breaker open', { retryable: false, code: 'circuit_open', status: 503 }); }
      st.calls++;
      let lastErr;
      for (let i = 0; i <= retries; i++) {
        st.attempts++;
        try {
          const text = await withTimeout(p.generate(args), timeoutMs);
          st.consecutive = 0;
          return { text, attempts: i + 1 };
        } catch (e) {
          lastErr = e instanceof LLMError ? e : new LLMError(String(e.message || e));
          if (!lastErr.retryable || i === retries) break;
          st.retries++;
          emit({ type: 'recovery', summary: `retry ${i + 1}/${retries} after ${lastErr.code}` });
          await sleepFn(backoffMs * 2 ** i);
        }
      }
      st.failures++; st.consecutive++;
      if (st.consecutive >= breaker.threshold) { st.openUntil = now() + breaker.cooldownMs; st.consecutive = 0; emit({ type: 'recovery', summary: `circuit breaker opened for ${breaker.cooldownMs} ms` }); }
      throw lastErr;
    },
  };
}
module.exports = { makeLLM, LLMError, parseJSON };
