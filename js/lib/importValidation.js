// Validation of user-supplied backup files (Settings -> "Backup wiederherstellen").
// Backups are untrusted input: they may come from another person or be hand-edited.
// Invalid entries are dropped (and counted) instead of aborting the whole import.
import { isSafePdfUrl } from '../util.js';

export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const COLLECTIONS = ['sessions', 'subjects', 'todos', 'errorLog', 'mocks', 'weeklyReviews', 'archivedSubjects'];
const MAX_ITEMS = 20000;
const MAX_STRING = 20000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEX_RE = /^#[0-9a-f]{6}$/i;

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isValidId = v => typeof v === 'string' && ID_RE.test(v);

// Strip prototype-pollution keys and oversize strings recursively; keep everything else verbatim.
function clean(value, depth = 0) {
  if (depth > 12) return undefined;
  if (typeof value === 'string') return value.length > MAX_STRING && !value.startsWith('data:application/pdf') ? value.slice(0, MAX_STRING) : value;
  if (Array.isArray(value)) return value.map(v => clean(v, depth + 1)).filter(v => v !== undefined);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const c = clean(v, depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  return value; // boolean / null
}

function cleanAttachment(a) {
  if (!isPlainObject(a)) return null;
  if (a.dataUrl != null && !isSafePdfUrl(a.dataUrl)) return null;
  if (a.path != null && (typeof a.path !== 'string' || a.path.includes('..'))) return null;
  return a;
}

function cleanItem(collection, item) {
  if (!isPlainObject(item) || !isValidId(item.id)) return null;
  const x = item;
  if ((collection === 'subjects' || collection === 'archivedSubjects')) {
    if (typeof x.name !== 'string') return null;
    if (x.colorHex != null && !HEX_RE.test(String(x.colorHex))) x.colorHex = null;
    if (x.color != null && !HEX_RE.test(String(x.color))) x.color = x.colorHex || `var(--subject-${x.id})`;
    if (Array.isArray(x.pdfs)) x.pdfs = x.pdfs.map(cleanAttachment).filter(Boolean);
  }
  if ('subjectId' in x && x.subjectId != null && !isValidId(x.subjectId)) return null;
  if (collection === 'mocks') {
    if (x.pdfAttachment != null) x.pdfAttachment = cleanAttachment(x.pdfAttachment);
    if (x.score != null && !Number.isFinite(Number(x.score))) return null;
    if (x.maxScore != null && !(Number(x.maxScore) > 0)) return null;
  }
  if (collection === 'sessions' && x.rating != null) {
    const r = Math.round(Number(x.rating));
    x.rating = Number.isFinite(r) ? Math.min(5, Math.max(0, r)) : null;
  }
  return x;
}

/**
 * @returns {{ state: object, dropped: Record<string, number> }}
 * @throws Error when the file is not a learning-data backup at all
 */
export function sanitizeImportedState(input) {
  if (!isPlainObject(input)) throw new Error('Ungültiges Backup-Format.');
  const data = clean(input);
  if (!Array.isArray(data.sessions) || !Array.isArray(data.subjects) || !isPlainObject(data.settings)) {
    throw new Error('Backup enthält keine gültigen Lerndaten.');
  }
  const dropped = {};
  for (const key of COLLECTIONS) {
    if (data[key] == null) continue;
    if (!Array.isArray(data[key])) { dropped[key] = 1; delete data[key]; continue; }
    const before = data[key].length;
    const seen = new Set();
    data[key] = data[key].slice(0, MAX_ITEMS).map(it => cleanItem(key, it)).filter(it => {
      if (!it || seen.has(it.id)) return false;
      seen.add(it.id);
      return true;
    });
    if (data[key].length !== before) dropped[key] = before - data[key].length;
  }
  return { state: data, dropped };
}
