/**
 * SSRF-hardened ICS fetcher.
 *
 *  1. URL policy (https, allowlist, no credentials/IP literals/odd ports)
 *  2. DNS resolution of ALL addresses; every one must be public (isPublicAddress)
 *  3. The TCP connection is pinned to the validated address via a custom `lookup`,
 *     so a second DNS answer (DNS rebinding) can never be used. TLS still verifies
 *     the certificate against the hostname (servername).
 *  4. Redirects are never followed automatically: each Location is re-validated
 *     through steps 1–3 (max 3 hops, https only).
 *  5. Connect/idle timeout, overall deadline and a hard response size limit.
 *  6. Response must look like an iCalendar document.
 */
import https from 'node:https';
import dns from 'node:dns';
import { isPublicAddress } from './ipPolicy.js';
import { validateIcsUrl, IcsError } from './urlPolicy.js';

export const DEFAULTS = {
  maxBytes: 5 * 1024 * 1024,
  timeoutMs: 10_000,
  connectTimeoutMs: 5_000,
  maxRedirects: 3
};

export async function resolvePublic(hostname, lookup = dns.promises.lookup) {
  let addrs;
  try {
    addrs = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new IcsError('dns_failed', 502);
  }
  if (!Array.isArray(addrs) || !addrs.length) throw new IcsError('dns_failed', 502);
  if (!addrs.every(a => isPublicAddress(a.address))) throw new IcsError('blocked_address', 400);
  return addrs[0];
}

/** Lookup function that always returns the pre-validated address (DNS pinning). */
export function pinnedLookup(pinned) {
  return (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const all = typeof options === 'object' && options?.all;
    if (all) cb(null, [{ address: pinned.address, family: pinned.family }]);
    else cb(null, pinned.address, pinned.family);
  };
}

/** Real transport: one HTTPS GET to the pinned address. Resolves { status, headers, body (async iterable) }. */
export function httpsTransport(url, pinned, { connectTimeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      protocol: 'https:',
      hostname: url.hostname,
      servername: url.hostname,
      port: 443,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      agent: false,
      lookup: pinnedLookup(pinned),
      headers: {
        Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1',
        'Accept-Encoding': 'identity',
        'User-Agent': 'Semester2Plattform-ICS/1.0'
      },
      signal
    }, res => resolve({ status: res.statusCode || 0, headers: res.headers, body: res, destroy: () => res.destroy() }));
    req.setTimeout(connectTimeoutMs, () => req.destroy(new IcsError('timeout', 504)));
    req.on('error', err => reject(err instanceof IcsError ? err : (signal?.aborted ? new IcsError('timeout', 504) : new IcsError('upstream_error', 502))));
    req.end();
  });
}

async function readLimited(body, maxBytes, signal) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    if (signal?.aborted) throw new IcsError('timeout', 504);
    size += chunk.length;
    if (size > maxBytes) throw new IcsError('too_large', 502);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Fetches an ICS calendar. Options allow injecting `lookup` and `transport` for tests.
 * Returns { text, host, redirects }. Throws IcsError with a stable code.
 */
export async function fetchIcs(rawUrl, {
  allowlist,
  lookup = dns.promises.lookup,
  transport = httpsTransport,
  maxBytes = DEFAULTS.maxBytes,
  timeoutMs = DEFAULTS.timeoutMs,
  connectTimeoutMs = DEFAULTS.connectTimeoutMs,
  maxRedirects = DEFAULTS.maxRedirects
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const deadline = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new IcsError('timeout', 504)), { once: true });
  });
  let res = null;
  const work = (async () => {
    let url = validateIcsUrl(rawUrl, allowlist);
    for (let hop = 0; ; hop++) {
      const pinned = await resolvePublic(url.hostname, lookup);
      res = await transport(url, pinned, { connectTimeoutMs, signal: controller.signal });
      if (res.status >= 300 && res.status < 400) {
        res.destroy?.();
        const location = res.headers?.location;
        if (!location || hop >= maxRedirects) throw new IcsError('too_many_redirects', 502);
        let next;
        try { next = new URL(String(location), url); } catch { throw new IcsError('invalid_redirect', 502); }
        url = validateIcsUrl(next.toString(), allowlist);   // same policy for every hop
        continue;
      }
      if (res.status !== 200) {
        res.destroy?.();
        throw new IcsError(res.status === 404 ? 'not_found' : 'upstream_error', 502);
      }
      const declared = Number(res.headers?.['content-length'] || 0);
      if (declared > maxBytes) { res.destroy?.(); throw new IcsError('too_large', 502); }
      const text = await readLimited(res.body, maxBytes, controller.signal);
      if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 4096))) throw new IcsError('not_calendar', 502);
      return { text, host: url.hostname, redirects: hop };
    }
  })();
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    if (controller.signal.aborted) res?.destroy?.();
    work.catch(() => {});
  }
}
