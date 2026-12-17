/**
 * HTTP API for the few functions that need a server:
 *   GET  /healthz   – liveness/readiness
 *   POST /api/ics   – fetch an ICS calendar for the signed-in user ({ "url": "https://…" })
 *
 * The calendar URL is sent in the POST body (not the query string), so it never
 * appears in access logs. Logs contain only the target host, status and timing.
 */
import http from 'node:http';
import { fetchIcs } from './ics/fetcher.js';
import { parseAllowlist, IcsError } from './ics/urlPolicy.js';
import { createAuthVerifier, createRateLimiter, logId } from './security.js';

const MAX_BODY = 4096;

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3001),
    supabaseUrl: env.SUPABASE_URL || env.VITE_SUPABASE_URL || '',
    anonKey: env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY || '',
    allowlist: parseAllowlist(env.ICS_ALLOWED_HOSTS),
    maxBytes: Number(env.ICS_MAX_BYTES || 5 * 1024 * 1024),
    timeoutMs: Number(env.ICS_TIMEOUT_MS || 10_000),
    userPerMinute: Number(env.ICS_RATE_PER_USER_PER_MIN || 6),
    ipPerMinute: Number(env.ICS_RATE_PER_IP_PER_MIN || 30),
    maxConcurrent: Number(env.ICS_MAX_CONCURRENT || 4),
    trustProxyHeader: env.TRUST_PROXY_HEADER || ''   // e.g. "x-real-ip" when behind the bundled nginx
  };
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(new IcsError('unsupported_media_type', 415));
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', c => {
      if (tooLarge) return;                      // discard the rest, answer 413 below
      size += c.length;
      if (size > MAX_BODY) { tooLarge = true; chunks.length = 0; reject(new IcsError('body_too_large', 413)); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new IcsError('invalid_json', 400)); }
    });
    req.on('error', () => reject(new IcsError('invalid_request', 400)));
  });
}

export function createApp(config = loadConfig(), deps = {}) {
  const verify = deps.verify || createAuthVerifier({ supabaseUrl: config.supabaseUrl, anonKey: config.anonKey });
  const fetcher = deps.fetchIcs || fetchIcs;
  const log = deps.log || (entry => console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry })));
  const perUser = createRateLimiter({ capacity: config.userPerMinute, refillPerMinute: config.userPerMinute });
  const perIp = createRateLimiter({ capacity: config.ipPerMinute, refillPerMinute: config.ipPerMinute });
  let inFlight = 0;

  const clientIp = req => {
    const h = config.trustProxyHeader && req.headers[config.trustProxyHeader.toLowerCase()];
    return String((h && String(h).split(',')[0].trim()) || req.socket.remoteAddress || 'unknown');
  };

  return http.createServer(async (req, res) => {
    const started = Date.now();
    const path = (req.url || '').split('?')[0];
    try {
      if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        return send(res, 200, { status: 'ok' });
      }
      if (path !== '/api/ics') return send(res, 404, { error: 'not_found' });
      if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });

      if (!perIp(clientIp(req))) return send(res, 429, { error: 'rate_limited' });
      const user = await verify(req.headers.authorization);
      if (!user) return send(res, 401, { error: 'unauthorized' });
      if (!perUser(user.id)) return send(res, 429, { error: 'rate_limited' });
      if (inFlight >= config.maxConcurrent) return send(res, 503, { error: 'busy' });

      const body = await readJson(req);
      inFlight++;
      try {
        const result = await fetcher(body?.url, {
          allowlist: config.allowlist, maxBytes: config.maxBytes, timeoutMs: config.timeoutMs
        });
        log({ event: 'ics_fetch', ok: true, host: result.host, redirects: result.redirects, bytes: result.text.length, user: logId(user.id), ms: Date.now() - started });
        return send(res, 200, result.text, 'text/calendar; charset=utf-8');
      } finally {
        inFlight--;
      }
    } catch (err) {
      const e = err instanceof IcsError ? err : new IcsError('internal_error', 500);
      log({ event: 'ics_fetch', ok: false, code: e.code, status: e.status, ms: Date.now() - started });
      if (e.code === 'body_too_large') res.setHeader('Connection', 'close');
      if (!res.headersSent) send(res, e.status, { error: e.code });
    }
  });
}
