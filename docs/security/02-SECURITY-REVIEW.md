# Security Review Report

Stand: 2026-12-17 · Branch `security/hardening-auth-migration` · Basis `main@454b26a`

Bewertung: **kritisch / hoch / mittel / niedrig**. Status: ✅ behoben · 🟡 gemindert, Restrisiko · 🔒 wartet auf Freigabe der Produktion.

## Befunde

| # | Befund | Schwere | Status | Maßnahme / Nachweis |
|---|---|---|---|---|
| S1 | RLS war auf 7 Tabellen deaktiviert; `anon`/`authenticated` hatten Vollzugriff. | kritisch | ✅ Containment in Prod · 🔒 Migration | `20261217100000_security_baseline.sql`: RLS auf allen Tabellen, Least-Privilege-Grants, Policies mit `USING` und `WITH CHECK`, RESTRICTIVE-Policy gegen anonyme Sessions. Tests: `tests/db/rls.test.js` (60 Tests, 2 unabhängige Benutzer, Mutationsprobe). |
| S2 | Lokaler PIN-Login, PIN hartcodiert, ID = Hash des Namens, Identität in localStorage manipulierbar. | kritisch | ✅ | Supabase-E-Mail/Passwort-Auth (ADR 0001), UID überall, Legacy-Schlüssel werden gelöscht. Tests: `auth.test.js`. |
| S3 | Kein Bezug zwischen Legacy-Login und Auth-Konten; frühere Skripte erraten Eigentum. | hoch | ✅ Werkzeug · 🔒 Ausführung | `migration_admin` mit Pflicht-Entscheidung, Dry Run, Revert, Quarantäne (ADR 0002). Die destruktiven Alt-Migrationen liegen archiviert unter `_archive/` (NICHT AUSFÜHREN). Tests: `identity-migration.test.js`, `rollback.test.js`. |
| S4 | `handle_new_user()` verschluckt Fehler (`EXCEPTION WHEN OTHERS`). | hoch | ✅ · 🔒 | Neue Definition ohne Exception-Swallowing, `ON CONFLICT DO NOTHING`, fester `search_path`, kein EXECUTE für API-Rollen. Tests: Registrierung erzeugt Profil; Fehler bricht Registrierung ab. |
| S5 | Fehlende Fremdschlüssel / NOT NULL. | mittel | ✅ · 🔒 | `validate_integrity()` (ADR 0003). |
| S6 | SSRF über den Vite-ICS-Proxy (beliebige URL, Redirects, kein Limit). | hoch | ✅ | Eigene API (`server/`): Allowlist, nur HTTPS/443, IP-Prüfung inkl. IPv6/IPv4-mapped/NAT64, DNS-Pinning, Redirects je Station neu geprüft, Timeouts, 5 MB, Auth, Rate Limits. Tests: `ssrf.test.js` (67), `server.test.js` (10). |
| S7 | Private Kalender-URLs gingen an öffentliche CORS-Proxys. | hoch | ✅ | Proxy-Fallbacks entfernt (Regressionstest prüft den Quelltext). |
| S8 | Der Lernassistent schickte bei jeder Frage den kompletten State inkl. PDFs an den Server. | mittel | ✅ | Läuft lokal im Browser (ADR 0006), `api/ai/ask.js` entfernt. |
| S9 | Stored XSS: Namen, Notizen, ICS-Titel, Farben und IDs wurden ungeescaped in `innerHTML` geschrieben. Über manipulierte Backups, ICS-Feeds und (während des Vorfalls) fremde DB-Schreibzugriffe ausnutzbar. | hoch | ✅ | Zentrales `escapeHtml`, `subjectVar`/`safeColor`/`safeIdent`, Modal-Titel und Toasts als Text, Validierung von DB-Zeilen in `sync.js`. Test: `xss-render.test.js` rendert alle Views mit bösartigen Daten. |
| S10 | PDF-Vorschau per `<iframe src=…>` mit beliebigen URLs (`javascript:`, HTML-data-URLs). | hoch | ✅ | `createPdfFrame` lässt nur `data:application/pdf`, `blob:` und den eigenen Supabase-Storage zu. |
| S11 | Uploads ohne serverseitige Grenzen; Pfad enthielt eine Client-User-ID. | mittel | ✅ · 🔒 | Client: MIME, `%PDF-`-Magic-Bytes, 15 MB. Server: Bucket `file_size_limit`, `allowed_mime_types`. Pfad nur noch `auth.uid()/…`. Tests: `storage.test.js`. |
| S12 | Backup-Import ohne Validierung; Daten wurden nicht in die Cloud übertragen. | mittel | ✅ | `importValidation.js` (IDs, Farben, PDF-URLs, Prototype-Pollution), Push über `Sync.importState`. Tests: `import-validation.test.js`. |
| S13 | Kein CSP, Inline-Skripte, CDN ohne SRI. | mittel | 🟡 | Inline-Skripte entfernt, SRI gesetzt, CSP im Nginx (startet als Report-Only). `style-src 'unsafe-inline'` bleibt (R6). |
| S14 | Privilegierter Schlüssel könnte im Frontend landen. | hoch (präventiv) | ✅ | `isPrivilegedKey` blockiert `service_role`-JWTs und `sb_secret_`-Keys beim Start. Der Stack braucht keinen geheimen Schlüssel. |
| S15 | Abhängigkeiten / Vite-Dev-Server in Produktion / Vercel-Bindung. | mittel | ✅ | Vite 8.4.4, `npm audit` 0. Nginx liefert nur statische Dateien. Docker-Compose-Stack ohne Vercel. |
| S16 | Offline-Queue: fremde oder abgelehnte Einträge blockierten den Sync oder wurden stillschweigend verworfen. | mittel | ✅ | Queue pro UID, Dead-Letter-Liste (exportierbar), `MAX_ATTEMPTS`. Tests: `sync-offline.test.js`. |
| S17 | Anonyme Supabase-Konten als Identität. | mittel | ✅ Code · 🔒 Projekt | Anonyme Sessions werden verworfen und per RLS ausgeschlossen. Anonyme Anmeldung im Projekt deaktivieren (Runbook Phase 1). |

## Prüfungen ohne Befund
- Keine Views im Schema `public`. Keine weiteren SECURITY-DEFINER-Funktionen im Repository.
- Storage-Policies prüfen den Eigentümer über `auth.uid()` und das erste Pfadsegment (getestet).
- Keine Secrets im Repository oder im Branch-Diff. `.env.local` bleibt ignoriert. Neue `.gitignore`-Regeln für `.env.*` und Dumps.

## Methode
Manuelle Code-Analyse aller Module, automatisierte Tests (233), Mutationsproben (absichtlich eingebaute Fehler müssen Tests fehlschlagen lassen) bei RLS und XSS, abschließendes eigenes Review des Branch-Diffs (Secrets, Altcode, Proxys, ungenutzte Übersetzungen, Build-Warnungen).

Offene Punkte: siehe `04-RESTRISIKEN.md`.
