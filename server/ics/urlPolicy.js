/**
 * Validation of user-supplied calendar URLs before any network activity.
 *   - https only (webcal:// is rewritten to https://), default port only
 *   - no credentials in the URL, no IP literals, no single-label hosts
 *   - host must match the configured allowlist
 */
import net from 'node:net';

export const DEFAULT_ALLOWED_HOSTS = [
  'calendar.google.com',
  'outlook.office365.com',
  'outlook.live.com',
  '*.icloud.com',
  '*.dhbw.de',
  '*.dhbw-stuttgart.de',
  '*.dhbw-mannheim.de',
  '*.dhbw-karlsruhe.de',
  '*.dhbw-loerrach.de',
  '*.dhbw-ravensburg.de',
  '*.dhbw-heidenheim.de',
  '*.dhbw-heilbronn.de',
  '*.dhbw-mosbach.de',
  '*.dhbw-vs.de'
];

export class IcsError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function parseAllowlist(value) {
  const list = String(value || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_HOSTS;
}

export function hostAllowed(hostname, allowlist) {
  const host = String(hostname || '').toLowerCase();
  return allowlist.some(entry => {
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1);                 // ".dhbw.de"
      return host.endsWith(suffix) && host.length > suffix.length;
    }
    return host === entry;
  });
}

export const MAX_URL_LENGTH = 2048;

/** Returns a normalised URL object or throws IcsError. */
export function validateIcsUrl(raw, allowlist) {
  let input = String(raw || '').trim();
  if (!input || input.length > MAX_URL_LENGTH) throw new IcsError('invalid_url');
  if (/^webcals?:\/\//i.test(input)) input = input.replace(/^webcals?:\/\//i, 'https://');
  let url;
  try { url = new URL(input); } catch { throw new IcsError('invalid_url'); }
  if (url.protocol !== 'https:') throw new IcsError('https_required');
  if (url.username || url.password) throw new IcsError('credentials_not_allowed');
  if (url.port && url.port !== '443') throw new IcsError('port_not_allowed');
  let host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') || net.isIP(host)) throw new IcsError('ip_literal_not_allowed');
  if (!host.includes('.')) throw new IcsError('host_not_allowed');
  if (!hostAllowed(host, allowlist)) throw new IcsError('host_not_allowed');
  url.hostname = host;
  url.hash = '';
  return url;
}
