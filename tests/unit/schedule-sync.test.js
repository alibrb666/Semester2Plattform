import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fetchIcsText, icsErrorMessage, normalizeIcsUrl } from '../../js/scheduleSync.js';

const ICS = 'BEGIN:VCALENDAR\nEND:VCALENDAR';
const ok = text => ({ ok: true, text: async () => text });

describe('ICS client', () => {
  it('only calls the own authenticated API via POST (URL in body, not query)', async () => {
    const fetchImpl = vi.fn(async () => ok(ICS));
    const url = 'https://calendar.google.com/calendar/ical/private-TOKEN/basic.ics';
    expect(await fetchIcsText(url, { getAccessToken: async () => 'jwt', fetchImpl })).toBe(ICS);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [target, init] = fetchImpl.mock.calls[0];
    expect(target).toBe('/api/ics');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer jwt');
    expect(JSON.parse(init.body)).toEqual({ url });
  });

  it('does not fall back to public CORS proxies or direct fetches on failure', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, json: async () => ({ error: 'host_not_allowed' }) }));
    await expect(fetchIcsText('https://evil.example/x.ics', { getAccessToken: async () => 'jwt', fetchImpl }))
      .rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const src = readFileSync('js/scheduleSync.js', 'utf8');
    for (const p of ['allorigins', 'corsproxy', 'cors-anywhere']) expect(src).not.toContain(p);
  });

  it('requires a session', async () => {
    const fetchImpl = vi.fn();
    await expect(fetchIcsText('https://x', { getAccessToken: async () => null, fetchImpl })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps error codes to user messages', () => {
    expect(icsErrorMessage('HOST_NOT_ALLOWED')).toMatch(/nicht freigegeben/);
    expect(icsErrorMessage('whatever')).toMatch(/\.ics-Datei/);
  });

  it('normalises Google embed links', () => {
    expect(normalizeIcsUrl('https://calendar.google.com/calendar/embed?src=abc%40group.calendar.google.com'))
      .toBe('https://calendar.google.com/calendar/ical/abc%40group.calendar.google.com/public/basic.ics');
  });
});
