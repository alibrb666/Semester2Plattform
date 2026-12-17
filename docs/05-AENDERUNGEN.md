# Änderungsübersicht – Branch `security/hardening-auth-migration`

Basis: `main@454b26a` · Stand: 2026-12-17 · 95 files changed, 6740 insertions(+), 1662 deletions(-)

## Commits

| Commit | Beschreibung |
|---|---|
| `ce884fb` | chore(deps): update vite to 8.4.4 and supabase-js to 2.120.x, add test tooling |
| `bbb8c01` | feat(db): versioned security baseline, identity-migration tooling and integrity validation |
| `514af99` | chore(deps): pin PGlite 0.3.x (PostgreSQL 17, matches Supabase) |
| `f897af1` | feat(auth): replace username/PIN login with Supabase e-mail/password auth |
| `ec31339` | feat(ics): SSRF-hardened ICS API, remove public CORS proxy fallbacks |
| `103b6d9` | refactor(assistant): single browser-side rule engine, remove server copies |
| `7c685ea` | fix(xss): modal titles and toast texts are plain text |
| `c097ae6` | build(deploy): Docker/nginx runtime independent of Vercel, CSP and security headers |
| `fb6ac9c` | feat(db): storage bucket limits (PDF, 15 MB) and no anonymous access; storage RLS tests |
| `8671d0c` | docs: ADRs, migration runbook, rollback and deployment guides |
| `f554ba5` | fix(xss): validate subject colour and slug coming from database rows |
| `c191b9a` | fix(xss): escape every dynamic value in views and components |
| `8d081db` | fix(import): validate backup files before restoring them |
| `91f9fc3` | build: remove ineffective dynamic imports (build is warning-free) |
| `594381d` | chore(i18n): remove translations of the removed PIN/profile login |
| `55ba833` | docs: security review report, test report, remaining risks |
| *(dieser Commit)* | docs: Änderungsübersicht |

## Geänderte Dateien

Status: A = neu, M = geändert, D = gelöscht, R = umbenannt.

| Status | Datei |
|---|---|
| A | `.dockerignore` |
| A | `.env.example` |
| A | `.github/workflows/ci.yml` |
| M | `.gitignore` |
| A | `deploy/Dockerfile.api` |
| A | `deploy/Dockerfile.web` |
| A | `deploy/nginx/default.conf.template` |
| A | `docker-compose.yml` |
| A | `docs/adr/0001-supabase-auth-als-einzige-identitaet.md` |
| A | `docs/adr/0002-identity-migration-per-admin-zuordnung.md` |
| A | `docs/adr/0003-referenzielle-integritaet.md` |
| A | `docs/adr/0004-row-level-security.md` |
| A | `docs/adr/0005-ics-api.md` |
| A | `docs/adr/0006-lernassistent-im-browser.md` |
| A | `docs/adr/0007-deployment-docker-nginx.md` |
| A | `docs/adr/0008-session-speicherung.md` |
| A | `docs/deployment/DEPLOYMENT.md` |
| A | `docs/runbook/MIGRATION-RUNBOOK.md` |
| A | `docs/runbook/ROLLBACK.md` |
| A | `docs/security/01-AUDIT-UND-PLAN.md` |
| A | `docs/security/02-SECURITY-REVIEW.md` |
| A | `docs/security/03-TEST-REPORT.md` |
| A | `docs/security/04-RESTRISIKEN.md` |
| M | `index.html` |
| M | `js/app.js` |
| R | `api/ai/ask.js` → `js/assistant/rules.js` |
| M | `js/auth.js` |
| A | `js/authScreen.js` |
| M | `js/components/commandPalette.js` |
| M | `js/components/focusMode.js` |
| M | `js/components/modal.js` |
| M | `js/components/quickCapture.js` |
| M | `js/components/sessionTracker.js` |
| M | `js/components/toast.js` |
| M | `js/components/topbar.js` |
| M | `js/fileStorage.js` |
| M | `js/i18n.js` |
| A | `js/legacyData.js` |
| A | `js/lib/ids.js` |
| A | `js/lib/importValidation.js` |
| M | `js/router.js` |
| M | `js/scheduleSync.js` |
| M | `js/supabase.js` |
| M | `js/sync.js` |
| M | `js/util.js` |
| M | `js/views/dashboard.js` |
| M | `js/views/errors.js` |
| M | `js/views/materials.js` |
| M | `js/views/mocks.js` |
| M | `js/views/schedule.js` |
| M | `js/views/sessions.js` |
| M | `js/views/settings.js` |
| M | `js/views/statistics.js` |
| M | `js/views/todos.js` |
| M | `package-lock.json` |
| M | `package.json` |
| A | `public/theme-boot.js` |
| A | `scripts/db/inspect-schema.sql` |
| A | `scripts/docker-smoke-test.sh` |
| A | `server/app.js` |
| A | `server/ics/fetcher.js` |
| A | `server/ics/ipPolicy.js` |
| A | `server/ics/urlPolicy.js` |
| A | `server/index.js` |
| A | `server/security.js` |
| A | `supabase/migrations/20261217100000_security_baseline.sql` |
| A | `supabase/migrations/20261217100100_identity_migration_infra.sql` |
| A | `supabase/migrations/20261217100200_referential_integrity.sql` |
| A | `supabase/migrations/20261217100300_storage_materials_hardening.sql` |
| R | `supabase/migrations/20260519_cleanup_test_accounts.sql` → `supabase/migrations/_archive/20260519_cleanup_test_accounts.sql` |
| R | `supabase/migrations/20260519_keep_single_ali_with_grundlagen_it.sql` → `supabase/migrations/_archive/20260519_keep_single_ali_with_grundlagen_it.sql` |
| A | `supabase/migrations/_archive/README.md` |
| A | `supabase/rollback/20261217100000_security_baseline.down.sql` |
| A | `supabase/rollback/20261217100100_identity_migration_infra.down.sql` |
| A | `supabase/rollback/20261217100200_referential_integrity.down.sql` |
| A | `supabase/rollback/20261217100300_storage_materials_hardening.down.sql` |
| A | `supabase/tests/fixtures/baseline_schema.sql` |
| A | `supabase/tests/fixtures/supabase_stub.sql` |
| A | `tests/api/server.test.js` |
| A | `tests/api/ssrf.test.js` |
| A | `tests/db/helpers.js` |
| A | `tests/db/identity-migration.test.js` |
| A | `tests/db/rls.test.js` |
| A | `tests/db/rollback.test.js` |
| A | `tests/db/storage.test.js` |
| A | `tests/setup.js` |
| A | `tests/unit/assistant.test.js` |
| A | `tests/unit/auth.test.js` |
| A | `tests/unit/import-validation.test.js` |
| A | `tests/unit/legacy-data.test.js` |
| A | `tests/unit/schedule-sync.test.js` |
| A | `tests/unit/sync-offline.test.js` |
| A | `tests/unit/xss-render.test.js` |
| M | `vite.config.js` |
| A | `vitest.config.js` |

## Abweichungen vom Auftrag

### Branch `security/dependency-updates` / Commit `a602a02` nicht vorhanden
Laut Auftrag sollten die Dependency-Updates aus dem Branch `security/dependency-updates` (Commit `a602a02`) übernommen werden. Geprüft am 2026-12-17:
- lokal: kein Branch dieses Namens; `git cat-file -t a602a02` → „Not a valid object name“
- GitHub (`git ls-remote --heads origin`): einziger Branch ist `main` (`454b26a`)

Die Updates wurden deshalb in Commit `ce884fb` nachgebaut, mit dem im Auftrag genannten Zielstand und ohne Major-Upgrades bei Laufzeitabhängigkeiten:
- `vite` 8.0.13 → 8.4.4
- `@supabase/supabase-js` → ^2.120.1
- Testwerkzeuge neu: `vitest` 5, `@electric-sql/pglite` 0.3 (PG 17), `jsdom`

Ergebnis: `npm audit` 0 Schwachstellen, Build ohne Warnungen. Sollte der ursprüngliche Commit `a602a02` noch auf einem anderen Rechner existieren, bitte mit `ce884fb` vergleichen (`package.json`, `package-lock.json`), bevor er gepusht wird. Sonst entstehen konkurrierende Lockfiles.

### Vercel-Preview-Deployments für diesen Branch abgeschaltet
Das Repository ist mit dem Vercel-Projekt `semester2-plattform` verknüpft. Dessen Git-Integration würde beim Push automatisch ein Preview-Deployment des neuen Frontends gegen die **Produktions-Supabase** bauen; Registrierungen dort würden Konten im Produktionsprojekt anlegen. `vercel.json` deaktiviert deshalb Git-Deployments für `security/*`. Für `main` ändert sich nichts. Der Status des Vercel-Projekts selbst konnte nicht geprüft werden, weil die Vercel-CLI nicht angemeldet ist.

### Hinweis für einen späteren Merge (nicht freigegeben)
`.github/workflows/deploy.yml` (GitHub Pages) läuft bei jedem Push auf `main` und nutzt Node 20. Ein Merge würde das neue Frontend auf GitHub Pages veröffentlichen. Dort gibt es keine `/api/ics`, die Kalendersynchronisation fällt also aus. Außerdem verlangt `package.json` Node ≥ 22.9. Vor einem Merge: Workflow abschalten oder auf Node 22 umstellen (Runbook Phase 9).

## Deliverables

| Deliverable | Ort |
|---|---|
| Audit und Implementierungsplan | `docs/security/01-AUDIT-UND-PLAN.md` |
| Security Review Report | `docs/security/02-SECURITY-REVIEW.md` |
| Test Report | `docs/security/03-TEST-REPORT.md` |
| Verbleibende Risiken | `docs/security/04-RESTRISIKEN.md` |
| Architecture Decision Records | `docs/adr/0001` … `0008` |
| Versionierte SQL-Migrationen | `supabase/migrations/20261217*.sql`, Rollbacks in `supabase/rollback/` |
| Migration Runbook | `docs/runbook/MIGRATION-RUNBOOK.md` |
| Rollback Guide | `docs/runbook/ROLLBACK.md` |
| Deployment Guide | `docs/deployment/DEPLOYMENT.md` |

## Offene, freigabepflichtige Schritte 🔒
1. Branch pushen und Pull Request öffnen (CI inkl. Docker-Smoke-Test).
2. Supabase-Projekteinstellungen (Runbook Phase 1).
3. Migrationen in Produktion (Runbook Phase 2), zuvor Generalprobe auf dem Dell.
4. Deployment auf dem Dell und Cloudflare Tunnel.
5. Zuordnung der Legacy-Identitäten mit Nachweis (Phase 5), Quarantäne (Phase 6), Integritätsvalidierung (Phase 7).
6. Abschalten von Vercel und GitHub Pages (Phase 9).
