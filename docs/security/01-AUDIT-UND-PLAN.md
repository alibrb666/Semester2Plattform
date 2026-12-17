# Semester2Plattform – Technisches Audit & Implementierungsplan

Stand: 2026-12-17 · Branch `security/hardening-auth-migration` · Basis `main@454b26a`

Single Source of Truth ist der Code im Repository. Datenbankzustand (Zeilenzahlen, Containment) stammt aus der Aufgabenbeschreibung; es bestand in dieser Sitzung **kein** Zugriff auf die Produktionsdatenbank, und es wurde keiner hergestellt.

## 1. Befunde zur Ausgangslage

| # | Befund | Konsequenz |
|---|--------|------------|
| A1 | Branch `security/dependency-updates` / Commit `a602a02` existiert weder lokal noch auf `origin`. | Updates wurden auf dem Feature-Branch nachgebaut (Vite 8.0.13 → 8.4.4, supabase-js 2.105 → 2.120, nur Minor/Patch). `npm audit`: 0 Schwachstellen. |
| A2 | Das Basisschema der 8 Tabellen (`profiles`, `subjects`, `sessions`, `todos`, `error_log`, `mocks`, `weekly_reviews`, `ai_chat_messages`) ist **nicht** versioniert; nur `ai_chat_messages` hat eine Migration. | Schema für Tests aus dem Code rekonstruiert (`supabase/tests/fixtures/baseline_schema.sql`). Migrationen prüfen vor jeder Änderung die erwarteten Spalten und brechen sonst ab. Vor Produktion: Schema-Abgleich mit `scripts/db/inspect-schema.sql` (nur lesend). |
| A3 | Im Repo liegen zwei **destruktive** Migrationen (`20260519_cleanup_test_accounts.sql`, `20260519_keep_single_ali_with_grundlagen_it.sql`), die Profile nach Namen löschen und Eigentum nach Heuristik („hat ein Fach mit 'grundlagen' und 'it'“) erraten. | Dürfen nie erneut laufen. Werden nach `supabase/migrations/_archive/` verschoben, mit Warnhinweis. |
| A4 | Kein Docker/psql auf dem Entwicklungs-Mac. | DB-Tests laufen mit PGlite (PostgreSQL 17 als WASM in Node) gegen ein Supabase-ähnliches Auth-Stub. Zusätzlich ein Compose-Testprofil mit echtem `postgres:17` für den Dell-Server. |
| A5 | `js/views/materials.js` (einziger Nutzer des Lernassistenten) ist seit `ba06859` („Remove materials module“) nicht mehr geroutet. | Assistent wird trotzdem konsolidiert und erhalten; Re-Aktivierung der Ansicht ist eine Produktentscheidung (nicht Teil dieses Auftrags). |
| A6 | `api/ai/ask.js` ist CommonJS, `vite.config.js` ESM; die ICS-Proxy-Route `/api/ics` existiert **nur** im Vite-Dev/Preview-Server. | Auf Vercel/GitHub Pages fiel `fetchIcsText` also immer auf direkte Fetches und danach auf **öffentliche CORS-Proxys** zurück → private Kalender-URLs wurden an Dritte übertragen. |
| A7 | `.github/workflows/deploy.yml` deployt bei jedem Push auf `main` nach GitHub Pages. | Nicht verändert (Produktions-Deployment). Empfehlung: nach Umzug abschalten. Neuer CI-Workflow nur für Tests. |

## 2. Sicherheitsbefunde

### Authentifizierung (kritisch)
- **Hartcodierte PIN** für das Profil „Ali“ in `js/auth.js` (öffentliches Repo + ausgeliefertes Bundle). Die PIN ist als kompromittiert zu betrachten.
- **Deterministische IDs**: `usernameToId()` = SHA-256(`lernplattform:<Name>`). Wer den Namen kennt, kennt die UUID. `ddb71b69…` entspricht exakt dem Namen „Ali“.
- **Client-seitige Identität**: `learn.user_id`, `learn.auth_mode=username` in localStorage bestimmen allein, als wer die App Daten liest/schreibt. Supabase-Session und Legacy-ID sind entkoppelt (`getOrCreateUser` meldet bei Bedarf anonym an, `sync.js` schreibt aber mit der Legacy-ID).
- PIN-Hashes ungesalzen, 4 Ziffern, lokal → trivial brute-forcebar; reine UI-Sperre.
- `syncProfilesFromCloud()` liest **alle** Profile (bis 3000) und zeigt sie als Login-Kacheln – nur möglich, weil RLS deaktiviert war.
- Anonyme Supabase-Konten werden automatisch erzeugt.

### Datenbank
- RLS war bei 7 Tabellen aus, `anon` hatte Vollzugriff (Containment erfolgt). Vorhandene Policies nicht versioniert.
- Keine Foreign Keys, keine `user_id`-Indizes, verwaiste Datensätze (8 Subjects mit unbekannten Eigentümern).
- `handle_new_user()` verschluckt Fehler (`EXCEPTION WHEN OTHERS`) → Auth-User ohne Profil möglich.
- PDFs werden als Base64-`dataUrl` in `profiles.settings.__appData` (JSONB) gespeichert; die private ICS-URL ebenfalls (`schedulePrefs.icsUrl`).

### ICS / SSRF (hoch)
- Dev-Proxy: beliebige `http(s)`-Ziele, folgt Redirects automatisch, kein Timeout, kein Größenlimit, keine Auth, keine Rate Limits, Fehlertext wird zurückgegeben.
- Client: Fallback auf `allorigins.win`, `corsproxy.io`, `cors-anywhere.herokuapp.com` → Weitergabe privater Kalender-Token-URLs an Dritte.

### Frontend / XSS (hoch)
- Fast alle Views interpolieren Daten ungeescaped in `innerHTML`; `Modal.open` und `Toast.show` rendern Titel/Text als HTML.
- **Drittanbieter-Daten** (ICS-Titel/Ort) landen ungeescaped im DOM (`schedule.js`).
- `<iframe src="${dataUrl}">` mit ungeprüften URLs aus Sync/Backup → `javascript:` ausführbar.
- Farbwerte/IDs aus Backup-Import oder DB werden ungeprüft in `style`/Attribute geschrieben.
- Kein CSP; zwei Inline-Skripte; CDN-Skripte ohne SRI.
- Uploads: keine Größen-/Typ-/Magic-Byte-Prüfung.

## 3. Architekturentscheidungen (Kurzfassung, Details in `docs/adr/`)

| ADR | Entscheidung |
|-----|--------------|
| 0001 | Supabase Auth mit E-Mail/Passwort ist die einzige Identität; `auth.uid()` ist die einzige User-ID überall. Kein PIN, keine anonymen Logins, keine Namens-IDs. |
| 0002 | Identitätsmigration ausschließlich über eine **administrative Zuordnungstabelle** (`admin.identity_map`), transaktional, mit Dry-Run, Protokoll und Revert. Keine Heuristik. |
| 0003 | Referenzielle Integrität: `profiles.id → auth.users`, `<tabelle>.user_id → profiles.id` (`ON DELETE CASCADE`), zuerst `NOT VALID`, Validierung erst nach Migration/Quarantäne. `subject_id` bleibt weiche Referenz (Slug; archivierte Fächer behalten Sessions). |
| 0004 | RLS: `TO authenticated`, explizites `USING`/`WITH CHECK`, zusätzliche RESTRICTIVE-Policy gegen anonyme JWTs, spaltengenaue Grants auf `profiles`. |
| 0005 | ICS über eigenen Node-API-Dienst (ohne Abhängigkeiten): Auth via Supabase, Host-Allowlist, IP-Prüfung inkl. DNS-Pinning, manuelle Redirects, Limits; öffentliche Proxys entfernt. |
| 0006 | Lernassistent läuft vollständig im Browser (eine Implementierung, keine Datenübertragung). |
| 0007 | Deployment: Multi-Stage Docker, Nginx (unprivilegiert) + API-Container, Compose, Cloudflare Tunnel; keine Vercel-Funktionen. |
| 0008 | Sessions: supabase-js mit PKCE, Token in localStorage; kompensiert durch XSS-Härtung und CSP. |

## 4. Implementierungsplan (= Commit-Reihenfolge)

1. Dependencies & Test-Tooling ✔
2. Datenbank: Security-Baseline (RLS/Grants/Policies/Trigger), Identity-Migration-Infrastruktur, referenzielle Integrität, Rollback-Skripte, PGlite-Tests (RLS mit 2+ Usern, Cross-User, Migration, Trigger).
3. Auth-Neubau: `auth.js`, Login/Registrierung/Reset-UI, `app.js`-Boot, Legacy-Altdaten nur noch exportierbar, Sync-Queue mit Dead-Letter.
4. ICS-API (`server/`), Client ohne öffentliche Proxys, SSRF-Regressionstests.
5. Lernassistent konsolidiert im Browser, `api/ai/ask.js` und Vite-Plugins entfernt.
6. Frontend-Härtung: zentrales Escaping, Modal/Toast, URL/Farb/ID-Validierung, Upload-Prüfung, CSP-Vorbereitung.
7. Deployment: Dockerfiles, Nginx, Compose, Healthchecks, `.env.example`, `.dockerignore`, CI.
8. Doku: Runbook, Rollback, Deployment, Security Review, Test Report, Restrisiken.

**Nicht** Teil dieser Arbeit (benötigt separate Freigabe): Anwenden von Migrationen auf Produktion, Änderungen an Supabase-Projekteinstellungen, Löschen von Benutzern, Deployments, Merge nach `main`.
