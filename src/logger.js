'use strict';
// Sanitized JSONL logger. Patient text is never stored verbatim: only length, a hash and a redacted excerpt.
const fs = require('fs');
const path = require('path');
const { sanitize, hash } = require('./util');

function makeLogger(dir = path.join(__dirname, '..', 'logs')) {
  return {
    dir,
    write(entry) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const day = new Date().toISOString().slice(0, 10);
        fs.appendFileSync(path.join(dir, `runs-${day}.jsonl`), JSON.stringify(entry) + '\n');
      } catch (e) { /* logging must never break a request */ }
    },
    entryFor({ runId, message, result, error }) {
      return {
        ts: new Date().toISOString(), run_id: runId,
        input: { length: message.length, sha256_12: hash(message), redacted_excerpt: sanitize(message, 60) },
        outcome: error ? 'error' : (result.notice ? result.notice.type : 'ok'),
        error: error ? sanitize(error.message || String(error), 100) : undefined,
        meta: result?.meta,
        events: (result?.trace || []).map(e => ({ t: e.t, agent: e.agent, type: e.type, summary: sanitize(e.summary, 140) })),
      };
    },
  };
}
module.exports = { makeLogger };
