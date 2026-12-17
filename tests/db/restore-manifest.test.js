// Runs the real restore manifest SQL (scripts/staging/restore-manifest.sql) against PGlite and
// checks that the acceptance gate detects the drifts a faulty restore would cause.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { createDb, applyMigrations, applyFile, seedIncidentData } from './helpers.js';
import { compareManifests } from '../../scripts/staging/compare-manifests.mjs';

const SQL = readFileSync('scripts/staging/restore-manifest.sql', 'utf8')
  .replace(/^\\set.*$/m, '').replace(/^begin transaction.*$/m, '').replace(/^set local .*$/gm, '').replace(/^rollback;$/m, '');

async function manifest(db) {
  const { rows } = await db.query(SQL);
  return rows.map(r => r.line).join('\n');
}

describe('restore manifest + acceptance gate (PGlite)', () => {
  let db, before;
  beforeAll(async () => {
    db = await createDb();
    await applyFile(db, 'supabase/migrations/20260519_materials_storage_bucket.sql');
    await seedIncidentData(db);
    await applyMigrations(db);
    before = await manifest(db);
  });

  const drift = async (sql, undo) => {
    await db.exec(sql);
    try { return compareManifests(before, await manifest(db)); } finally { await db.exec(undo); }
  };

  it('is deterministic and accepts an unchanged database', async () => {
    expect(await manifest(db)).toBe(before);
    expect(compareManifests(before, before).accepted).toBe(true);
    expect(before).toMatch(/^ids\|public\.profiles\.id\|11\|/m);
    expect(before).toMatch(/^table\|public\.sessions\|\*\|45\|/m);
  });

  it('contains no personal data', () => {
    expect(before).not.toMatch(/@/);
    expect(before).not.toMatch(/Ali|YNS/);
  });

  it('blocks privileges granted by target defaults (anon on restored tables)', async () => {
    const r = await drift('grant select on public.profiles to anon', 'revoke select on public.profiles from anon');
    expect(r.block.join()).toMatch(/grant: public\.profiles differs/);
  });

  it('blocks a missing storage policy and a missing auth trigger', async () => {
    let r = await drift('drop policy "materials_select_own" on storage.objects',
      `create policy "materials_select_own" on storage.objects for select to authenticated using (bucket_id = 'materials' and auth.uid()::text = (storage.foldername(name))[1])`);
    expect(r.block.join()).toMatch(/policy: storage\.objects\|materials_select_own missing/);
    r = await drift('drop trigger on_auth_user_created on auth.users',
      'create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user()');
    expect(r.block.join()).toMatch(/trigger: auth\.users\|on_auth_user_created missing/);
  });

  it('blocks changed content, lost rows and changed user ids', async () => {
    let r = await drift(`update public.todos set title = title || 'x' where ctid = (select min(ctid) from public.todos)`,
      `update public.todos set title = left(title, -1) where title like '%x'`);
    expect(r.block.join()).toMatch(/table: public\.todos content differs/);
    r = await drift(`create temp table keep as select * from public.mocks; delete from public.mocks`,
      `insert into public.mocks select * from keep; drop table keep`);
    expect(r.block.join()).toMatch(/table: public\.mocks rows 3 -> 0/);
    expect(r.block.join()).toMatch(/ids: public\.mocks\.user_id/);
  });

  it('blocks disabled RLS and a weakened SECURITY DEFINER function', async () => {
    let r = await drift('alter table public.sessions disable row level security', 'alter table public.sessions enable row level security');
    expect(r.block.join()).toMatch(/rls: public\.sessions differs/);
    r = await drift('grant execute on function public.handle_new_user() to anon', 'revoke execute on function public.handle_new_user() from anon');
    expect(r.block.join()).toMatch(/function: public\.handle_new_user\(\) differs/);
  });
});
