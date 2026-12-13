'use strict';
// MECO server: static site + agent backend. Node 18+, zero npm dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');

function loadEnv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv();

const { makeLLM } = require('./src/llm');
const { makeTools, ToolError } = require('./src/tools');
const { runChat, runExplain } = require('./src/orchestrator');
const { validateChatRequest, validateExplainRequest } = require('./src/validate');
const { makeLogger } = require('./src/logger');
const pkg = require('./package.json');

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png' };

function createApp(opts = {}) {
  const provider = opts.provider || process.env.LLM_PROVIDER || (process.env.GEMINI_API_KEY ? 'gemini' : 'mock');
  const llm = opts.llm || makeLLM({ provider, apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL || 'gemini-3.8-flash', mockMode: process.env.MOCK_MODE || 'good', failRate: Number(process.env.MOCK_FAIL_RATE || 0), timeoutMs: Number(process.env.LLM_TIMEOUT_MS || 15000), backoffMs: opts.backoffMs ?? 250 });
  const tools = opts.tools || makeTools({ faults: opts.toolFaults || {} });
  const logger = opts.logger || makeLogger(process.env.LOG_DIR);
  const cfg = opts.cfg || {};
  const publicDir = path.join(__dirname, 'public');
  const metrics = { requests: 0, ok: 0, rejected: 0, errors: 0, degraded: 0, stop_reasons: {} };
  const buckets = new Map(); // per-IP rate limit: 20 requests / minute
  const limit = opts.rateLimit ?? 20;

  const send = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const fail = (res, status, code, message) => send(res, status, { error: { code, message } });
  const readBody = req => new Promise((resolve, reject) => {
    let b = '', big = false;
    req.on('data', c => { if (!big) { b += c; if (b.length > 20000) { big = true; b = ''; } } }); // keep draining so the client gets a clean 413
    req.on('end', () => { if (big) return reject(Object.assign(new Error('Request body too large'), { status: 413 })); try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
  const limited = ip => { const now = Date.now(); const arr = (buckets.get(ip) || []).filter(t => now - t < 60000); arr.push(now); buckets.set(ip, arr); return arr.length > limit; };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, version: pkg.version, provider: llm.provider, model: llm.model, uptime_s: Math.round(process.uptime()) });
      if (req.method === 'GET' && url.pathname === '/api/metrics') return send(res, 200, { ...metrics, llm: llm.stats() });
      if (req.method === 'GET' && url.pathname === '/api/doctors') return send(res, 200, { doctors: tools.allDoctors().map(d => { let slots = []; try { slots = tools.getAvailability(d.id); } catch (e) { /* leave empty */ } return { ...d, slots }; }) });
      if (req.method === 'GET' && url.pathname === '/api/slots') {
        try { return send(res, 200, { slots: tools.getAvailability(url.searchParams.get('doctorId')) }); }
        catch (e) { return fail(res, e.status || 500, e.code || 'error', e.message); }
      }
      if (req.method === 'POST' && url.pathname === '/api/chat') {
        metrics.requests++;
        if (limited(req.socket.remoteAddress || 'x')) { metrics.rejected++; return fail(res, 429, 'rate_limited', 'Too many requests. Please wait a minute.'); }
        let body;
        try { body = await readBody(req); } catch (e) { metrics.rejected++; return fail(res, e.status || 400, 'bad_request', e.message); }
        const v = validateChatRequest(body);
        if (!v.ok) { metrics.rejected++; return fail(res, v.status, v.code, v.message); }
        try {
          const result = await runChat(v, { llm, tools, cfg });
          logger.write(logger.entryFor({ runId: result.meta.run_id, message: v.message, result }));
          metrics.ok++; if (result.meta.degraded) metrics.degraded++;
          metrics.stop_reasons[result.meta.stop_reason] = (metrics.stop_reasons[result.meta.stop_reason] || 0) + 1;
          return send(res, 200, result);
        } catch (e) {
          metrics.errors++; logger.write(logger.entryFor({ runId: 'err', message: v.message, error: e }));
          return fail(res, 500, 'internal_error', 'Something went wrong. Please try again.');
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/explain') {
        if (limited(req.socket.remoteAddress || 'x')) return fail(res, 429, 'rate_limited', 'Too many requests. Please wait a minute.');
        let body; try { body = await readBody(req); } catch (e) { return fail(res, e.status || 400, 'bad_request', e.message); }
        const v = validateExplainRequest(body); if (!v.ok) return fail(res, v.status, v.code, v.message);
        try { return send(res, 200, await runExplain(v, { llm, tools, cfg })); }
        catch (e) { if (e instanceof ToolError) return fail(res, e.status, e.code, e.message); return fail(res, 500, 'internal_error', 'Something went wrong.'); }
      }
      if (req.method === 'POST' && url.pathname === '/api/book') {
        let body; try { body = await readBody(req); } catch (e) { return fail(res, e.status || 400, 'bad_request', e.message); }
        try { return send(res, 201, tools.bookSlot({ doctorId: String(body.doctorId || ''), slot: String(body.slot || ''), name: body.name })); }
        catch (e) { if (e instanceof ToolError) return fail(res, e.status, e.code, e.message); throw e; }
      }
      if (req.method === 'GET') {
        const p = decodeURIComponent(url.pathname);
        const file = path.normalize(path.join(publicDir, p === '/' ? 'index.html' : p));
        if (!file.startsWith(publicDir)) { res.writeHead(403); return res.end(); }
        return fs.readFile(file, (err, buf) => {
          if (err) { res.writeHead(404); return res.end('Not found'); }
          res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' }); res.end(buf);
        });
      }
      fail(res, 405, 'method_not_allowed', 'Method not allowed');
    } catch (e) { fail(res, 500, 'internal_error', 'Something went wrong.'); }
  });
  return { server, llm, tools, metrics };
}

if (require.main === module) {
  const { server, llm } = createApp();
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`MECO listening on :${port} (LLM provider: ${llm.provider})`));
}
module.exports = { createApp };
