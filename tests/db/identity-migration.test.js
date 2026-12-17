import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  createDb, applyMigrations, seedIncidentData, createAuthUser, asUser, snapshot, count,
  ALI_SETTINGS, APP_TABLES, ALL_TABLES
} from './helpers.js';
import { subjectRowId } from '../../js/lib/ids.js';

const fn = async (db, sql, params = []) => (await db.query(sql, params)).rows[0].r;

async function mapIdentity(db, legacy, target, note = 'confirmed by owner via support ticket #1') {
  await db.query(
    `insert into migration_admin.identity_map (legacy_id, target_user_id, decided_by, decision_note) values ($1,$2,'admin',$3)`,
    [legacy, target, note]);
}
const apply = (db, legacy, target, dry = false, strategy = 'abort_if_target_has_data') =>
  fn(db, 'select migration_admin.apply_identity_migration($1,$2,$3,$4) as r', [legacy, target, dry, strategy]);

const totalRows = async db => {
  let n = 0;
  for (const t of ALL_TABLES) n += await count(db, `select count(*) from public.${t}`);
  return n;
};

describe('identity migration', () => {
  let db, ids, real;

  beforeEach(async () => {
    db = await createDb();
    ids = await seedIncidentData(db);
    await applyMigrations(db);
    real = await createAuthUser(db, { email: 'ali@example.org', name: 'Ali' });   // new real account, new trigger
  });

  it('fixture reproduces the audited inventory (11 profiles, 110 rows, 74/17/8)', async () => {
    expect(await totalRows(db)).toBe(110 + 1);   // + profile of the new real account
    const { rows } = await db.query(`select owner_kind, table_name, sum(row_count)::int as n
      from migration_admin.inventory() where table_name <> 'profiles' group by 1,2`);
    const byKind = k => rows.filter(r => r.owner_kind === k).reduce((a, r) => a + r.n, 0);
    expect(byKind('legacy_profile')).toBe(74);
    expect(byKind('anonymous_auth')).toBe(17);
    expect(byKind('orphan')).toBe(8);
    const ali = await db.query(`select sum(row_count)::int as n from migration_admin.inventory() where owner_id = $1 and table_name <> 'profiles'`, [ids.ali]);
    expect(ali.rows[0].n).toBe(63);
    expect(ids.ali.startsWith('ddb71b69')).toBe(true);
  });

  it('refuses to migrate without a recorded human decision', async () => {
    await expect(apply(db, ids.ali, real)).rejects.toThrow(/no identity_map entry/);
  });

  it('identity_map requires decided_by and decision_note', async () => {
    await expect(db.query(`insert into migration_admin.identity_map (legacy_id, target_user_id, decided_by, decision_note) values ($1,$2,'admin','  ')`, [ids.ali, real]))
      .rejects.toThrow(/check constraint/);
  });

  it('refuses anonymous targets and real accounts as source', async () => {
    await mapIdentity(db, ids.yns, ids.anon[0]);
    await expect(apply(db, ids.yns, ids.anon[0])).rejects.toThrow(/non-anonymous auth user/);
    const other = await createAuthUser(db, { email: 'o@example.org' });
    await mapIdentity(db, other, real);
    await expect(apply(db, other, real)).rejects.toThrow(/refusing to move data away from a real/);
  });

  it('dry run reports the full plan and changes nothing', async () => {
    await mapIdentity(db, ids.ali, real);
    const before = await snapshot(db);
    const r = await apply(db, ids.ali, real, true);
    expect(r.dry_run).toBe(true);
    expect(r.moved).toMatchObject({ sessions: 45, subjects: 11, todos: 4, mocks: 2, weekly_reviews: 1, error_log: 0, ai_chat_messages: 0 });
    expect(r.subject_id_remaps).toHaveLength(11);
    expect(await snapshot(db)).toEqual(before);
    expect(await fn(db, `select status as r from migration_admin.identity_map where legacy_id = $1`, [ids.ali])).toBe('pending');
    expect(await fn(db, `select status as r from migration_admin.runs order by id desc limit 1`)).toBe('dry_run_ok');
  });

  it('apply moves all 63 rows, preserves JSONB settings and recomputes subject ids', async () => {
    await mapIdentity(db, ids.ali, real);
    const sessionsBefore = (await db.query(`select id, note, tags, tasks, duration_seconds from public.sessions where user_id = $1 order by id`, [ids.ali])).rows;
    const r = await apply(db, ids.ali, real);
    expect(r.profile_action).toBe('took_legacy_settings');
    expect(r.subjects_with_non_deterministic_id).toBe(0);

    // the real user now sees everything through RLS
    const seen = await asUser(db, real, tx => tx.query('select id, note, tags, tasks, duration_seconds from public.sessions order by id'));
    expect(seen.rows).toEqual(sessionsBefore);

    // subject ids equal what the client computes for the new owner
    const subj = await asUser(db, real, tx => tx.query('select id, slug from public.subjects'));
    expect(subj.rows).toHaveLength(11);
    subj.rows.forEach(s => expect(s.id).toBe(subjectRowId({ id: s.slug }, real)));

    // settings verbatim (deep equality incl. numbers, unicode, nested arrays)
    const prof = await asUser(db, real, tx => tx.query('select name, settings from public.profiles'));
    expect(prof.rows).toEqual([{ name: 'Ali', settings: ALI_SETTINGS }]);

    // legacy profile archived, not lost
    expect(await count(db, 'select count(*) from public.profiles where id = $1', [ids.ali])).toBe(0);
    const archived = await fn(db, `select old_row as r from migration_admin.row_changes where table_name='profiles' and action='delete' and old_pk=$1`, [ids.ali]);
    expect(archived.settings).toEqual(ALI_SETTINGS);

    // no other owner touched, no row lost
    expect(await totalRows(db)).toBe(110 + 1 - 1);   // legacy profile moved to archive
    expect(await count(db, 'select count(*) from public.subjects where user_id = $1', [ids.yns])).toBe(7);
  });

  it('is idempotent: a second apply is a no-op', async () => {
    await mapIdentity(db, ids.ali, real);
    await apply(db, ids.ali, real);
    const s1 = await snapshot(db);
    const r2 = await apply(db, ids.ali, real);
    expect(r2.status).toBe('already_applied');
    expect(await snapshot(db)).toEqual(s1);
  });

  it('aborts on a profile conflict unless a strategy is chosen explicitly', async () => {
    await db.query(`update public.profiles set settings = '{"theme":"light"}' where id = $1`, [real]);
    await mapIdentity(db, ids.ali, real);
    const before = await snapshot(db);
    await expect(apply(db, ids.ali, real)).rejects.toThrow(/already has settings/);
    expect(await snapshot(db)).toEqual(before);
    const r = await apply(db, ids.ali, real, false, 'keep_target');
    expect(r.profile_action).toBe('kept_target');
    expect(await fn(db, 'select settings as r from public.profiles where id = $1', [real])).toEqual({ theme: 'light' });
  });

  it('aborts atomically on a subject conflict', async () => {
    await asUser(db, real, tx => tx.query(`insert into public.subjects (id, user_id, slug, name) values ($1,$2,'fach3','x')`,
      [subjectRowId({ id: 'fach3' }, real), real]));
    await mapIdentity(db, ids.ali, real);
    const before = await snapshot(db);
    await expect(apply(db, ids.ali, real)).rejects.toThrow(/conflict/);
    expect(await snapshot(db)).toEqual(before);
  });

  it('revert restores the exact previous state', async () => {
    await mapIdentity(db, ids.ali, real);
    const before = await snapshot(db);
    const r = await apply(db, ids.ali, real);
    const dry = await fn(db, 'select migration_admin.revert_run($1, true) as r', [r.run_id]);
    expect(dry.rows_restored).toBeGreaterThan(63);
    expect(await snapshot(db)).not.toEqual(before);
    await fn(db, 'select migration_admin.revert_run($1, false) as r', [r.run_id]);
    expect(await snapshot(db)).toEqual(before);
    expect(await fn(db, `select status as r from migration_admin.identity_map where legacy_id=$1`, [ids.ali])).toBe('reverted');
  });

  it('revert refuses when data changed after the migration (unless forced)', async () => {
    await mapIdentity(db, ids.ali, real);
    const r = await apply(db, ids.ali, real);
    await asUser(db, real, tx => tx.query(`update public.sessions set note = 'edited later' where id = (select id from public.sessions limit 1)`));
    await expect(fn(db, 'select migration_admin.revert_run($1, false) as r', [r.run_id])).rejects.toThrow(/changed after migration/);
  });

  it('anonymous-account data can be mapped to the real account as well', async () => {
    await mapIdentity(db, ids.anon[0], real);
    const r = await apply(db, ids.anon[0], real);
    expect(r.moved.subjects + r.moved.todos).toBe(5);
    expect(r.legacy_kind).toBe('anonymous_auth');
  });
});

describe('quarantine and integrity validation', () => {
  let db, ids, real;

  beforeEach(async () => {
    db = await createDb();
    ids = await seedIncidentData(db);
    await applyMigrations(db);
    real = await createAuthUser(db, { email: 'ali@example.org', name: 'Ali' });
  });

  it('quarantine is explicit per owner, dry run by default, and never touches real accounts', async () => {
    const before = await snapshot(db);
    const dry = await fn(db, `select migration_admin.quarantine_owner($1, 'unknown owner') as r`, [ids.orphans[0]]);
    expect(dry.quarantined.subjects).toBe(4);
    expect(await snapshot(db)).toEqual(before);
    await expect(fn(db, `select migration_admin.quarantine_owner($1, 'x', false) as r`, [real])).rejects.toThrow(/real auth account/);
    await expect(fn(db, `select migration_admin.quarantine_owner($1, '', false) as r`, [ids.orphans[0]])).rejects.toThrow(/reason/);
  });

  it('quarantined rows are preserved and can be re-assigned once the owner is identified', async () => {
    await fn(db, `select migration_admin.quarantine_owner($1, 'unknown owner', false) as r`, [ids.orphans[0]]);
    expect(await count(db, 'select count(*) from public.subjects where user_id = $1', [ids.orphans[0]])).toBe(0);
    expect(await count(db, 'select count(*) from migration_admin.quarantine where owner_id = $1', [ids.orphans[0]])).toBe(4);
    await expect(fn(db, `select migration_admin.restore_quarantine($1, false, $2) as r`, [ids.orphans[0], real]))
      .rejects.toThrow(/p_decided_by/);
    const r = await fn(db, `select migration_admin.restore_quarantine($1, false, $2, 'admin', 'owner confirmed') as r`, [ids.orphans[0], real]);
    expect(r.rows_restored).toBe(4);
    const subj = await asUser(db, real, tx => tx.query('select id, slug from public.subjects'));
    subj.rows.forEach(s => expect(s.id).toBe(subjectRowId({ id: s.slug }, real)));
  });

  it('full runbook: map, quarantine the rest, validate, then constraints hold', async () => {
    const pre = await totalRows(db);
    expect((await fn(db, 'select migration_admin.validate_integrity() as r')).violations_total).toBeGreaterThan(0);
    expect((await fn(db, 'select migration_admin.validate_integrity(false) as r')).validated).toBe(false);

    await mapIdentity(db, ids.ali, real);
    await apply(db, ids.ali, real);
    for (const o of [ids.yns, ...ids.otherLegacy, ...ids.anon, ...ids.orphans]) {
      await fn(db, `select migration_admin.quarantine_owner($1, 'not yet identified', false) as r`, [o]);
    }
    // nothing lost: public + quarantine + archived legacy profile == before
    const q = await count(db, 'select count(*) from migration_admin.quarantine');
    expect(await totalRows(db) + q + 1).toBe(pre);

    const v = await fn(db, 'select migration_admin.validate_integrity(false) as r');
    expect(v).toMatchObject({ validated: true, violations_total: 0 });

    const fks = await count(db, `select count(*) from pg_constraint where contype='f' and convalidated
      and conrelid = any(array['public.profiles','public.subjects','public.sessions','public.todos','public.error_log','public.mocks','public.weekly_reviews']::regclass[])`);
    expect(fks).toBe(7);
    await expect(db.query(`insert into public.sessions (id, user_id) values ($1, $2)`, [randomUUID(), randomUUID()]))
      .rejects.toThrow(/foreign key/);
    await expect(asUser(db, real, tx => tx.query(`insert into public.subjects (id, user_id, slug) values ($1,$2,'fach0')`, [randomUUID(), real])))
      .rejects.toThrow(/subjects_user_id_slug_key/);

    // deleting the auth account removes the user's data (documented behaviour)
    await db.query('delete from auth.users where id = $1', [real]);
    for (const t of APP_TABLES) expect(await count(db, `select count(*) from public.${t} where user_id = $1`, [real])).toBe(0);
  });
});
