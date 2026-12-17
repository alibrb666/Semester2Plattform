import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { subjectRowId } from '../../js/lib/ids.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = rel => readFileSync(join(ROOT, rel), 'utf8');

export const APP_TABLES = ['subjects', 'sessions', 'todos', 'error_log', 'mocks', 'weekly_reviews', 'ai_chat_messages'];
export const ALL_TABLES = ['profiles', ...APP_TABLES];

/** Migrations introduced by this branch, in filename order. */
export function migrationFiles() {
  return readdirSync(join(ROOT, 'supabase/migrations'))
    .filter(f => /^20261217\d+_.*\.sql$/.test(f))
    .sort()
    .map(f => `supabase/migrations/${f}`);
}

/** Fresh database in the reconstructed pre-incident state. */
export async function createDb() {
  const db = new PGlite();
  await db.exec(read('supabase/tests/fixtures/supabase_stub.sql'));
  await db.exec(read('supabase/tests/fixtures/baseline_schema.sql'));
  return db;
}

/** Applies every migration of this branch, each in its own transaction (like psql --single-transaction). */
export async function applyMigrations(db) {
  for (const f of migrationFiles()) {
    await db.exec(`begin;\n${read(f)}\ncommit;`);
  }
}

export async function applyFile(db, rel) {
  await db.exec(`begin;\n${read(rel)}\ncommit;`);
}

/** Runs fn inside a transaction as the PostgREST role `authenticated` with the given JWT claims. */
export async function asUser(db, userId, fn, { anonymous = false } = {}) {
  return db.transaction(async tx => {
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: 'authenticated', is_anonymous: anonymous })
    ]);
    await tx.exec('set local role authenticated');
    return fn(tx);
  });
}

export async function asAnon(db, fn) {
  return db.transaction(async tx => {
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role: 'anon' })]);
    await tx.exec('set local role anon');
    return fn(tx);
  });
}

/** Legacy username -> UUID derivation from the old js/auth.js (for building realistic fixtures). */
export function legacyUsernameId(name) {
  const b = createHash('sha256').update(`lernplattform:${name}`).digest();
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export async function createAuthUser(db, { id = randomUUID(), email = null, name = null, anonymous = false } = {}) {
  await db.query(
    `insert into auth.users (id, email, raw_user_meta_data, is_anonymous) values ($1, $2, $3, $4)`,
    [id, email, JSON.stringify(name ? { name } : {}), anonymous]
  );
  return id;
}

/** md5 over every row of every public table – used to prove "nothing changed". */
export async function snapshot(db, tables = ALL_TABLES) {
  const out = {};
  for (const t of tables) {
    const { rows } = await db.query(
      `select md5(coalesce(string_agg(to_jsonb(x)::text, '|' order by x.id::text), '')) as h, count(*)::int as n from public.${t} x`
    );
    out[t] = rows[0];
  }
  return out;
}

export async function count(db, sql, params = []) {
  const { rows } = await db.query(sql, params);
  return Number(Object.values(rows[0])[0]);
}

export const ALI_SETTINGS = {
  name: 'Ali',
  theme: 'dark',
  language: 'de',
  dailyGoalMinutes: 240,
  weeklyGoals: { klr: 360, math: 390 },
  phases: [{ name: 'Phase 1 – Grundlagen', start: '2026-03-01', end: '2026-04-15' }],
  precise: 1.50,
  emoji: 'Lernen 📚 – Prüfung ✓',
  __appData: {
    schedulePrefs: { source: 'ics-url', icsUrl: 'https://calendar.example/private/abc.ics', syncIntervalMinutes: 60 },
    scheduleBlocks: [{ id: 'b1', label: 'Mathe <b>', day: 1, startTime: '08:00', endTime: '10:00' }],
    achievements: { longestStreak: 12, totalHours: 88.5 },
    archivedSubjects: [{ id: 'kbs', name: 'Alt', archivedAt: '2026-05-01T10:00:00.000Z' }],
    mockPdfById: {},
    subjectPdfById: { math: [{ name: 'Skript.pdf', storagePath: 'x/y.pdf' }] },
    nested: { deep: { arr: [1, 'zwei', null, true, { k: 'v' }] } }
  }
};

/**
 * Seeds the data set described in the incident report:
 *   11 profiles (7 legacy without auth account, 4 anonymous auth accounts)
 *   45 sessions, 42 subjects, 8 todos, 3 mocks, 1 weekly review  -> 110 rows incl. profiles
 *   99 dependent rows = 74 legacy + 17 anonymous + 8 orphaned subjects (2 unknown owners x 4)
 * The legacy owner of all 45 sessions (63 dependants) is the username-derived id of "Ali".
 */
export async function seedIncidentData(db) {
  const ali = legacyUsernameId('Ali');
  const yns = legacyUsernameId('YNS');
  const otherLegacy = ['Test1', 'Test2', 'Lukas', 'Demo', 'Max'].map(legacyUsernameId);
  const anon = [];
  for (let i = 0; i < 4; i++) anon.push(await createAuthUser(db, { anonymous: true }));   // old trigger creates profiles
  const orphans = [randomUUID(), randomUUID()];

  await db.query(`insert into public.profiles (id, name, settings, updated_at) values ($1, 'Ali', $2, '2026-06-01T10:00:00Z')`,
    [ali, JSON.stringify(ALI_SETTINGS)]);
  await db.query(`insert into public.profiles (id, name, settings) values ($1, 'YNS', '{"name":"YNS","language":"fr"}')`, [yns]);
  for (const [i, id] of otherLegacy.entries()) {
    await db.query(`insert into public.profiles (id, name, settings) values ($1, $2, '{}')`, [id, `Legacy${i}`]);
  }

  const subject = async (owner, slug) => {
    await db.query(
      `insert into public.subjects (id, user_id, slug, name, color, color_hex, weekly_goal_minutes) values ($1,$2,$3,$4,'#8B5CF6','#8B5CF6',360)`,
      [subjectRowId({ id: slug }, owner), owner, slug, `Fach ${slug}`]
    );
  };
  const slugs = n => Array.from({ length: n }, (_, i) => `fach${i}`);

  // Ali legacy: 45 sessions + 11 subjects + 4 todos + 2 mocks + 1 review = 63
  for (const s of slugs(11)) await subject(ali, s);
  for (let i = 0; i < 45; i++) {
    await db.query(
      `insert into public.sessions (id, user_id, subject_id, started_at, ended_at, duration_seconds, note, tags, rating, tasks)
       values ($1, $2, $3, now() - ($4 || ' days')::interval, now(), 3600, $5, $6, 4, $7)`,
      [randomUUID(), ali, `fach${i % 11}`, String(i), `Notiz ${i} <script>`, ['Übung', 'Theorie'],
       JSON.stringify([{ id: randomUUID(), title: 'Aufgabe', durationSeconds: 3600 }])]
    );
  }
  for (let i = 0; i < 4; i++) await db.query(`insert into public.todos (id, user_id, title, subject_id) values ($1,$2,$3,'fach0')`, [randomUUID(), ali, `Todo ${i}`]);
  for (let i = 0; i < 2; i++) await db.query(`insert into public.mocks (id, user_id, subject_id, score, max_score) values ($1,$2,'fach1',$3,100)`, [randomUUID(), ali, 70 + i]);
  await db.query(`insert into public.weekly_reviews (id, user_id, date, good, gap) values ($1,$2,now(),'gut','lücke')`, [randomUUID(), ali]);

  // YNS legacy: 7 subjects + 3 todos + 1 mock = 11  (legacy total 74)
  for (const s of slugs(7)) await subject(yns, s);
  for (let i = 0; i < 3; i++) await db.query(`insert into public.todos (id, user_id, title) values ($1,$2,$3)`, [randomUUID(), yns, `YNS ${i}`]);
  await db.query(`insert into public.mocks (id, user_id, score, max_score) values ($1,$2,50,100)`, [randomUUID(), yns]);

  // anonymous auth accounts: 16 subjects + 1 todo = 17
  for (const [i, a] of anon.entries()) for (const s of slugs(4)) await subject(a, `${s}a${i}`);
  await db.query(`insert into public.todos (id, user_id, title) values ($1,$2,'anon todo')`, [randomUUID(), anon[0]]);

  // orphaned subjects: 2 unknown owners x 4
  for (const o of orphans) for (const s of slugs(4)) await subject(o, s);

  return { ali, yns, otherLegacy, anon, orphans };
}
