import { describe, it, expect, vi, beforeEach } from 'vitest';

// Fake supabase-js query builder that records every request.
const calls = [];
let failWith = null;          // (call) => error | null
function builder(table) {
  const call = { table, op: null, payload: null, filters: [] };
  const b = {
    select() { call.op = call.op || 'select'; return b; },
    upsert(p) { call.op = 'upsert'; call.payload = p; return b; },
    update(p) { call.op = 'update'; call.payload = p; return b; },
    insert(p) { call.op = 'insert'; call.payload = p; return b; },
    delete() { call.op = 'delete'; return b; },
    eq(k, v) { call.filters.push([k, v]); return b; },
    order() { return b; },
    single() { return b; },
    then(res, rej) {
      calls.push(call);
      const error = failWith?.(call) || null;
      return Promise.resolve({ data: error ? null : (call.op === 'select' ? [] : null), error }).then(res, rej);
    }
  };
  return b;
}
vi.mock('../../js/supabase.js', () => ({
  supabase: { from: t => builder(t), auth: {} },
  isSupabaseFallback: false
}));

const Sync = await import('../../js/sync.js');
const { subjectRowId } = await import('../../js/lib/ids.js');

const U = '11111111-1111-4111-8111-111111111111';
const OTHER = 'ddb71b69-0000-4000-8000-000000000000';
const queue = () => JSON.parse(localStorage.getItem('learn.sync_queue') || '[]');
const dead = () => JSON.parse(localStorage.getItem('learn.sync_deadletter') || '[]');
const session = id => ({ id, subjectId: 'math', startedAt: '2026-12-01T10:00:00Z', durationSeconds: 60, tasks: [] });

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  failWith = null;
  __setOnline(true);
});

describe('offline queue', () => {
  it('queues writes while offline and sends nothing', async () => {
    __setOnline(false);
    await Sync.pushSession(session('s1'), U);
    await Sync.deleteTodo('t1', U);
    expect(calls).toHaveLength(0);
    expect(queue().map(e => [e.type, e.userId])).toEqual([['upsert-session', U], ['delete-todo', U]]);
  });

  it('flushes in order once online, always with the auth uid as owner', async () => {
    __setOnline(false);
    await Sync.pushSession(session('s1'), U);
    await Sync.pushSession({ ...session('s1'), note: 'v2' }, U);
    __setOnline(true);
    const r = await Sync.flushQueue(U);
    expect(r).toEqual({ sent: 2, failed: 0, deadLettered: 0 });
    expect(calls.map(c => [c.op, c.payload.note])).toEqual([['upsert', null], ['upsert', 'v2']]);
    calls.forEach(c => expect(c.payload.user_id).toBe(U));
    expect(queue()).toEqual([]);
  });

  it('never sends entries of another (legacy) identity with the current session', async () => {
    localStorage.setItem('learn.sync_queue', JSON.stringify([
      { type: 'upsert-session', data: session('legacy'), userId: OTHER, qid: 'q1', ts: 1 },
      { type: 'upsert-session', data: session('mine'), userId: U, qid: 'q2', ts: 2 }
    ]));
    await Sync.flushQueue(U);
    expect(calls.map(c => c.payload.id)).toEqual(['mine']);
    expect(queue().map(e => e.qid)).toEqual(['q1']);
  });

  it('keeps transient failures in the queue with an attempt counter', async () => {
    __setOnline(false);
    await Sync.pushSession(session('s1'), U);
    __setOnline(true);
    failWith = () => ({ message: 'upstream', status: 503 });
    const r = await Sync.flushQueue(U);
    expect(r.failed).toBe(1);
    expect(queue()[0].attempts).toBe(1);
    expect(dead()).toEqual([]);
  });

  it('moves permanent failures (RLS 42501) to the dead-letter list instead of dropping them', async () => {
    __setOnline(false);
    await Sync.pushSession(session('foreign-id'), U);
    __setOnline(true);
    failWith = () => ({ message: 'new row violates row-level security policy', code: '42501', status: 403 });
    const r = await Sync.flushQueue(U);
    expect(r.deadLettered).toBe(1);
    expect(queue()).toEqual([]);
    expect(dead()[0]).toMatchObject({ type: 'upsert-session', data: { id: 'foreign-id' }, error: { code: '42501' } });
  });

  it('a failed online push is queued for later', async () => {
    failWith = () => ({ message: 'Failed to fetch' });
    await Sync.pushTodo({ id: 't1', title: 'x' }, U);
    expect(queue().map(e => e.type)).toEqual(['upsert-todo']);
  });

  it('concurrent flushes do not send entries twice', async () => {
    __setOnline(false);
    await Sync.pushSession(session('s1'), U);
    __setOnline(true);
    await Promise.all([Sync.flushQueue(U), Sync.flushQueue(U)]);
    expect(calls).toHaveLength(1);
  });

  it('classifies errors', () => {
    expect(Sync.isPermanentSyncError({ code: '42501' })).toBe(true);
    expect(Sync.isPermanentSyncError({ code: '23503' })).toBe(true);
    expect(Sync.isPermanentSyncError({ code: 'PGRST301', status: 401 })).toBe(false);
    expect(Sync.isPermanentSyncError({ status: 500 })).toBe(false);
    expect(Sync.isPermanentSyncError({ message: 'Failed to fetch' })).toBe(false);
  });
});

describe('applyPendingToState', () => {
  it('re-applies pending upserts and deletes on top of the server state', () => {
    const server = { sessions: [session('a'), session('b')], todos: [{ id: 't1', title: 'server' }] };
    const q = [
      { type: 'upsert-session', userId: U, data: session('c') },
      { type: 'delete-session', userId: U, data: { id: 'a' } },
      { type: 'upsert-todo', userId: U, data: { id: 't1', title: 'offline edit' } },
      { type: 'upsert-session', userId: OTHER, data: session('legacy') }
    ];
    const out = Sync.applyPendingToState(server, U, q);
    expect(out.sessions.map(s => s.id)).toEqual(['b', 'c']);
    expect(out.todos[0].title).toBe('offline edit');
    expect(server.sessions).toHaveLength(2);   // input not mutated
  });
});

describe('profile and import writes', () => {
  it('profile state is written with UPDATE on the own row (no client INSERT/upsert)', async () => {
    await Sync.pushProfileState({ settings: { name: 'Ali', theme: 'dark' } }, U);
    const c = calls.find(x => x.table === 'profiles');
    expect(c.op).toBe('update');
    expect(c.filters).toEqual([['id', U]]);
    expect(c.payload).not.toHaveProperty('id');
    expect(c.payload.settings.theme).toBe('dark');
    expect(c.payload.settings.__appData).toBeTruthy();
  });

  it('subjects get the deterministic id of the authenticated owner', async () => {
    await Sync.pushSubject({ id: 'math', name: 'Mathe', colorHex: '#3B82F6' }, U);
    expect(calls[0].payload.id).toBe(subjectRowId({ id: 'math' }, U));
    expect(calls[0].payload.user_id).toBe(U);
  });

  it('importState continues after rejected rows and reports them', async () => {
    failWith = c => (c.payload?.id === 'foreign' ? { code: '42501', message: 'rls' } : null);
    const r = await Sync.importState({ settings: { name: 'A' }, sessions: [session('ok1'), session('foreign'), session('ok2')], subjects: [] }, U);
    expect(r).toEqual({ ok: 3, queued: 0, rejected: 1 });   // 2 sessions + profile
    expect(dead()).toHaveLength(1);
  });

  it('importState queues everything while offline', async () => {
    __setOnline(false);
    const r = await Sync.importState({ settings: {}, sessions: [session('x')] }, U);
    expect(r.queued).toBe(2);
    expect(calls).toHaveLength(0);
  });
});
