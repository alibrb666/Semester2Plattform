import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { isPublicAddress } from '../../server/ics/ipPolicy.js';
import { validateIcsUrl, parseAllowlist, hostAllowed, DEFAULT_ALLOWED_HOSTS } from '../../server/ics/urlPolicy.js';
import { fetchIcs, pinnedLookup, resolvePublic, httpsTransport } from '../../server/ics/fetcher.js';

const ALLOW = ['calendar.google.com', '*.dhbw.de', 'cal.example.org'];
const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';
const PUBLIC = [{ address: '142.250.185.14', family: 4 }];

const lookupMap = map => async host => {
  const v = typeof map === 'function' ? map(host) : map[host];
  if (!v) throw new Error('ENOTFOUND');
  return v;
};
const reply = (status, body = '', headers = {}) => ({
  status, headers, body: Readable.from(body ? [Buffer.from(body)] : []), destroy() {}
});

describe('IP policy', () => {
  it.each([
    '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '192.0.2.1', '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '240.0.0.1',
    '255.255.255.255', '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1',
    '2001:0:4136:e378::1', '2001:db8::1', 'fe80::1%en0', 'not-an-ip', ''
  ])('blocks %s', ip => expect(isPublicAddress(ip)).toBe(false));

  it.each(['142.250.185.14', '1.1.1.1', '8.8.8.8', '2a00:1450:4001:82a::200e', '2606:4700:4700::1111'])(
    'allows public %s', ip => expect(isPublicAddress(ip)).toBe(true));
});

describe('URL policy', () => {
  it.each([
    ['http://calendar.google.com/x.ics', 'https_required'],
    ['ftp://calendar.google.com/x', 'https_required'],
    ['file:///etc/passwd', 'https_required'],
    ['https://user:pw@calendar.google.com/x', 'credentials_not_allowed'],
    ['https://calendar.google.com:8443/x', 'port_not_allowed'],
    ['https://127.0.0.1/x', 'ip_literal_not_allowed'],
    ['https://[::1]/x', 'ip_literal_not_allowed'],
    ['https://2130706433/x', 'ip_literal_not_allowed'],          // WHATWG URL turns this into 127.0.0.1
    ['https://evil.example/x', 'host_not_allowed'],
    ['https://calendar.google.com.evil.example/x', 'host_not_allowed'],
    ['https://dhbw.de.evil.example/x', 'host_not_allowed'],
    ['https://localhost/x', 'host_not_allowed'],
    ['https://metadata/x', 'host_not_allowed'],
    ['', 'invalid_url'],
    ['https://' + 'a'.repeat(3000), 'invalid_url']
  ])('rejects %s', (url, code) => {
    expect(() => validateIcsUrl(url, ALLOW)).toThrow(expect.objectContaining({ code }));
  });

  it('accepts allowlisted hosts and normalises webcal/trailing dot/case', () => {
    expect(validateIcsUrl('webcal://Calendar.Google.com./calendar/ical/x/basic.ics', ALLOW).href)
      .toBe('https://calendar.google.com/calendar/ical/x/basic.ics');
    expect(validateIcsUrl('https://rapla.dhbw.de/rapla?key=1#frag', ALLOW).href).toBe('https://rapla.dhbw.de/rapla?key=1');
  });

  it('wildcards match subdomains only', () => {
    expect(hostAllowed('dhbw.de', ['*.dhbw.de'])).toBe(false);
    expect(hostAllowed('a.b.dhbw.de', ['*.dhbw.de'])).toBe(true);
    expect(hostAllowed('xdhbw.de', ['*.dhbw.de'])).toBe(false);
  });

  it('falls back to the default allowlist when none is configured', () => {
    expect(parseAllowlist('')).toEqual(DEFAULT_ALLOWED_HOSTS);
    expect(parseAllowlist(' A.example , *.b.example ')).toEqual(['a.example', '*.b.example']);
  });
});

describe('fetcher', () => {
  it('fetches an allowlisted calendar via the pinned, validated address', async () => {
    const seen = [];
    const r = await fetchIcs('https://cal.example.org/a.ics', {
      allowlist: ALLOW,
      lookup: lookupMap({ 'cal.example.org': PUBLIC }),
      transport: async (url, pinned) => { seen.push([url.hostname, pinned.address]); return reply(200, ICS); }
    });
    expect(r.text).toBe(ICS);
    expect(seen).toEqual([['cal.example.org', '142.250.185.14']]);
  });

  it('rejects hosts that resolve to private addresses (any of them)', async () => {
    await expect(fetchIcs('https://cal.example.org/a.ics', {
      allowlist: ALLOW,
      lookup: lookupMap({ 'cal.example.org': [PUBLIC[0], { address: '10.0.0.5', family: 4 }] }),
      transport: async () => { throw new Error('must not connect'); }
    })).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('DNS rebinding: the connection uses the validated address, never a later answer', async () => {
    let calls = 0;
    const rebinding = async () => (++calls === 1 ? PUBLIC : [{ address: '127.0.0.1', family: 4 }]);
    const pinned = await resolvePublic('cal.example.org', rebinding);
    const lookup = pinnedLookup(pinned);
    const viaCallback = await new Promise(res => lookup('cal.example.org', {}, (e, a) => res(a)));
    const viaAll = await new Promise(res => lookup('cal.example.org', { all: true }, (e, a) => res(a)));
    expect(viaCallback).toBe('142.250.185.14');
    expect(viaAll).toEqual([{ address: '142.250.185.14', family: 4 }]);
    expect(calls).toBe(1);
  });

  it('re-validates every redirect hop (allowlist)', async () => {
    await expect(fetchIcs('https://cal.example.org/a.ics', {
      allowlist: ALLOW,
      lookup: lookupMap(() => PUBLIC),
      transport: async () => reply(302, '', { location: 'https://evil.example/' })
    })).rejects.toMatchObject({ code: 'host_not_allowed' });
  });

  it('re-validates every redirect hop (scheme and resolved address)', async () => {
    await expect(fetchIcs('https://cal.example.org/a.ics', {
      allowlist: ALLOW,
      lookup: lookupMap(() => PUBLIC),
      transport: async () => reply(301, '', { location: 'http://cal.example.org/a.ics' })
    })).rejects.toMatchObject({ code: 'https_required' });

    await expect(fetchIcs('https://cal.example.org/a.ics', {
      allowlist: ALLOW,
      lookup: lookupMap({ 'cal.example.org': PUBLIC, 'x.dhbw.de': [{ address: '169.254.169.254', family: 4 }] }),
      transport: async () => reply(307, '', { location: 'https://x.dhbw.de/meta' })
    })).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('follows at most 3 redirects', async () => {
    let n = 0;
    await expect(fetchIcs('https://cal.example.org/0', {
      allowlist: ALLOW,
      lookup: lookupMap(() => PUBLIC),
      transport: async () => reply(302, '', { location: `/r${++n}` })
    })).rejects.toMatchObject({ code: 'too_many_redirects' });
    expect(n).toBe(4);
  });

  it('follows a valid relative redirect', async () => {
    const r = await fetchIcs('https://cal.example.org/a.ics', {
      allowlist: ALLOW,
      lookup: lookupMap(() => PUBLIC),
      transport: async url => (url.pathname === '/a.ics' ? reply(302, '', { location: '/b.ics' }) : reply(200, ICS))
    });
    expect(r.redirects).toBe(1);
  });

  it('enforces the size limit (declared and streamed)', async () => {
    const opts = { allowlist: ALLOW, lookup: lookupMap(() => PUBLIC), maxBytes: 1000 };
    await expect(fetchIcs('https://cal.example.org/a', { ...opts, transport: async () => reply(200, ICS, { 'content-length': '5000' }) }))
      .rejects.toMatchObject({ code: 'too_large' });
    await expect(fetchIcs('https://cal.example.org/a', { ...opts, transport: async () => reply(200, ICS + 'X'.repeat(2000)) }))
      .rejects.toMatchObject({ code: 'too_large' });
  });

  it('enforces the overall timeout (slow-loris body)', async () => {
    const never = { status: 200, headers: {}, body: new Readable({ read() {} }), destroy() { this.body.destroy(); } };
    const t0 = Date.now();
    await expect(fetchIcs('https://cal.example.org/a', {
      allowlist: ALLOW, lookup: lookupMap(() => PUBLIC), timeoutMs: 200, transport: async () => never
    })).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('rejects non-calendar responses and upstream errors without echoing them', async () => {
    const opts = { allowlist: ALLOW, lookup: lookupMap(() => PUBLIC) };
    await expect(fetchIcs('https://cal.example.org/a', { ...opts, transport: async () => reply(200, '<html>login</html>') }))
      .rejects.toMatchObject({ code: 'not_calendar' });
    await expect(fetchIcs('https://cal.example.org/a', { ...opts, transport: async () => reply(500, 'secret stack') }))
      .rejects.toMatchObject({ code: 'upstream_error', message: 'upstream_error' });
  });

  it('real transport never connects to loopback (blocked before connect)', async () => {
    await expect(fetchIcs('https://cal.example.org/a', {
      allowlist: ALLOW, lookup: lookupMap(() => [{ address: '127.0.0.1', family: 4 }]), transport: httpsTransport
    })).rejects.toMatchObject({ code: 'blocked_address' });
  });
});
