/**
 * Local data left behind by the removed username/PIN login.
 *
 * Policy (ADR 0001/0002): legacy data is NEVER adopted automatically – neither by
 * username nor because it happens to be on the same device. It is kept untouched in
 * localStorage and can be exported as a regular backup file. The user decides
 * whether to import that file into the signed-in account (Settings → Import).
 * Cloud data of legacy profiles is moved only by the administrative migration.
 */
import { isUuid } from './lib/ids.js';

const STATE_PREFIX = 'learn.v1:';
const QUEUE_KEY = 'learn.sync_queue';

function safeParse(raw, fallback) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function pendingQueueFor(ownerId, storage = globalThis.localStorage) {
  const q = safeParse(storage.getItem(QUEUE_KEY) || '[]', []);
  return Array.isArray(q) ? q.filter(e => e && e.userId === ownerId) : [];
}

/** Lists legacy local states that do not belong to the signed-in account. */
export function findLegacyStates(currentUserId, storage = globalThis.localStorage) {
  const out = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || !key.startsWith(STATE_PREFIX)) continue;
    const id = key.slice(STATE_PREFIX.length);
    if (!isUuid(id) || id === currentUserId) continue;
    const state = safeParse(storage.getItem(key), null);
    if (!state || typeof state !== 'object') continue;
    out.push({
      id,
      storageKey: key,
      name: String(state?.settings?.name || '').slice(0, 80) || '—',
      sessions: Array.isArray(state.sessions) ? state.sessions.length : 0,
      todos: Array.isArray(state.todos) ? state.todos.length : 0,
      subjects: Array.isArray(state.subjects) ? state.subjects.length : 0,
      pendingSync: pendingQueueFor(id, storage).length
    });
  }
  // Very old unscoped state (before per-profile keys)
  const plain = safeParse(storage.getItem('learn.v1') || 'null', null);
  if (plain && typeof plain === 'object' && Array.isArray(plain.sessions)) {
    out.push({
      id: null, storageKey: 'learn.v1', name: String(plain?.settings?.name || '—').slice(0, 80),
      sessions: plain.sessions.length, todos: (plain.todos || []).length,
      subjects: (plain.subjects || []).length, pendingSync: 0
    });
  }
  return out;
}

/**
 * Builds a backup document in the same format as Settings → Export, so it can be
 * re-imported with the existing import function. Pending (never synced) queue
 * entries are included for transparency; their data is already part of the state.
 */
export function buildLegacyExport(storageKey, storage = globalThis.localStorage) {
  const state = safeParse(storage.getItem(storageKey) || 'null', null);
  if (!state) throw new Error('Lokale Daten nicht gefunden.');
  const id = storageKey.startsWith(STATE_PREFIX) ? storageKey.slice(STATE_PREFIX.length) : null;
  return {
    ...state,
    _exportMeta: {
      exportedAt: new Date().toISOString(),
      app: 'lernplattform',
      kind: 'legacy-local-profile',
      legacyProfileId: id,
      pendingSyncQueue: id ? pendingQueueFor(id, storage) : []
    }
  };
}

export function downloadJson(doc, filename) {
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
