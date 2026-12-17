// End-to-end tests against the LOCAL staging stack (real Supabase Auth, PostgREST, Storage,
// Postgres 17 + the app containers). Skipped unless STAGING_SUPABASE_URL is set, i.e. they
// run in CI (job "staging-e2e") or on the Dell via scripts/staging/staging.sh.
//
//   STAGING_SUPABASE_URL  http://127.0.0.1:55321      (refuses anything else)
//   STAGING_ANON_KEY      local anon key from `supabase status`
//   STAGING_APP_URL       http://127.0.0.1:8081       (web + api containers)
//   RESTORE_VERIFY=1      second pass after scripts/staging/restore-rehearsal.sh selftest:
//                         existing users must sign in with their passwords, data intact.
import { describe, it, expect, beforeAll } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { subjectRowId } from '../../js/lib/ids.js';

const URL_ = process.env.STAGING_SUPABASE_URL || '';
const KEY = process.env.STAGING_ANON_KEY || '';
const APP = (process.env.STAGING_APP_URL || '').replace(/\/$/, '');
const RESTORE_VERIFY = process.env.RESTORE_VERIFY === '1';
const enabled = Boolean(URL_ && KEY);

if (enabled && !/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(URL_)) {
  throw new Error('staging e2e only runs against the local stack');
}

const PASSWORD = 'Staging-Test-2026';
const USERS = { A: 'e2e-a@example.org', B: 'e2e-b@example.org' };
const client = () => createClient(URL_, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const PDF = new Blob(['%PDF-1.4\n%staging\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'], { type: 'application/pdf' });

async function signIn(email) {
  const c = client();
  const { data, error } = await c.auth.signInWithPassword({ email, password: PASSWORD });
  return { c, user: data?.user, session: data?.session, error };
}

async function signInOrUp(email) {
  let r = await signIn(email);
  if (r.error) {
    const c = client();
    const { data, error } = await c.auth.signUp({ email, password: PASSWORD, options: { data: { name: email.split('@')[0] } } });
    expect(error).toBeNull();
    expect(data.session, 'staging has e-mail confirmation disabled').toBeTruthy();
    r = { c, user: data.user, session: data.session, error: null };
  }
  return r;
}

describe.skipIf(!enabled || RESTORE_VERIFY)('staging: real Supabase stack', () => {
  let A, B, anon, subjectId;

  beforeAll(async () => {
    A = await signInOrUp(USERS.A);
    B = await signInOrUp(USERS.B);
    anon = client();
    subjectId = subjectRowId({ id: 'math' }, A.user.id);
  });

  it('auth: anonymous sign-in is disabled, weak passwords are rejected', async () => {
    const { error } = await client().auth.signInAnonymously();
    expect(error).toBeTruthy();
    const weak = await client().auth.signUp({ email: 'weak@example.org', password: 'short1' });
    expect(weak.error).toBeTruthy();
  });

  it('trigger: every new auth user gets exactly one profile', async () => {
    const { data, error } = await A.c.from('profiles').select('id, name');
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect(data[0].id).toBe(A.user.id);
  });

  it('profiles: own update allowed, client insert/delete denied', async () => {
    const upd = await A.c.from('profiles').update({ settings: { theme: 'dark' } }).eq('id', A.user.id).select('id');
    expect(upd.error).toBeNull();
    expect(upd.data).toHaveLength(1);
    const ins = await A.c.from('profiles').insert({ id: crypto.randomUUID(), name: 'x' });
    expect(ins.error).toBeTruthy();
    const del = await A.c.from('profiles').delete().eq('id', A.user.id).select('id');
    expect(del.error).toBeTruthy();
  });

  it('owner can write; another user can neither read, change nor delete it', async () => {
    const up = await A.c.from('subjects').upsert({ id: subjectId, user_id: A.user.id, slug: 'math', name: 'Mathe', color_hex: '#336699' }).select('id');
    expect(up.error).toBeNull();
    const s = await A.c.from('sessions').upsert({ id: subjectRowId({ id: 'sess-1' }, A.user.id), user_id: A.user.id, subject_id: 'math', duration_seconds: 1500 }).select('id');
    expect(s.error).toBeNull();

    const read = await B.c.from('subjects').select('id').eq('id', subjectId);
    expect(read.data).toEqual([]);
    const change = await B.c.from('subjects').update({ name: 'hacked' }).eq('id', subjectId).select('id');
    expect(change.data ?? []).toEqual([]);
    const del = await B.c.from('subjects').delete().eq('id', subjectId).select('id');
    expect(del.data ?? []).toEqual([]);
    const forge = await B.c.from('subjects').insert({ id: crypto.randomUUID(), user_id: A.user.id, slug: 'x', name: 'forged' });
    expect(forge.error).toBeTruthy();
    const steal = await B.c.from('subjects').upsert({ id: subjectId, user_id: B.user.id, slug: 'math', name: 'stolen' });
    expect(steal.error).toBeTruthy();

    const still = await A.c.from('subjects').select('name').eq('id', subjectId).single();
    expect(still.data.name).toBe('Mathe');
  });

  it('unauthenticated clients get no private data', async () => {
    for (const t of ['profiles', 'subjects', 'sessions', 'todos', 'mocks', 'weekly_reviews', 'error_log', 'ai_chat_messages']) {
      const { data } = await anon.from(t).select('*').limit(5);
      expect(data ?? [], t).toEqual([]);
    }
  });

  it('admin tooling is not reachable through the API', async () => {
    const r1 = await A.c.rpc('inventory');
    expect(r1.error).toBeTruthy();
    const r2 = await A.c.schema('migration_admin').from('identity_map').select('*');
    expect(r2.error).toBeTruthy();
    const r3 = await A.c.rpc('handle_new_user');
    expect(r3.error).toBeTruthy();
  });

  it('storage: own folder only, PDF only', async () => {
    const own = await A.c.storage.from('materials').upload(`${A.user.id}/math/a.pdf`, PDF, { contentType: 'application/pdf', upsert: true });
    expect(own.error).toBeNull();
    const foreign = await A.c.storage.from('materials').upload(`${B.user.id}/math/x.pdf`, PDF, { contentType: 'application/pdf' });
    expect(foreign.error).toBeTruthy();
    const html = await A.c.storage.from('materials').upload(`${A.user.id}/math/x.html`, new Blob(['<script>1</script>'], { type: 'text/html' }), { contentType: 'text/html' });
    expect(html.error).toBeTruthy();
    const steal = await B.c.storage.from('materials').download(`${A.user.id}/math/a.pdf`);
    expect(steal.error).toBeTruthy();
    const pub = await anon.storage.from('materials').download(`${A.user.id}/math/a.pdf`);
    expect(pub.error).toBeTruthy();
  });

  it.skipIf(!APP)('app: ICS API requires a real session; CSP points at the staging stack', async () => {
    const body = JSON.stringify({ url: 'https://evil.example.org/a.ics' });
    const noAuth = await fetch(`${APP}/api/ics`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    expect(noAuth.status).toBe(401);
    const forged = await fetch(`${APP}/api/ics`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.x' }, body });
    expect(forged.status).toBe(401);
    const ok = await fetch(`${APP}/api/ics`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${A.session.access_token}` }, body });
    expect(ok.status).toBe(400);
    expect((await ok.json()).error).toBe('host_not_allowed');

    const page = await fetch(`${APP}/`);
    const csp = page.headers.get('content-security-policy') || '';
    expect(csp).toContain(`connect-src 'self' ${URL_.replace(/\/$/, '')}`);
    expect(csp).not.toContain('upgrade-insecure-requests');
  });
});

describe.skipIf(!enabled || !RESTORE_VERIFY)('staging: after restore rehearsal', () => {
  it('existing users sign in with their original passwords and see only their data', async () => {
    const A = await signIn(USERS.A);
    const B = await signIn(USERS.B);
    expect(A.error).toBeNull();
    expect(B.error).toBeNull();
    const subjectId = subjectRowId({ id: 'math' }, A.user.id);
    const mine = await A.c.from('subjects').select('name').eq('id', subjectId).single();
    expect(mine.data?.name).toBe('Mathe');
    const sessions = await A.c.from('sessions').select('id');
    expect(sessions.data.length).toBeGreaterThan(0);
    const foreign = await B.c.from('subjects').select('id').eq('id', subjectId);
    expect(foreign.data).toEqual([]);
    // Storage is deliberately not checked through the Storage API here: a database dump
    // restores storage METADATA only (identical fingerprint of storage.objects in the
    // restore selftest), not the files, and the Storage API does not list restored objects.
    // Files need their own backup – runbook finding W4 (production bucket currently empty).
  });

  it('registration still creates a profile after the restore (trigger restored)', async () => {
    const email = `e2e-after-restore-${Date.now()}@example.org`;
    const c = client();
    const { data, error } = await c.auth.signUp({ email, password: PASSWORD });
    expect(error).toBeNull();
    const p = await c.from('profiles').select('id');
    expect(p.data).toEqual([{ id: data.user.id }]);
  });
});
