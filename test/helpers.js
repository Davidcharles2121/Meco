'use strict';
const { makeLLM } = require('../src/llm');
const { makeTools } = require('../src/tools');
const instant = () => new Promise(r => setImmediate(r));
// Mock LLM with instant backoff so tests run fast.
const mk = (o = {}) => ({
  llm: makeLLM({ provider: 'mock', mockMode: o.mode || 'good', failRate: o.failRate || 0, seed: o.seed || 1, backoffMs: 0, timeoutMs: o.timeoutMs || 60000, sleepFn: instant, breaker: o.breaker, providerImpl: o.providerImpl }),
  tools: makeTools({ faults: o.toolFaults || {}, rand: o.rand }),
});
module.exports = { mk, instant };
