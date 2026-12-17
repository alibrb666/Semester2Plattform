/**
 * Deterministic identifiers shared by the client and the migration tests.
 *
 * Subject rows in Supabase use a deterministic UUID:
 *   first 24 hex chars of the owner's user id  +  8 hex chars FNV-1a(slug)
 * so the same subject slug always maps to the same row for one owner.
 * migration_admin._do_identity_migration() relies on exactly this layout when it
 * re-assigns subjects to a new owner (it keeps the last 8 hex chars).
 */
export function shortHash(input) {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function subjectRowId(subject, userId) {
  const base = String(userId || '').replace(/-/g, '').padEnd(32, '0').slice(0, 24);
  const hex = `${base}${shortHash(subject.id || subject.slug || subject.name || 'subject')}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}
