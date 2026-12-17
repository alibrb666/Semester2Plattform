import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createApp, loadConfig } from '../../server/app.js';
import { createAuthVerifier, createRateLimiter } from '../../server/security.js';
import { IcsError } from '../../server/ics/urlPolicy.js';

const ICS = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n';
const SECRET_URL = 'https://calendar.google.com/calendar/ical/private-SECRETTOKEN/basic.ics';

let server, base, logs, fetchCalls;

beforeAll(async () => {
  logs = []; fetchCalls = [];
  const config = { ...loadConfig({}), userPerMinute: 8, ipPerMinute: 100 };
  server = createApp(config, {
    verify: async h => (h === 'Bearer good-token-aaaaaaaaaaaaaaaa' ? { id: 'user-1' } : h === 'Bearer user2-token-aaaaaaaaaaaaaaa' ? { id: 'user-2' } : null),
    fetchIcs: async (url, opts) => {
      fetchCalls.push({ url, opts });
      if (url.includes('blocked')) throw new IcsError('blocked_address', 400);
      return { text: ICS, host: new URL(url).hostname, redirects: 0 };
    },
    log: e => logs.push(e)
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());

const post = (body, token = 'good-token-aaaaaaaaaaaaaaaa', headers = {}) => fetch(`${base}/api/ics`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body)
});

describe('API server', () => {
  it('health check', async () => {
    const r = await fetch(`${base}/healthz`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: 'ok' });
  });

  it('requires authentication', async () => {
    expect((await post({ url: SECRET_URL }, null)).status).toBe(401);
    expect((await post({ url: SECRET_URL }, 'forged-token-aaaaaaaaaaaaaaa')).status).toBe(401);
    expect(fetchCalls).toHaveLength(0);
  });

  it('only accepts POST with a small JSON body (no URL in the query string)', async () => {
    expect((await fetch(`${base}/api/ics?url=${encodeURIComponent(SECRET_URL)}`)).status).toBe(405);
    expect((await post('x'.repeat(5000))).status).toBe(413);
    expect((await post('{bad json')).status).toBe(400);
    expect((await post({ url: SECRET_URL }, undefined, { 'Content-Type': 'text/plain' })).status).toBe(415);
  });

  it('returns the calendar and never logs the URL or token', async () => {
    const r = await post({ url: SECRET_URL });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/text\/calendar/);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.text()).toBe(ICS);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('SECRETTOKEN');
    expect(serialized).not.toContain('good-token');
    expect(serialized).not.toContain('user-1');
    expect(serialized).toContain('calendar.google.com');
  });

  it('maps fetch errors to stable codes', async () => {
    const r = await post({ url: 'https://blocked.example/' }, 'user2-token-aaaaaaaaaaaaaaa');
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'blocked_address' });
  });

  it('rate limits per user', async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await post({ url: SECRET_URL })).status);
    expect(statuses).toContain(429);
  });

  it('unknown routes are 404, there is no AI endpoint any more', async () => {
    expect((await fetch(`${base}/api/ai/ask`, { method: 'POST' })).status).toBe(404);
  });
});

describe('auth verifier', () => {
  it('validates tokens via Supabase /auth/v1/user and caches positive results', async () => {
    const calls = [];
    const verify = createAuthVerifier({
      supabaseUrl: 'https://p.supabase.co', anonKey: 'anon',
      fetchImpl: async (url, init) => { calls.push([url, init.headers]); return { ok: true, json: async () => ({ id: 'u1' }) }; }
    });
    const tok = 'Bearer ' + 'a'.repeat(40);
    expect(await verify(tok)).toEqual({ id: 'u1' });
    expect(await verify(tok)).toEqual({ id: 'u1' });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('https://p.supabase.co/auth/v1/user');
    expect(calls[0][1]).toMatchObject({ apikey: 'anon' });
  });

  it('rejects anonymous users, failed checks and malformed headers', async () => {
    const mk = body => createAuthVerifier({ supabaseUrl: 'https://p', anonKey: 'k', fetchImpl: async () => body });
    expect(await mk({ ok: true, json: async () => ({ id: 'a', is_anonymous: true }) })('Bearer ' + 'b'.repeat(40))).toBeNull();
    expect(await mk({ ok: false })('Bearer ' + 'c'.repeat(40))).toBeNull();
    expect(await mk({ ok: true, json: async () => ({ id: 'x' }) })('Basic abc')).toBeNull();
    expect(await mk({ ok: true, json: async () => ({ id: 'x' }) })('Bearer short')).toBeNull();
  });
});

describe('rate limiter', () => {
  it('refills over time', () => {
    let t = 0;
    const take = createRateLimiter({ capacity: 2, refillPerMinute: 2, now: () => t });
    expect([take('k'), take('k'), take('k')]).toEqual([true, true, false]);
    t = 30_000;
    expect(take('k')).toBe(true);
    expect(take('other')).toBe(true);
  });
});
