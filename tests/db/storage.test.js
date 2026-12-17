import { describe, it, expect, beforeAll } from 'vitest';
import { createDb, applyMigrations, applyFile, asUser, createAuthUser } from './helpers.js';

describe('storage bucket "materials"', () => {
  let db, A, B;
  beforeAll(async () => {
    db = await createDb();
    await applyFile(db, 'supabase/migrations/20260519_materials_storage_bucket.sql');
    await applyMigrations(db);
    A = await createAuthUser(db, { email: 'a@example.org' });
    B = await createAuthUser(db, { email: 'b@example.org' });
    await asUser(db, B, tx => tx.query(`insert into storage.objects (bucket_id, name) values ('materials', $1)`, [`${B}/math/b.pdf`]));
  });

  it('is private, PDF only, max 15 MB', async () => {
    const { rows } = await db.query(`select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'materials'`);
    expect(rows[0]).toEqual({ public: false, file_size_limit: 15728640, allowed_mime_types: ['application/pdf'] });
  });

  it('a user can write only below the own uid folder', async () => {
    await asUser(db, A, tx => tx.query(`insert into storage.objects (bucket_id, name) values ('materials', $1)`, [`${A}/math/a.pdf`]));
    await expect(asUser(db, A, tx => tx.query(`insert into storage.objects (bucket_id, name) values ('materials', $1)`, [`${B}/math/x.pdf`])))
      .rejects.toThrow(/row-level security/);
  });

  it('a user cannot read or delete objects of another user', async () => {
    const { rows } = await asUser(db, A, tx => tx.query(`select name from storage.objects`));
    expect(rows.every(r => r.name.startsWith(A))).toBe(true);
    const del = await asUser(db, A, tx => tx.query(`delete from storage.objects where name like $1`, [`${B}/%`]));
    expect(del.affectedRows).toBe(0);
  });

  it('anonymous sessions cannot use the bucket', async () => {
    await expect(asUser(db, A, tx => tx.query(`insert into storage.objects (bucket_id, name) values ('materials', $1)`, [`${A}/x/y.pdf`]), { anonymous: true }))
      .rejects.toThrow(/row-level security/);
    const { rows } = await asUser(db, A, tx => tx.query(`select name from storage.objects`), { anonymous: true });
    expect(rows).toHaveLength(0);
  });
});
