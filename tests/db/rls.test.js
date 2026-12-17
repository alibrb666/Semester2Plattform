import { describe, it, expect, beforeAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  createDb, applyMigrations, asUser, asAnon, createAuthUser, count, ALL_TABLES, APP_TABLES
} from './helpers.js';

const rowFor = (table, userId, id = randomUUID()) => {
  switch (table) {
    case 'subjects': return { sql: `insert into public.subjects (id, user_id, slug, name) values ($1,$2,$3,'S')`, params: [id, userId, `s-${id.slice(0, 6)}`] };
    case 'ai_chat_messages': return { sql: `insert into public.ai_chat_messages (id, user_id, source_id, role, content) values ($1,$2,'src','user','hi')`, params: [id, userId] };
    case 'weekly_reviews': return { sql: `insert into public.weekly_reviews (id, user_id, good) values ($1,$2,'x')`, params: [id, userId] };
    default: return { sql: `insert into public.${table} (id, user_id) values ($1,$2)`, params: [id, userId] };
  }
};

describe('pre-incident baseline (sanity check of the fixture)', () => {
  it('anon could read every profile before the fix', async () => {
    const db = await createDb();
    await createAuthUser(db, { email: 'x@example.org' });
    const n = await asAnon(db, tx => tx.query('select count(*)::int as n from public.profiles'));
    expect(n.rows[0].n).toBe(1);
  });
});

describe('security baseline: RLS with two independent users', () => {
  let db, A, B, rowsA, rowsB;

  beforeAll(async () => {
    db = await createDb();
    await applyMigrations(db);
    A = await createAuthUser(db, { email: 'a@example.org', name: 'Alice' });
    B = await createAuthUser(db, { email: 'b@example.org', name: 'Bob' });
    rowsA = {}; rowsB = {};
    for (const t of APP_TABLES) {
      const a = rowFor(t, A); const b = rowFor(t, B);
      await asUser(db, A, tx => tx.query(a.sql, a.params));
      await asUser(db, B, tx => tx.query(b.sql, b.params));
      rowsA[t] = a.params[0]; rowsB[t] = b.params[0];
    }
  });

  it('RLS is enabled on all 8 application tables', async () => {
    const { rows } = await db.query(
      `select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relname = any($1)`, [ALL_TABLES]);
    expect(rows).toHaveLength(8);
    rows.forEach(r => expect(r.relrowsecurity, r.relname).toBe(true));
  });

  it('no table privileges remain for PUBLIC or anon', async () => {
    const n = await count(db, `select count(*) from information_schema.role_table_grants
      where table_schema='public' and table_name = any($1) and grantee in ('PUBLIC','anon')`, [ALL_TABLES]);
    expect(n).toBe(0);
  });

  it('every policy targets authenticated only and has explicit conditions', async () => {
    const { rows } = await db.query(`select tablename, policyname, roles, cmd, qual, with_check
      from pg_policies where schemaname='public'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const p of rows) {
      expect(p.roles, p.policyname).toEqual(['authenticated']);
      if (['SELECT', 'DELETE', 'UPDATE', 'ALL'].includes(p.cmd)) expect(p.qual, p.policyname).toBeTruthy();
      if (['INSERT', 'UPDATE', 'ALL'].includes(p.cmd)) expect(p.with_check, p.policyname).toBeTruthy();
    }
  });

  it.each(ALL_TABLES)('anon cannot read %s', async t => {
    await expect(asAnon(db, tx => tx.query(`select * from public.${t}`))).rejects.toThrow(/permission denied/);
  });

  it.each(APP_TABLES)('user A sees only own rows in %s', async t => {
    const { rows } = await asUser(db, A, tx => tx.query(`select id, user_id from public.${t}`));
    expect(rows.length).toBe(1);
    expect(rows[0].user_id).toBe(A);
  });

  it('user A sees only own profile', async () => {
    const { rows } = await asUser(db, A, tx => tx.query('select id, name from public.profiles'));
    expect(rows).toEqual([{ id: A, name: 'Alice' }]);
  });

  it.each(APP_TABLES.filter(t => t !== 'ai_chat_messages'))('user A cannot update B rows in %s', async t => {
    const res = await asUser(db, A, tx => tx.query(`update public.${t} set user_id = user_id where id = $1`, [rowsB[t]]));
    expect(res.affectedRows).toBe(0);
  });

  it.each(APP_TABLES)('user A cannot delete B rows in %s', async t => {
    const res = await asUser(db, A, tx => tx.query(`delete from public.${t} where id = $1`, [rowsB[t]]));
    expect(res.affectedRows).toBe(0);
    expect(await count(db, `select count(*) from public.${t} where id = $1`, [rowsB[t]])).toBe(1);
  });

  it.each(APP_TABLES)('user A cannot insert rows owned by B into %s', async t => {
    const r = rowFor(t, B);
    await expect(asUser(db, A, tx => tx.query(r.sql, r.params))).rejects.toThrow(/row-level security/);
  });

  it.each(APP_TABLES.filter(t => t !== 'ai_chat_messages'))('user A cannot move own row in %s to B', async t => {
    await expect(asUser(db, A, tx => tx.query(`update public.${t} set user_id = $1 where id = $2`, [B, rowsA[t]])))
      .rejects.toThrow(/row-level security/);
  });

  it('upsert with the id of a foreign row cannot overwrite it (PostgREST upsert path)', async () => {
    await expect(asUser(db, A, tx => tx.query(
      `insert into public.sessions (id, user_id, note) values ($1, $2, 'hijack')
       on conflict (id) do update set note = excluded.note, user_id = excluded.user_id`, [rowsB.sessions, A])))
      .rejects.toThrow(/row-level security/);
    const { rows } = await db.query('select user_id, note from public.sessions where id = $1', [rowsB.sessions]);
    expect(rows[0]).toEqual({ user_id: B, note: null });
  });

  it('profiles: clients may update name/settings of their own profile only', async () => {
    await asUser(db, A, tx => tx.query(`update public.profiles set settings = '{"theme":"dark"}' where id = $1`, [A]));
    const res = await asUser(db, A, tx => tx.query(`update public.profiles set name = 'pwned' where id = $1`, [B]));
    expect(res.affectedRows).toBe(0);
    await expect(asUser(db, A, tx => tx.query(`update public.profiles set id = $1 where id = $2`, [randomUUID(), A])))
      .rejects.toThrow(/permission denied/);
  });

  it('profiles: clients cannot insert or delete profiles', async () => {
    await expect(asUser(db, A, tx => tx.query(`insert into public.profiles (id, name) values ($1,'x')`, [A])))
      .rejects.toThrow(/permission denied/);
    await expect(asUser(db, A, tx => tx.query(`delete from public.profiles where id = $1`, [A])))
      .rejects.toThrow(/permission denied/);
  });

  it('ai_chat_messages are not updatable by clients', async () => {
    await expect(asUser(db, A, tx => tx.query(`update public.ai_chat_messages set content='x' where id=$1`, [rowsA.ai_chat_messages])))
      .rejects.toThrow(/permission denied/);
  });

  it('anonymous Supabase sessions see nothing, not even their own rows', async () => {
    const { rows } = await asUser(db, A, tx => tx.query('select * from public.sessions'), { anonymous: true });
    expect(rows).toHaveLength(0);
    const r = rowFor('todos', A);
    await expect(asUser(db, A, tx => tx.query(r.sql, r.params), { anonymous: true })).rejects.toThrow(/row-level security/);
  });

  it('a JWT without sub sees nothing', async () => {
    const { rows } = await db.transaction(async tx => {
      await tx.query(`select set_config('request.jwt.claims', '{"role":"authenticated"}', true)`);
      await tx.exec('set local role authenticated');
      return tx.query('select * from public.sessions');
    });
    expect(rows).toHaveLength(0);
  });

  it('no SECURITY DEFINER function in public is executable by anon/authenticated', async () => {
    const { rows } = await db.query(`
      select p.proname, has_function_privilege('anon', p.oid, 'execute') as anon_x,
             has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
             p.proconfig
        from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef`);
    expect(rows.map(r => r.proname)).toContain('handle_new_user');
    for (const r of rows) {
      expect(r.anon_x, r.proname).toBe(false);
      expect(r.auth_x, r.proname).toBe(false);
      expect(r.proconfig, r.proname).toContain('search_path=pg_catalog, pg_temp');
    }
  });

  it('migration_admin schema is not accessible to API roles', async () => {
    await expect(asUser(db, A, tx => tx.query('select * from migration_admin.identity_map'))).rejects.toThrow(/permission denied/);
    await expect(asAnon(db, tx => tx.query('select migration_admin.inventory()'))).rejects.toThrow(/permission denied/);
  });

  it('migrations are idempotent (second application changes nothing)', async () => {
    const before = await db.query(`select tablename, policyname, cmd, roles, qual, with_check from pg_policies where schemaname='public' order by 1,2`);
    await applyMigrations(db);
    const after = await db.query(`select tablename, policyname, cmd, roles, qual, with_check from pg_policies where schemaname='public' order by 1,2`);
    expect(after.rows).toEqual(before.rows);
  });
});

describe('handle_new_user()', () => {
  let db;
  beforeAll(async () => {
    db = await createDb();
    await applyMigrations(db);
  });

  it('creates exactly one profile with name from metadata', async () => {
    const id = await createAuthUser(db, { email: 'c@example.org', name: '  Carla  ' });
    const { rows } = await db.query('select name, settings from public.profiles where id = $1', [id]);
    expect(rows).toEqual([{ name: 'Carla', settings: {} }]);
  });

  it('falls back to the e-mail local part, then to "Nutzer"', async () => {
    const id1 = await createAuthUser(db, { email: 'dora@example.org' });
    const id2 = await createAuthUser(db, {});
    const { rows } = await db.query('select id, name from public.profiles where id = any($1)', [[id1, id2]]);
    expect(Object.fromEntries(rows.map(r => [r.id, r.name]))).toEqual({ [id1]: 'dora', [id2]: 'Nutzer' });
  });

  it('keeps an existing profile untouched (idempotent)', async () => {
    const id = randomUUID();
    await db.query(`insert into public.profiles (id, name, settings) values ($1, 'Vorher', '{"a":1}')`, [id]);
    await createAuthUser(db, { id, email: 'e@example.org', name: 'Neu' });
    const { rows } = await db.query('select name, settings from public.profiles where id = $1', [id]);
    expect(rows[0]).toEqual({ name: 'Vorher', settings: { a: 1 } });
  });

  it('a failing profile insert aborts the sign-up (no auth user without profile)', async () => {
    await db.exec(`alter table public.profiles add constraint test_name_short check (length(name) < 20)`);
    try {
      const id = randomUUID();
      await expect(createAuthUser(db, { id, email: 'f@example.org', name: 'x'.repeat(40) })).rejects.toThrow(/test_name_short/);
      expect(await count(db, 'select count(*) from auth.users where id = $1', [id])).toBe(0);
      expect(await count(db, 'select count(*) from public.profiles where id = $1', [id])).toBe(0);
    } finally {
      await db.exec(`alter table public.profiles drop constraint test_name_short`);
    }
  });

  it('every auth user has a profile', async () => {
    expect(await count(db, `select count(*) from auth.users u where not exists (select 1 from public.profiles p where p.id = u.id)`)).toBe(0);
  });
});
