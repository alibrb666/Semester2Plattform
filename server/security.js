import { createHash } from 'node:crypto';

/**
 * Verifies a Supabase access token by asking Supabase Auth (/auth/v1/user).
 * Works with legacy HS256 and asymmetric signing keys, needs no JWT secret on the
 * server and honours revoked sessions. Positive results are cached briefly by
 * token hash; anonymous users are rejected.
 */
export function createAuthVerifier({ supabaseUrl, anonKey, fetchImpl = globalThis.fetch, ttlMs = 60_000, maxEntries = 1000 }) {
  const cache = new Map();
  return async function verify(authorization) {
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/.exec(String(authorization || ''));
    if (!m || !supabaseUrl || !anonKey) return null;
    const key = createHash('sha256').update(m[1]).digest('hex');
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.user;
    let res;
    try {
      res = await fetchImpl(`${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`, {
        headers: { Authorization: `Bearer ${m[1]}`, apikey: anonKey },
        signal: AbortSignal.timeout(5000)
      });
    } catch {
      return null;
    }
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    if (!body?.id || body.is_anonymous) return null;
    const user = { id: String(body.id) };
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value);
    cache.set(key, { user, exp: Date.now() + ttlMs });
    return user;
  };
}

/** Fixed-window-free token bucket limiter keyed by an arbitrary string. */
export function createRateLimiter({ capacity, refillPerMinute, now = () => Date.now(), maxKeys = 10_000 }) {
  const buckets = new Map();
  return function take(key) {
    const t = now();
    let b = buckets.get(key);
    if (!b) {
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
      b = { tokens: capacity, at: t };
      buckets.set(key, b);
    }
    b.tokens = Math.min(capacity, b.tokens + ((t - b.at) / 60_000) * refillPerMinute);
    b.at = t;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
}

/** Short, non-reversible identifier for logs (never log tokens, user ids or URLs). */
export function logId(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}
