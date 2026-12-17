#!/usr/bin/env node
// Compares two restore manifests (scripts/staging/restore-manifest.sql) and decides whether a
// restore can be ACCEPTED. Exit code 0 = accepted, 1 = blocked, 2 = usage error.
//
//   compare-manifests.mjs <source> <target> [--subset=versions] [--report-only]
//   compare-manifests.mjs --missing-defs <source> <target>   # SQL re-creating auth/storage
//                                                            # policies/triggers missing in target
//
// BLOCK rules (a restore is only accepted if none applies):
//   * different PostgreSQL major version; an extension of the source missing in the target
//   * target service schema (auth/storage migrations) older than the source
//   * an EXCLUDED table (not written by the restore) that is not empty in the source – unless it
//     is service bookkeeping whose content is verified via the version sets above – or whose
//     content could not be read ("unreadable")
//   * any difference in row counts/content digests, user ids, RLS flags, policies, triggers,
//     functions (definition, SECURITY DEFINER, search_path, EXECUTE), grants, owners, default
//     privileges; any item present on one side only (except newer service objects in auth/storage)
//   * a column set that differs between source and target (content cannot be verified reliably)
import { readFileSync } from 'node:fs';

export const BOOKKEEPING = { 'auth.schema_migrations': 'auth.schema_migrations', 'storage.migrations': 'storage.migrations' };
const MANAGED = /^(auth|storage)\./;

export function parseManifest(text) {
  const items = new Map();
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const f = line.split('|');
    const type = f[0];
    let key, value;
    switch (type) {
      case 'meta': case 'ext': case 'verset': case 'excluded': case 'count': case 'rls': case 'owner':
      case 'grant': case 'schemaacl': case 'function':
        key = f[1]; value = f.slice(2).join('|'); break;
      case 'table':
        key = f[1]; value = { cols: f[2], count: f[3], md5: f[4] }; break;
      case 'ids':
        key = f[1]; value = f.slice(2).join('|'); break;
      case 'defacl':
        key = f.slice(1, 4).join('|'); value = f.slice(4).join('|'); break;
      case 'policy': case 'trigger': case 'defpolicy': case 'deftrigger':
        key = `${f[1]}|${f[2]}`; value = f.slice(3).join('|'); break;
      default:
        throw new Error(`unknown manifest line type "${type}"`);
    }
    if (!items.has(type)) items.set(type, new Map());
    items.get(type).set(key, value);
  }
  return items;
}

const get = (m, type) => m.get(type) || new Map();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function compareManifests(srcText, tgtText, { subset = 'all' } = {}) {
  const src = parseManifest(srcText);
  const tgt = parseManifest(tgtText);
  const block = [], warn = [], info = [], ok = {};
  const pass = type => { ok[type] = (ok[type] || 0) + 1; };

  // --- versions -----------------------------------------------------------------------
  const sMajor = get(src, 'meta').get('server_major'), tMajor = get(tgt, 'meta').get('server_major');
  if (!sMajor || sMajor !== tMajor) block.push(`meta: PostgreSQL major ${sMajor} (source) vs ${tMajor} (target)`); else pass('meta');
  const sv = get(src, 'meta').get('server_version_num'), tv = get(tgt, 'meta').get('server_version_num');
  if (sv !== tv) info.push(`meta: server_version_num ${sv} -> ${tv}`);

  for (const [name, ver] of get(src, 'ext')) {
    const t = get(tgt, 'ext').get(name);
    if (t === undefined) (subset === 'versions' ? warn : block).push(`ext: extension "${name}" (${ver}) missing in target${subset === 'versions' ? ' (must be created by schema.sql)' : ''}`);
    else if (t !== ver) warn.push(`ext: "${name}" ${ver} -> ${t}`);
    else pass('ext');
  }

  const versetOk = {};
  for (const [name, list] of get(src, 'verset')) {
    const tList = get(tgt, 'verset').get(name);
    if (tList === undefined) { block.push(`verset: ${name} missing in target`); continue; }
    const s = new Set(list ? list.split(',') : []), t = new Set(tList ? tList.split(',') : []);
    const missing = [...s].filter(v => !t.has(v));
    const extra = [...t].filter(v => !s.has(v));
    if (missing.length) block.push(`verset: ${name}: target schema is OLDER than the source (missing ${missing.length}: ${missing.slice(0, 5).join(', ')})`);
    else { versetOk[name] = true; pass('verset'); }
    if (extra.length) info.push(`verset: ${name}: target has ${extra.length} newer migration(s)`);
  }
  if (subset === 'versions') return { block, warn, info, ok, accepted: block.length === 0 };

  // --- excluded tables (not part of the data dump) -----------------------------------------
  for (const [table, count] of get(src, 'excluded')) {
    if (count === 'unreadable') block.push(`excluded: ${table}: content cannot be read – restore cannot be verified`);
    else if (!/^\d+$/.test(count)) block.push(`excluded: ${table}: invalid count "${count}"`);
    else if (count === '0') pass('excluded');
    else if (BOOKKEEPING[table] && versetOk[BOOKKEEPING[table]]) { info.push(`excluded: ${table} (${count} rows) – bookkeeping, verified via version set`); pass('excluded'); }
    else block.push(`excluded: ${table} has ${count} rows in the source but is NOT restored`);
  }

  // --- exact comparisons -----------------------------------------------------------------------
  const exactTypes = ['table', 'count', 'ids', 'rls', 'owner', 'grant', 'schemaacl', 'defacl', 'function', 'policy', 'trigger'];
  for (const type of exactTypes) {
    const s = get(src, type), t = get(tgt, type);
    for (const [key, sVal] of s) {
      if (!t.has(key)) { block.push(`${type}: ${key} missing in target`); continue; }
      const tVal = t.get(key);
      if (type === 'table' && sVal.cols !== tVal.cols) { block.push(`table: ${key}: column set differs (${sVal.cols} vs ${tVal.cols}) – content cannot be verified reliably`); continue; }
      if (!same(sVal, tVal)) {
        const SHOW = ['grant', 'schemaacl', 'defacl', 'rls', 'owner', 'count'];
        const what = type === 'table' ? (sVal.count !== tVal.count ? `rows ${sVal.count} -> ${tVal.count}` : 'content differs (same row count)')
          : SHOW.includes(type) ? `differs: "${sVal}" -> "${tVal}"` : 'differs';
        block.push(`${type}: ${key} ${what}`);
      } else pass(type);
    }
    for (const [key, tVal] of t) {
      if (s.has(key)) continue;
      const name = key.split('|')[0];
      const managedExtra = MANAGED.test(name) && (type === 'policy' || type === 'trigger' || ((type === 'count' || type === 'table') && (tVal === '0' || tVal?.count === '0')));
      if (managedExtra) info.push(`${type}: ${key} only in target (newer service object)`);
      else block.push(`${type}: ${key} only in target`);
    }
  }
  return { block, warn, info, ok, accepted: block.length === 0 };
}

// SQL re-creating policies/triggers on auth/storage tables that exist in the source but not in
// the target (schema dumps do not contain them – Supabase docs: "restore them separately").
export function missingDefsSql(srcText, tgtText) {
  const src = parseManifest(srcText), tgt = parseManifest(tgtText);
  const out = [];
  for (const [type, defType] of [['policy', 'defpolicy'], ['trigger', 'deftrigger']]) {
    for (const [key, b64] of get(src, defType)) {
      if (get(tgt, type).has(key)) continue;
      out.push(`-- ${type} ${key}\n${Buffer.from(b64, 'base64').toString('utf8')}`);
    }
  }
  return out.join('\n');
}

export function formatReport(r) {
  const lines = [];
  lines.push(`  verified: ${Object.entries(r.ok).map(([k, v]) => `${k} ${v}`).join(', ') || 'nothing'}`);
  for (const m of r.info) lines.push(`  info  ${m}`);
  for (const m of r.warn) lines.push(`  WARN  ${m}`);
  for (const m of r.block) lines.push(`  BLOCK ${m}`);
  lines.push(r.accepted ? 'RESTORE ACCEPTED' : `RESTORE BLOCKED (${r.block.length} finding(s))`);
  return lines.join('\n');
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--missing-defs') {
      process.stdout.write(missingDefsSql(readFileSync(args[1], 'utf8'), readFileSync(args[2], 'utf8')) + '\n');
      process.exit(0);
    }
    const files = args.filter(a => !a.startsWith('--'));
    if (files.length !== 2) { console.error('usage: compare-manifests.mjs <source> <target> [--subset=versions] [--report-only]'); process.exit(2); }
    const subset = (args.find(a => a.startsWith('--subset=')) || '').split('=')[1] || 'all';
    const r = compareManifests(readFileSync(files[0], 'utf8'), readFileSync(files[1], 'utf8'), { subset });
    console.log(formatReport(r));
    process.exit(args.includes('--report-only') || r.accepted ? 0 : 1);
  } catch (e) {
    console.error(`compare-manifests: ${e.message}`);
    process.exit(2);
  }
}
