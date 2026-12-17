# Test Report

Stand: 2026-12-18 · macOS (Darwin, arm64) · Node 22.22 · `npm test` (Vitest 5.1.2)

**Ergebnis: 15 Testdateien, 249 Tests, alle bestanden** (dazu 1 E2E-Datei mit 10 Tests, die nur gegen den Staging-Stack laufen und lokal übersprungen werden). CI-Lauf 50183178234 auf PR #1 (Commit `68e0929`): `test`, `docker-smoke`, `staging-e2e` grün.

| Bereich | Datei | Tests | Inhalt |
|---|---|---:|---|
| RLS / Cross-User | `tests/db/rls.test.js` | 60 | Zwei unabhängige Benutzer × 8 Tabellen: Lesen, Einfügen, Ändern, Löschen fremder Zeilen. Umhängen von `user_id`. Anon ohne Zugriff. Anonyme JWTs ohne Zugriff. Spaltenrechte auf `profiles`. Kein Client-INSERT/DELETE auf Profilen. `handle_new_user` (Profil entsteht, Fehler werden nicht verschluckt, EXECUTE entzogen, search_path). Keine Rechte auf `migration_admin`. |
| Identitätsmigration | `tests/db/identity-migration.test.js` | 15 | Vorfall-Datenbestand (11 Profile, 110 Zeilen, 74/17/8). Ohne Freigabe kein Lauf. Dry Run ändert nichts (Snapshot). Ali-Legacy → neues Konto (63 Zeilen, JSONB unverändert, Subject-IDs umgerechnet). Idempotenz. Konflikte. Anonyme Quelle. Echte Konten nie Quelle. Quarantäne und Wiederherstellung. `validate_integrity` erst bei null Verstößen. Danach FKs wirksam. |
| Rollback | `tests/db/rollback.test.js` | 4 | Voller Rollback endet im Containment-Zustand (deny all), nie im unsicheren Zustand. Migrationen erneut anwendbar. Infra-Rollback verweigert bei angewendeten Runs. Integritäts-Rollback entfernt Constraints. (`revert_run` mit md5-Snapshot-Vergleich: in `identity-migration.test.js`) |
| Storage | `tests/db/storage.test.js` | 4 | Bucket privat, nur PDF, max. 15 MB. Schreiben nur im eigenen UID-Ordner. Kein Lesen oder Löschen fremder Objekte. Anonyme Sessions ausgeschlossen. |
| SSRF | `tests/api/ssrf.test.js` | 67 | Private, Loopback-, Link-Local-, CGNAT-, Multicast- und reservierte Adressen (IPv4/IPv6/IPv4-mapped/NAT64/6to4). IP-Literale, Ports, Credentials, Schemata, Allowlist. DNS-Rebinding (Pinning). Redirects auf interne Ziele, Redirect-Limit. Timeout. Größenlimit. |
| API | `tests/api/server.test.js` | 10 | Healthcheck. Authentifizierung Pflicht. Nur POST mit kleinem JSON-Body (URL nie im Query-String). Kalenderabruf ohne URL oder Token im Log. Stabile Fehlercodes. Rate Limit pro Nutzer und Token-Bucket-Refill. Unbekannte Routen 404, kein AI-Endpoint. Token-Prüfung über `/auth/v1/user` mit Cache. Anonyme Nutzer, fehlgeschlagene Prüfungen und fehlerhafte Header abgelehnt. |
| Authentifizierung | `tests/unit/auth.test.js` | 15 | Passwort- und E-Mail-Regeln. Generische Fehlermeldungen. Erkennung privilegierter Keys. Kein Username/PIN/anonymer Login. Manipulierte Legacy-Identität in localStorage ignoriert. Anonyme Sessions verworfen. Echte Supabase-UID. signIn/signUp (inkl. E-Mail-Bestätigung). Passwort-Reset ohne Account-Enumeration. Logout lokal/global. Legacy-Schlüssel gelöscht, Anwendungsdaten bleiben. |
| Offline-Sync | `tests/unit/sync-offline.test.js` | 13 | Queue offline, Flush online, nur eigene UID. Dead-Letter bei Rechtefehlern. Retries. Single-Flight. Pending-Änderungen überleben Reload. Import. |
| Legacy-Daten | `tests/unit/legacy-data.test.js` | 3 | Erkennung, kein Auto-Adopt, Export. |
| ICS-Client | `tests/unit/schedule-sync.test.js` | 5 | Keine Proxys im Code. POST an die eigene API mit Bearer-Token. Fehlerabbildung. |
| Lernassistent | `tests/unit/assistant.test.js` | 12 | Intents, keine Netzwerkaufrufe. Parität mit der alten Implementierung (15 Fragen, 0 Abweichungen, vor dem Entfernen geprüft). |
| XSS | `tests/unit/xss-render.test.js` | 19 | Alle Views und Komponenten mit bösartigem State: keine injizierten Elemente, Handler oder `javascript:`-URLs. Payload bleibt als Text sichtbar. Mutationsprobe: Entfernen einzelner Escapes lässt Tests fehlschlagen. |
| Backup-Import | `tests/unit/import-validation.test.js` | 6 | Ungültige IDs, Farben, PDF-URLs, Scores. Prototype-Pollution. Gültige Daten bleiben unverändert. |
| Restore-Gate | `tests/unit/compare-manifests.test.js` | 10 | Abnahme nur ohne Abweichung. Blockiert: andere PG-Hauptversion, fehlende Extension, älteres Dienst-Schema im Ziel, nicht leere oder nicht lesbare ausgeschlossene Tabellen, abweichende Zeilen/Inhalte/Benutzer-IDs/Spaltenmengen, Rechte, RLS, Funktionen, Policies, Trigger, Default Privileges; Zusätzliches in eigenen Schemas. Erzeugt SQL für fehlende `auth`/`storage`-Policies und -Trigger. |
| Restore-Manifest | `tests/db/restore-manifest.test.js` | 6 | Das echte Manifest-SQL gegen PGlite: deterministisch, keine Personendaten, erkennt `anon`-Rechte, fehlende Storage-Policy, fehlenden Auth-Trigger, geänderten Inhalt, verlorene Zeilen und IDs, deaktiviertes RLS, erweitertes `EXECUTE`. |
| Staging-E2E | `tests/e2e/staging.e2e.test.js` | 10 | Nur in der CI gegen einen lokalen Supabase-Stack (echtes Auth/PostgREST/Storage): 8 Tests vor dem Restore (Registrierung, Trigger, RLS zwischen zwei Benutzern, anon, `migration_admin` unerreichbar, Storage-Regeln, ICS-API mit echter Token-Prüfung, CSP), 2 nach dem Restore (Anmeldung mit den ursprünglichen Passwörtern, Daten und RLS, neue Registrierung erzeugt Profil). |

DB-Tests laufen gegen PGlite 0.3.16 (PostgreSQL 17.5) mit Supabase-Stub (Rollen, `auth.users`, `auth.uid()/jwt()`, minimales `storage`). Grenzen: siehe R2/R10.

## Weitere Prüfungen

| Prüfung | Ergebnis |
|---|---|
| `npm run build` (Vite 8.4.4) | ✅ ohne Warnungen (die frühere CJS-Warnung und die Dynamic-Import-Warnungen sind behoben) |
| `npm audit` | ✅ 0 Schwachstellen |
| `node scripts/button-audit.mjs` | ✅ BUTTON AUDIT OK |
| API lokal gestartet | ✅ `/healthz` 200, unauthentifiziert 401 |
| YAML (Compose, CI) | ✅ geparst |
| `scripts/docker-smoke-test.sh` | ✅ in GitHub Actions (Ubuntu 26.04, PR #1): 19/19 Prüfungen bestanden. Geprüft wurden Health, SPA-Fallback, CSP und Security-Header, Caching, Source Maps, Dotfiles, API via Nginx (405/401), kein `/api/ai`, keine Query-Strings im Log, API ohne veröffentlichten Port, Non-Root, kein Node im Web-Image. Der erste Lauf scheiterte an nicht beschreibbaren tmpfs-Mounts für Nginx (UID 101); das ist behoben. |
| Docker-Smoke R19 | ✅ CI: zusätzlich 4 Prüfungen: Client-IP nur von vertrauenswürdigem Proxy übernommen, Spoofing von anderem Absender wirkungslos, `CF-Connecting-IP` ignoriert, zu breites `TRUSTED_PROXIES` (`172.16.0.0/12`) verhindert den Start |
| Wiederherstellungsprobe inkl. Auth (`restore-rehearsal.sh selftest`) | ✅ CI: Manifest (206 Einträge) → Dump (1 Daten-Dump, 5 Tabellen ausgeschlossen) → frischer Stack → Vorprüfung (SQL-Fehler brechen ab, Versionen) → Restore → Auth-/Storage-Objekte getrennt wiederhergestellt (5 Policies, 1 Trigger) → Gate `RESTORE ACCEPTED` (17 Tabelleninhalte, 30 Zeilenzahlen, 11 ID-Mengen, 14 RLS, 15 Rechte, 42 Policies, 12 Trigger, 11 Funktionen, 6 Default Privileges) → Migrationen erneut, unverändert → Anmeldung mit Originalpasswörtern |
| Verlauf der Restore-Probe | Lauf 1 und 2 vom Gate **blockiert**: `migration_admin`-Objekte hatten nach dem Restore eine leere statt einer expliziten Eigentümer-ACL. Gleiche effektive Rechte; `pg_dump` lässt Standard-ACLs weg. Behoben, indem das Manifest effektive Rechte vergleicht (`acldefault`). Eine zwischenzeitliche Annahme (globale Default Privileges) war falsch und wurde zurückgenommen (`a47397b` → `68e0929`). |
| Migrationen gegen Produktion | 🔒 **nicht ausgeführt** (freigabepflichtig) |
| Manueller Browser-Rundgang | ⏳ offen, Checkliste in DEPLOYMENT.md („CSP scharf schalten“) |

Reproduzieren: `npm ci && npm test && npm run build && npm audit`. Staging und Restore-Probe: `scripts/staging/staging.sh all`, dann `scripts/staging/restore-rehearsal.sh selftest` (Docker nötig).
