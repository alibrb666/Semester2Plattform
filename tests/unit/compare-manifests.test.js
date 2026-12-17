import { describe, it, expect } from 'vitest';
import { compareManifests, missingDefsSql, parseManifest } from '../../scripts/staging/compare-manifests.mjs';

const b64 = s => Buffer.from(s).toString('base64');
const BASE = [
  'meta|server_major|17', 'meta|server_version_num|170006',
  'ext|pgcrypto|1.3',
  'verset|auth.schema_migrations|20240101,20240201',
  'verset|storage.migrations|create-migrations-table,initialmigration',
  'excluded|auth.schema_migrations|2', 'excluded|storage.migrations|2', 'excluded|storage.buckets_vectors|0',
  'table|public.profiles|*|11|aaa', 'table|auth.users|id,email|4|bbb',
  'count|auth.sessions|3',
  'ids|public.sessions.user_id|1|ccc',
  'rls|public.profiles|true|false',
  'owner|public.profiles|postgres',
  'grant|public.profiles|authenticated=r/postgres,postgres=arwdDxtm/postgres',
  'schemaacl|public|postgres=UC/postgres',
  'defacl|postgres|public|r|postgres=arwdDxtm/postgres',
  'function|public.handle_new_user()|ddd|true|search_path=pg_catalog, pg_temp|postgres=X/postgres|postgres',
  'policy|public.profiles|profiles_select_own|eee',
  'policy|storage.objects|materials_select_own|fff',
  `defpolicy|storage.objects|materials_select_own|${b64('create policy materials_select_own on storage.objects as PERMISSIVE for SELECT to authenticated using (true);')}`,
  'trigger|auth.users|on_auth_user_created|ggg|O',
  `deftrigger|auth.users|on_auth_user_created|${b64('CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION handle_new_user();')}`
];
const M = lines => lines.join('\n');
const replace = (lines, prefix, line) => lines.map(l => (l.startsWith(prefix) ? line : l));
const drop = (lines, prefix) => lines.filter(l => !l.startsWith(prefix));

describe('compareManifests', () => {
  it('accepts identical manifests', () => {
    const r = compareManifests(M(BASE), M(BASE));
    expect(r.block).toEqual([]);
    expect(r.accepted).toBe(true);
  });

  it('blocks a different major version or a missing extension; warns on extension versions', () => {
    expect(compareManifests(M(BASE), M(replace(BASE, 'meta|server_major', 'meta|server_major|16'))).accepted).toBe(false);
    expect(compareManifests(M(BASE), M(drop(BASE, 'ext|pgcrypto'))).accepted).toBe(false);
    const r = compareManifests(M(BASE), M(replace(BASE, 'ext|pgcrypto', 'ext|pgcrypto|1.4')));
    expect(r.accepted).toBe(true);
    expect(r.warn.join()).toMatch(/pgcrypto/);
  });

  it('blocks a target whose service schema is older; newer is fine', () => {
    const older = replace(BASE, 'verset|auth.schema_migrations', 'verset|auth.schema_migrations|20240101');
    const r = compareManifests(M(BASE), M(older));
    expect(r.accepted).toBe(false);
    expect(r.block.join()).toMatch(/OLDER/);
    expect(r.block.join()).toMatch(/excluded: auth.schema_migrations has 2 rows/);   // bookkeeping no longer verified
    const newer = replace(BASE, 'verset|auth.schema_migrations', 'verset|auth.schema_migrations|20240101,20240201,20250101');
    expect(compareManifests(M(BASE), M(newer)).accepted).toBe(true);
  });

  it('blocks non-empty or unreadable excluded tables', () => {
    expect(compareManifests(M(replace(BASE, 'excluded|storage.buckets_vectors', 'excluded|storage.buckets_vectors|1')), M(BASE)).block.join())
      .toMatch(/buckets_vectors has 1 rows/);
    expect(compareManifests(M(replace(BASE, 'excluded|storage.buckets_vectors', 'excluded|storage.buckets_vectors|unreadable')), M(BASE)).block.join())
      .toMatch(/cannot be read/);
    expect(compareManifests(M([...BASE, 'excluded|vault.secrets|3']), M(BASE)).accepted).toBe(false);
  });

  it('blocks differing rows, content, ids and column sets', () => {
    expect(compareManifests(M(BASE), M(replace(BASE, 'table|public.profiles', 'table|public.profiles|*|10|aaa'))).block.join()).toMatch(/rows 11 -> 10/);
    expect(compareManifests(M(BASE), M(replace(BASE, 'table|public.profiles', 'table|public.profiles|*|11|zzz'))).block.join()).toMatch(/content differs/);
    expect(compareManifests(M(BASE), M(replace(BASE, 'table|auth.users', 'table|auth.users|id,email,phone|4|bbb'))).block.join()).toMatch(/column set differs/);
    expect(compareManifests(M(BASE), M(replace(BASE, 'ids|public.sessions', 'ids|public.sessions.user_id|1|xxx'))).accepted).toBe(false);
    expect(compareManifests(M(BASE), M(replace(BASE, 'count|auth.sessions', 'count|auth.sessions|0'))).accepted).toBe(false);
  });

  it('blocks privilege, RLS, function and policy/trigger drift', () => {
    const anon = replace(BASE, 'grant|public.profiles', 'grant|public.profiles|anon=arwdDxtm/postgres,authenticated=r/postgres,postgres=arwdDxtm/postgres');
    expect(compareManifests(M(BASE), M(anon)).block.join()).toMatch(/grant: public.profiles differs/);
    expect(compareManifests(M(BASE), M(replace(BASE, 'rls|public.profiles', 'rls|public.profiles|false|false'))).accepted).toBe(false);
    expect(compareManifests(M(BASE), M(replace(BASE, 'function|public.handle_new_user()', 'function|public.handle_new_user()|ddd|false||default|postgres'))).accepted).toBe(false);
    expect(compareManifests(M(BASE), M(drop(BASE, 'policy|storage.objects'))).block.join()).toMatch(/materials_select_own missing/);
    expect(compareManifests(M(BASE), M(drop(BASE, 'trigger|auth.users'))).block.join()).toMatch(/on_auth_user_created missing/);
    expect(compareManifests(M(BASE), M(replace(BASE, 'defacl|postgres|public|r', 'defacl|postgres|public|r|anon=arwdDxtm/postgres,postgres=arwdDxtm/postgres'))).accepted).toBe(false);
  });

  it('newer service objects in auth/storage are info, extra objects in own schemas block', () => {
    const r = compareManifests(M(BASE), M([...BASE, 'policy|storage.objects|supabase_new|hhh', 'count|storage.new_table|0']));
    expect(r.accepted).toBe(true);
    expect(r.info.join()).toMatch(/supabase_new/);
    expect(compareManifests(M(BASE), M([...BASE, 'policy|public.profiles|open_to_all|iii'])).accepted).toBe(false);
  });

  it('--subset=versions only checks versions', () => {
    expect(compareManifests(M(BASE), M(drop(BASE, 'table|')), { subset: 'versions' }).accepted).toBe(true);
    expect(compareManifests(M(BASE), M(drop(BASE, 'ext|')), { subset: 'versions' }).warn.join()).toMatch(/schema\.sql/);
  });

  it('emits SQL for auth/storage policies and triggers missing in the target', () => {
    const sql = missingDefsSql(M(BASE), M(drop(drop(BASE, 'policy|storage.objects'), 'trigger|auth.users')));
    expect(sql).toMatch(/create policy materials_select_own on storage.objects/);
    expect(sql).toMatch(/CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users/);
    expect(missingDefsSql(M(BASE), M(BASE))).toBe('');
  });

  it('rejects unknown line types', () => {
    expect(() => parseManifest('bogus|x|y')).toThrow(/unknown manifest line type/);
  });
});
