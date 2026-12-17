import { supabase } from './supabase.js';
import * as scheduleSync from './scheduleSync.js';
import { subjectRowId } from './lib/ids.js';

const COLOR_MAP = {
  'var(--subject-klr)':  '#10B981',
  'var(--subject-math)': '#8B5CF6',
  'var(--subject-prog)': '#06B6D4',
  'var(--subject-kbs)':  '#F59E0B'
};
function resolveColor(c) {
  const v = COLOR_MAP[c] || c;
  return /^#[0-9a-f]{6}$/i.test(String(v || '')) ? v : '#8B5CF6';
}

const QUEUE_KEY = 'learn.sync_queue';
const DEAD_LETTER_KEY = 'learn.sync_deadletter';
const MAX_ATTEMPTS = 8;
const APP_DATA_KEY = '__appData';

function noRows(error) {
  return error?.code === 'PGRST116';
}

function assertOk(response, context, options = {}) {
  const { allowNoRows = false } = options;
  const { error } = response || {};
  if (!error) return response?.data ?? null;
  if (allowNoRows && noRows(error)) return null;
  const err = new Error(`[Sync:${context}] ${error.message || 'Unbekannter Supabase-Fehler'}`);
  err.code = error.code || null;
  err.status = error.status || null;
  throw err;
}

/**
 * Errors that will not go away by retrying: RLS/permission (42501), constraint and
 * input errors (23xxx, 22xxx) and 4xx responses other than auth/timeouts/rate limits.
 * Those entries are moved to the dead-letter list instead of being retried forever.
 * Network errors, 5xx and expired JWTs (PGRST301/303) stay in the queue.
 */
export function isPermanentSyncError(err) {
  const code = String(err?.code || '');
  if (code === '42501' || code.startsWith('23') || code.startsWith('22')) return true;
  if (code === 'PGRST301' || code === 'PGRST303') return false;
  const status = Number(err?.status || 0);
  return status >= 400 && status < 500 && ![401, 408, 429].includes(status);
}

/* ── Offline queue ─────────────────────────────────────────── */
function getQueue() {
  try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); } catch { return []; }
}
function saveQueue(q) {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch {}
}
export function getDeadLetters() {
  try { return JSON.parse(localStorage.getItem(DEAD_LETTER_KEY) || '[]'); } catch { return []; }
}
function addDeadLetter(entry, err) {
  // Never dropped silently: kept locally so the data can be exported or retried later.
  const dl = getDeadLetters();
  dl.push({ ...entry, failedAt: Date.now(), error: { code: err?.code || null, status: err?.status || null } });
  try { localStorage.setItem(DEAD_LETTER_KEY, JSON.stringify(dl)); } catch {}
}
export function pendingCount(userId) {
  return getQueue().filter(e => !userId || e.userId === userId).length;
}
function enqueue(entry, userId) {
  const q = getQueue();
  q.push({ ...entry, userId, qid: crypto.randomUUID(), ts: Date.now() });
  saveQueue(q);
}

async function processEntry(entry, userId) {
  const { type, data } = entry;
  switch (type) {
    case 'upsert-session':     assertOk(await supabase.from('sessions').upsert(sessionToRow(data, userId)), type); break;
    case 'upsert-todo':        assertOk(await supabase.from('todos').upsert(todoToRow(data, userId)), type); break;
    case 'upsert-error':       assertOk(await supabase.from('error_log').upsert(errorToRow(data, userId)), type); break;
    case 'upsert-mock':        assertOk(await supabase.from('mocks').upsert(mockToRow(data, userId)), type); break;
    case 'upsert-subject':     assertOk(await supabase.from('subjects').upsert(subjectToRow(data, userId)), type); break;
    case 'upsert-review':      assertOk(await supabase.from('weekly_reviews').upsert(reviewToRow(data, userId)), type); break;
    case 'delete-session':     assertOk(await supabase.from('sessions').delete().eq('id', data.id).eq('user_id', userId), type); break;
    case 'delete-todo':        assertOk(await supabase.from('todos').delete().eq('id', data.id).eq('user_id', userId), type); break;
    case 'delete-error':       assertOk(await supabase.from('error_log').delete().eq('id', data.id).eq('user_id', userId), type); break;
    case 'delete-mock':        assertOk(await supabase.from('mocks').delete().eq('id', data.id).eq('user_id', userId), type); break;
    case 'delete-subject':     assertOk(await supabase.from('subjects').delete().eq('slug', data.id).eq('user_id', userId), type); break;
    case 'upsert-settings':    await upsertProfileSettings(userId, data); break;
    case 'upsert-profile-data': await upsertProfileState(userId, data); break;
    default: break;
  }
}

let _flushing = null;

/**
 * Replays queued writes of the signed-in user in order. Entries of other identities
 * (e.g. the removed legacy profiles) are left untouched and never sent with the
 * current session. Returns { sent, failed, deadLettered }.
 */
export function flushQueue(userId) {
  if (_flushing) return _flushing;
  _flushing = (async () => {
    const summary = { sent: 0, failed: 0, deadLettered: 0 };
    if (!navigator.onLine || !userId) return summary;
    const q = getQueue();
    if (!q.length) return summary;
    const remaining = [];
    for (const entry of q) {
      if (entry.userId !== userId) {
        remaining.push(entry);
        continue;
      }
      try {
        await processEntry(entry, userId);
        summary.sent++;
      } catch (err) {
        const attempts = (entry.attempts || 0) + 1;
        if (isPermanentSyncError(err) || attempts >= MAX_ATTEMPTS) {
          addDeadLetter({ ...entry, attempts }, err);
          summary.deadLettered++;
        } else {
          remaining.push({ ...entry, attempts });
          summary.failed++;
        }
      }
    }
    // Entries enqueued while flushing were appended to storage – keep them.
    const knownIds = new Set(q.map(e => e.qid));
    const added = getQueue().filter(e => !knownIds.has(e.qid));
    saveQueue([...remaining, ...added]);
    return summary;
  })().finally(() => { _flushing = null; });
  return _flushing;
}

/* ── Row mappers: state → Supabase ────────────────────────── */
function sessionToRow(s, userId) {
  return {
    id: s.id,
    user_id: userId,
    subject_id: s.subjectId || null,
    started_at: s.startedAt || null,
    ended_at: s.endedAt || null,
    duration_seconds: s.durationSeconds || 0,
    note: s.note || null,
    tags: s.tags || [],
    rating: s.rating || 0,
    tasks: s.tasks || [],
    is_demo: s.isDemo || false
  };
}

function todoToRow(t, userId) {
  return {
    id: t.id,
    user_id: userId,
    subject_id: t.subjectId || null,
    title: t.title || '',
    due_date: t.dueDate || null,
    priority: t.priority || 'medium',
    done: t.done || false,
    done_at: t.doneAt || null,
    note: t.note || null,
    created_at: t.createdAt || new Date().toISOString()
  };
}

function errorToRow(e, userId) {
  return {
    id: e.id,
    user_id: userId,
    subject_id: e.subjectId || null,
    topic: e.topic || null,
    category: e.category || 'concept',
    description: e.description || '',
    resolution: e.resolution || '',
    reviewed_at: e.reviewedAt || [],
    repeated: e.repeated || 0,
    created_at: e.createdAt || new Date().toISOString(),
    is_demo: e.isDemo || false
  };
}

function mockToRow(m, userId) {
  return {
    id: m.id,
    user_id: userId,
    subject_id: m.subjectId || null,
    date: m.takenAt || m.date || null,
    score: m.score ?? null,
    max_score: m.maxScore ?? null,
    note: m.note || m.notes || '',
    is_demo: m.isDemo || false
  };
}

function subjectToRow(s, userId) {
  return {
    id: subjectRowId(s, userId),
    user_id: userId,
    slug: s.id,
    name: s.name || '',
    color: resolveColor(s.colorHex || s.color),
    color_hex: resolveColor(s.colorHex || s.color),
    exam_date: s.examDate || null,
    weekly_goal_minutes: s.weeklyGoalMinutes || 360
  };
}

function reviewToRow(r, userId) {
  return {
    id: r.id,
    user_id: userId,
    date: r.date || r.weekStart || r.createdAt || new Date().toISOString(),
    good: r.good || '',
    gap: r.gap || '',
    created_at: r.createdAt || new Date().toISOString()
  };
}

/* ── Row mappers: Supabase → state ────────────────────────── */
function rowToSession(r) {
  return {
    id: r.id,
    subjectId: r.subject_id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationSeconds: r.duration_seconds || 0,
    note: r.note || '',
    tags: r.tags || [],
    rating: r.rating || 0,
    tasks: r.tasks || [],
    isDemo: r.is_demo || false
  };
}

function rowToTodo(r) {
  return {
    id: r.id,
    subjectId: r.subject_id,
    title: r.title || '',
    dueDate: r.due_date || null,
    priority: r.priority || 'medium',
    done: r.done || false,
    doneAt: r.done_at || null,
    note: r.note || '',
    createdAt: r.created_at
  };
}

function rowToError(r) {
  return {
    id: r.id,
    subjectId: r.subject_id,
    topic: r.topic || '',
    category: r.category || 'concept',
    description: r.description || '',
    resolution: r.resolution || '',
    reviewedAt: r.reviewed_at || [],
    repeated: r.repeated || 0,
    createdAt: r.created_at,
    isDemo: r.is_demo || false
  };
}

function rowToMock(r) {
  return {
    id: r.id,
    subjectId: r.subject_id,
    takenAt: r.date,
    date: r.date,
    score: r.score ?? null,
    maxScore: r.max_score ?? null,
    note: r.note || '',
    isDemo: r.is_demo || false
  };
}

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Values from the database are treated as untrusted: colours and slugs end up in
// style attributes / CSS custom-property names.
function rowToSubject(r) {
  const slug = String(r.slug || r.id || '');
  const colorHex = HEX_COLOR_RE.test(String(r.color_hex || '')) ? r.color_hex : null;
  return {
    id: slug,
    name: r.name || '',
    colorHex,
    examDate: r.exam_date || null,
    color: colorHex || `var(--subject-${SLUG_RE.test(slug) ? slug : 'none'})`
  };
}

function rowToReview(r) {
  return {
    id: r.id,
    date: r.date,
    good: r.good || '',
    gap: r.gap || '',
    createdAt: r.created_at
  };
}

function mergeByIdPreferNewest(remote = [], local = []) {
  const map = new Map();
  [...local, ...remote].forEach(item => {
    if (!item?.id) return;
    const prev = map.get(item.id);
    if (!prev) {
      map.set(item.id, item);
      return;
    }
    const prevTs = Date.parse(prev.updatedAt || prev.createdAt || 0) || 0;
    const nextTs = Date.parse(item.updatedAt || item.createdAt || 0) || 0;
    map.set(item.id, nextTs >= prevTs ? item : prev);
  });
  return [...map.values()];
}

/* ── Profile (settings) ────────────────────────────────────── */
function splitProfileSettings(raw = {}) {
  const { [APP_DATA_KEY]: appData = {}, ...settings } = raw || {};
  return { settings, appData };
}

function buildAppData(state) {
  const mockPdfById = {};
  const subjectPdfById = {};
  (state.mocks || []).forEach(m => {
    if (m?.id && m?.pdfAttachment?.dataUrl) mockPdfById[m.id] = m.pdfAttachment;
  });
  (state.subjects || []).forEach(s => {
    if (s?.id && Array.isArray(s.pdfs) && s.pdfs.length) subjectPdfById[s.id] = s.pdfs;
  });
  return {
    schedulePrefs: state.schedulePrefs || null,
    scheduleBlocks: state.scheduleBlocks || [],
    achievements: state.achievements || {},
    archivedSubjects: state.archivedSubjects || [],
    materials: state.materials || [],
    mockPdfById,
    subjectPdfById,
    scheduleCache: scheduleSync.loadCache(),
    eventSubjectMap: scheduleSync.loadOverrides()
  };
}

// Profiles are created by the database trigger on sign-up; clients may only UPDATE
// name/settings/updated_at of their own row (column-level grant + RLS).
function updateProfile(userId, name, settings) {
  return supabase.from('profiles').update({
    name: String(name || '').slice(0, 80),
    settings,
    updated_at: new Date().toISOString()
  }).eq('id', userId);
}

async function upsertProfileSettings(userId, settings) {
  const current = await supabase.from('profiles').select('settings').eq('id', userId).single();
  const currentData = assertOk(current, 'profile-settings:select', { allowNoRows: true });
  const appData = currentData?.settings?.[APP_DATA_KEY] || {};
  assertOk(await updateProfile(userId, settings.name, { ...settings, [APP_DATA_KEY]: appData }), 'profile-settings:update');
}

async function upsertProfileState(userId, state) {
  const settings = state.settings || {};
  assertOk(await updateProfile(userId, settings.name, { ...settings, [APP_DATA_KEY]: buildAppData(state) }), 'profile-state:update');
}

/* ── Load all data ─────────────────────────────────────────── */
export async function loadAllData(userId, defaultState) {
  setSyncing(true);
  try {
    const [
      sessionsResp,
      todosResp,
      errorsResp,
      mocksResp,
      reviewsResp,
      subjectsResp,
      profileResp
    ] = await Promise.all([
      supabase.from('sessions').select('*').eq('user_id', userId).order('started_at', { ascending: false }),
      supabase.from('todos').select('*').eq('user_id', userId),
      supabase.from('error_log').select('*').eq('user_id', userId),
      supabase.from('mocks').select('*').eq('user_id', userId),
      supabase.from('weekly_reviews').select('*').eq('user_id', userId),
      supabase.from('subjects').select('*').eq('user_id', userId),
      supabase.from('profiles').select('*').eq('id', userId).single()
    ]);
    const sessionsRaw = assertOk(sessionsResp, 'load:sessions') || [];
    const todosRaw = assertOk(todosResp, 'load:todos') || [];
    const errorsRaw = assertOk(errorsResp, 'load:errors') || [];
    const mocksRaw = assertOk(mocksResp, 'load:mocks') || [];
    const reviewsRaw = assertOk(reviewsResp, 'load:reviews') || [];
    const subjectsRaw = assertOk(subjectsResp, 'load:subjects') || [];
    const profile = assertOk(profileResp, 'load:profile', { allowNoRows: true });

    const remoteSubjects = subjectsRaw.map(rowToSubject);
    const { settings: profileSettings, appData } = splitProfileSettings(profile?.settings || {});
    const subjectPdfById = appData.subjectPdfById || {};
    const localSubjectById = new Map((defaultState.subjects || []).map(s => [s.id, s]));
    const withSubjectPdfs = (remoteSubjects.length ? remoteSubjects : defaultState.subjects).map(s => ({
      ...s,
      pdfs: Array.isArray(subjectPdfById[s.id])
        ? subjectPdfById[s.id]
        : (Array.isArray(localSubjectById.get(s.id)?.pdfs) ? localSubjectById.get(s.id).pdfs : (Array.isArray(s.pdfs) ? s.pdfs : []))
    }));
    const subjects = withSubjectPdfs;

    // If no subjects in DB yet, seed them
    if (!remoteSubjects.length && defaultState.subjects?.length) {
      try {
        const results = await Promise.all(
          defaultState.subjects.map(s => supabase.from('subjects').upsert(subjectToRow(s, userId)))
        );
        results.forEach(({ error }) => { if (error) console.warn('[Sync] subjects:', error.message); });
      } catch (e) {
        console.warn('[Sync] subjects exception:', e);
      }
    }

    if (appData.scheduleCache) {
      scheduleSync.saveCache(appData.scheduleCache.events || [], appData.scheduleCache.lastSyncedAt || null);
    }
    if (appData.eventSubjectMap) {
      scheduleSync.saveOverrides(appData.eventSubjectMap);
    }

    const hasProfileSettings = Object.keys(profileSettings || {}).length > 0;
    const settings = hasProfileSettings
      ? { ...defaultState.settings, ...profileSettings, name: profile.name || profileSettings.name || defaultState.settings.name }
      : defaultState.settings;

    const mockPdfById = appData.mockPdfById || {};
    const mocks = mocksRaw.map(rowToMock).map(m => ({
      ...m,
      pdfAttachment: mockPdfById[m.id] || null
    }));

    const mergedMaterials = mergeByIdPreferNewest(
      Array.isArray(appData.materials) ? appData.materials : [],
      Array.isArray(defaultState.materials) ? defaultState.materials : []
    );

    return {
      ...defaultState,
      settings,
      subjects,
      schedulePrefs: appData.schedulePrefs || defaultState.schedulePrefs,
      scheduleBlocks: appData.scheduleBlocks || defaultState.scheduleBlocks || [],
      achievements: appData.achievements || defaultState.achievements || {},
      archivedSubjects: appData.archivedSubjects || defaultState.archivedSubjects || [],
      materials: mergedMaterials,
      sessions:      sessionsRaw.map(rowToSession),
      todos:         todosRaw.map(rowToTodo),
      errorLog:      errorsRaw.map(rowToError),
      mocks,
      weeklyReviews: reviewsRaw.map(rowToReview)
    };
  } finally {
    setSyncing(false);
  }
}

/* ── Individual push operations ────────────────────────────── */
async function push(type, data, userId) {
  if (!userId) return;
  if (!navigator.onLine) { enqueue({ type, data }, userId); return; }
  setSyncing(true);
  try {
    await processEntry({ type, data }, userId);
  } catch (err) {
    console.warn(`[Sync] ${type} failed, queuing:`, err.message);
    enqueue({ type, data }, userId);
  } finally {
    setSyncing(false);
  }
}

export const pushSession  = (s, uid) => push('upsert-session', s, uid);
export const pushTodo     = (t, uid) => push('upsert-todo', t, uid);
export const pushError    = (e, uid) => push('upsert-error', e, uid);
export const pushMock     = (m, uid) => push('upsert-mock', m, uid);
export const pushSubject  = (s, uid) => push('upsert-subject', s, uid);
export const pushReview   = (r, uid) => push('upsert-review', r, uid);
export const pushSettings = (settings, uid) => push('upsert-settings', settings, uid);
export const pushProfileState = (state, uid) => push('upsert-profile-data', state, uid);

export const deleteSession = (id, uid) => push('delete-session', { id }, uid);
export const deleteTodo    = (id, uid) => push('delete-todo', { id }, uid);
export const deleteError   = (id, uid) => push('delete-error', { id }, uid);
export const deleteMock    = (id, uid) => push('delete-mock', { id }, uid);
export const deleteSubject = (id, uid) => push('delete-subject', { id }, uid);

/* ── Offline edits on top of the server state ──────────────── */
const PENDING_TARGETS = {
  session: 'sessions', todo: 'todos', error: 'errorLog', mock: 'mocks', review: 'weeklyReviews', subject: 'subjects'
};

/**
 * Re-applies writes that are still queued for this user (offline or failed) onto a
 * freshly loaded server state, in queue order. Without this, a reload while offline
 * edits are pending would hide them until they reach the server.
 */
export function applyPendingToState(state, userId, queue = getQueue()) {
  const next = { ...state };
  for (const entry of queue) {
    if (entry?.userId !== userId) continue;
    const m = /^(upsert|delete)-(session|todo|error|mock|review|subject)$/.exec(entry.type || '');
    if (!m) continue;
    const key = PENDING_TARGETS[m[2]];
    const list = Array.isArray(next[key]) ? next[key] : [];
    const id = entry.data?.id;
    if (!id) continue;
    if (m[1] === 'delete') next[key] = list.filter(x => x?.id !== id);
    else next[key] = list.some(x => x?.id === id)
      ? list.map(x => (x?.id === id ? { ...x, ...entry.data } : x))
      : [...list, entry.data];
  }
  return next;
}

/* ── Push the whole local state (login, before sign-out) ───── */
// Tolerant: one rejected row must not abort the rest (see importState).
export async function migrateLocalData(localState, userId) {
  return importState(localState, userId);
}

/**
 * Pushes an imported backup item by item. A failing item (e.g. an id that still
 * belongs to a legacy owner in the database and is therefore rejected by RLS) does
 * not abort the import: transient failures are queued, permanent ones dead-lettered.
 */
export async function importState(state, userId) {
  const entries = [
    ...(state.subjects || []).map(d => ({ type: 'upsert-subject', data: d })),
    ...(state.sessions || []).filter(s => !s.isDemo).map(d => ({ type: 'upsert-session', data: d })),
    ...(state.todos || []).map(d => ({ type: 'upsert-todo', data: d })),
    ...(state.errorLog || []).filter(e => !e.isDemo).map(d => ({ type: 'upsert-error', data: d })),
    ...(state.mocks || []).filter(m => !m.isDemo).map(d => ({ type: 'upsert-mock', data: d })),
    ...(state.weeklyReviews || []).map(d => ({ type: 'upsert-review', data: d })),
    { type: 'upsert-profile-data', data: state }
  ];
  const result = { ok: 0, queued: 0, rejected: 0 };
  setSyncing(true);
  try {
    for (const e of entries) {
      try {
        if (!navigator.onLine) throw Object.assign(new Error('offline'), { code: null });
        await processEntry(e, userId);
        result.ok++;
      } catch (err) {
        if (isPermanentSyncError(err)) { addDeadLetter({ ...e, userId, qid: crypto.randomUUID(), ts: Date.now() }, err); result.rejected++; }
        else { enqueue(e, userId); result.queued++; }
      }
    }
  } finally {
    setSyncing(false);
  }
  return result;
}

/* ── Sync indicator ────────────────────────────────────────── */
let _syncCount = 0;
function setSyncing(on) {
  _syncCount = Math.max(0, _syncCount + (on ? 1 : -1));
  const dot = typeof document !== 'undefined' ? document.getElementById('sync-dot') : null;
  if (dot) dot.dataset.active = _syncCount > 0 ? 'true' : 'false';
}

/* ── Offline banner ────────────────────────────────────────── */
export function initOfflineHandling(userId) {
  const updateBanner = () => {
    const banner = document.getElementById('offline-banner');
    if (banner) banner.hidden = navigator.onLine;
  };
  updateBanner();
  window.addEventListener('online', () => {
    updateBanner();
    flushQueue(userId);
  });
  window.addEventListener('offline', updateBanner);
}
