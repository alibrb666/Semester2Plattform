import { describe, it, expect } from 'vitest';
import {
  createDb, applyMigrations, applyFile, seedIncidentData, createAuthUser, asUser, asAnon, snapshot, count, ALL_TABLES
} from './helpers.js';

const DOWN = [
  'supabase/rollback/20261217100200_referential_integrity.down.sql',
  'supabase/rollback/20261217100100_identity_migration_infra.down.sql',
  'supabase/rollback/20261217100000_security_baseline.down.sql'
];

describe('rollback scripts', () => {
  it('full rollback returns to the containment state (deny all), never to the insecure state', async () => {
    const db = await createDb();
    await seedIncidentData(db);
    const data = await snapshot(db);
    await applyMigrations(db);
    await db.query('select migration_admin.validate_integrity(true)');
    for (const f of DOWN) await applyFile(db, f);

    expect(await snapshot(db)).toEqual(data);                 // data untouched
    expect(await count(db, `select count(*) from pg_namespace where nspname = 'migration_admin'`)).toBe(0);
    const A = await createAuthUser(db, { email: 'a@example.org' });
    for (const t of ALL_TABLES) {
      await expect(asAnon(db, tx => tx.query(`select 1 from public.${t}`))).rejects.toThrow(/permission denied/);
      await expect(asUser(db, A, tx => tx.query(`select 1 from public.${t}`))).rejects.toThrow(/permission denied/);
    }
    const rls = await count(db, `select count(*) from pg_class where relnamespace='public'::regnamespace and relname = any($1) and relrowsecurity`, [ALL_TABLES]);
    expect(rls).toBe(8);
  });

  it('migrations can be re-applied after a rollback', async () => {
    const db = await createDb();
    await applyMigrations(db);
    for (const f of DOWN) await applyFile(db, f);
    await applyMigrations(db);
    const A = await createAuthUser(db, { email: 'a@example.org' });
    const { rows } = await asUser(db, A, tx => tx.query('select id from public.profiles'));
    expect(rows).toEqual([{ id: A }]);
  });

  it('infra rollback refuses while applied identity runs exist', async () => {
    const db = await createDb();
    const ids = await seedIncidentData(db);
    await applyMigrations(db);
    const real = await createAuthUser(db, { email: 'r@example.org' });
    await db.query(`insert into migration_admin.identity_map (legacy_id, target_user_id, decided_by, decision_note) values ($1,$2,'admin','ok')`, [ids.ali, real]);
    await db.query('select migration_admin.apply_identity_migration($1,$2,false)', [ids.ali, real]);
    await expect(applyFile(db, DOWN[1])).rejects.toThrow(/applied identity runs exist/);
  });

  it('referential-integrity rollback removes validated constraints', async () => {
    const db = await createDb();
    await applyMigrations(db);
    const r = await db.query('select migration_admin.validate_integrity(false) as r');
    expect(r.rows[0].r.validated).toBe(true);
    await applyFile(db, DOWN[0]);
    expect(await count(db, `select count(*) from pg_constraint where conname like '%profiles_fkey' or conname = 'profiles_id_auth_users_fkey'`)).toBe(0);
  });
});
