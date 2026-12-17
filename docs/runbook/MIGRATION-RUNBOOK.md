# Migration Runbook – Datenbank & Identitäten

> Jeder Schritt, der die **Produktionsdatenbank** oder das **Supabase-Projekt** verändert, ist mit 🔒 markiert und braucht eine **separate, schriftliche Freigabe** des Betreibers. Dieses Runbook wurde bisher gegen die rekonstruierte Test-Datenbank (PGlite, PostgreSQL 17.5) und in der CI gegen einen lokalen Supabase-Stack (Staging) ausgeführt, nicht gegen Produktion.

Variablen: `PROD_DB_URL` = Session-Pooler- oder Direct-Connection-String des Supabase-Projekts (Rolle `postgres`), nur in der Shell setzen, nie committen.

```bash
export PSQL="psql $PROD_DB_URL -v ON_ERROR_STOP=1"
```

---

## Phase 0 – Vorbereitung (Produktion nur lesend)

### 0.1 Backup (lesend)
Zusätzlich zum vorhandenen verschlüsselten Dump entsteht eine Sicherung im offiziellen Supabase-Format (Rollen, Schema, Daten) plus ein **Manifest**. Alles wird nur lesend erstellt und vor dem Ablegen verschlüsselt. Ablage ausschließlich **außerhalb des Repositorys**, z. B. unter `/srv/backup/s2p/`.

```bash
B=/srv/backup/s2p/$(date +%F)
PROD_DB_URL='<Session-Pooler-URL, nur in dieser Shell>' scripts/staging/restore-rehearsal.sh backup "$B"
# erzeugt: manifest.txt, roles.sql, schema.sql, data.sql, SHA256SUMS
cd "$B" && tar -cf - manifest.txt roles.sql schema.sql data.sql SHA256SUMS | age -r <public-key> -o s2p-$(date +%F).tar.age
shred -u manifest.txt roles.sql schema.sql data.sql SHA256SUMS
```

Was `backup` tut (alles lesend, Fehler brechen ab):
1. Manifest der Quelle (`scripts/staging/restore-manifest.sql`, Transaktion `read only`): Zeilenzahlen und Inhalts-Prüfsummen aller Tabellen in `public`/`migration_admin`, der relevanten Spalten von `auth.users`, `auth.identities`, `auth.mfa_factors`, `storage.buckets`, `storage.objects`, Zeilenzahlen der übrigen `auth`/`storage`-Tabellen, Prüfsummen der Benutzer-ID-Mengen je Tabelle, RLS-Flags, Rechte, Eigentümer, Default Privileges, Funktionen (Definition, `SECURITY DEFINER`, `search_path`, `EXECUTE`), Policies und Trigger (auch auf `auth`/`storage`), Server-, Extension- und Dienst-Schemaversionen sowie die Tabellen, die nicht wiederherstellbar sind. Das Manifest enthält keine Personendaten, nur Zahlen, Prüfsummen und Katalogdaten.
2. Genau **ein** Daten-Dump (`--data-only --use-copy`). Ausgeschlossen werden genau die Tabellen, die das Manifest als nicht beschreibbar ausweist (W8); ihre Zeilenzahl steht im Manifest und wird bei der Abnahme bewertet.
3. Zweites Manifest; weicht es vom ersten ab, hat sich die Quelle während des Backups verändert → Abbruch, Backup wiederholen.

Der frühere zusätzliche `pg_dump -Fc full.dump` entfällt: Er war ein zweiter, redundanter Daten-Dump, den kein Wiederherstellungsweg nutzt und keine Probe prüfte. Unabhängige Zweitkopie bleibt der bereits vorhandene, verschlüsselte Gesamt-Dump (Backup-Status im Auftrag).

Die Dumps enthalten personenbezogene Daten und Passwort-Hashes. Sie dürfen nie ins Repository, in Tickets oder in die CI.

### 0.2 Schema-Abgleich
`$PSQL -f scripts/db/inspect-schema.sql > inspect-before.txt` und mit `supabase/tests/fixtures/baseline_schema.sql` vergleichen. Weichen die Spaltentypen bei `id` oder `user_id` ab: **Stopp**, Fixture anpassen, Tests erneut laufen lassen. Die Ausgabe enthält die Definition von `handle_new_user()`; für den Rollback aufbewahren.

### 0.3 Vollständige Wiederherstellungsprobe inkl. Auth (auf dem Dell, isoliert)

**Prüfergebnis zum bisherigen Stand dieses Runbooks:**

| # | Befund | Konsequenz |
|---|---|---|
| W1 | Das Backup sicherte aus `auth` nur `auth.users`. Es fehlten `auth.identities` (ohne sie ist nach einer Wiederherstellung keine E-Mail-Anmeldung möglich), Rollen und Vault. | 0.1 sichert jetzt Rollen, Schema und alle Daten inkl. `auth`. |
| W2 | Die Generalprobe lief gegen ein nacktes `postgres:17` mit Stub-Schema: kein echtes Auth, PostgREST oder Storage. Auth-Konten wurden nur als IDs übernommen, der Restore-Befehl war ein Platzhalter. | Die Probe läuft jetzt gegen einen echten, lokalen Supabase-Stack (Staging-Stack) mit definierten Abnahmekriterien. |
| W3 | Ein Schema-Dump enthält keine Objekte in `auth` und `storage`. Der Trigger `on_auth_user_created` auf `auth.users` und die Policies `materials_*` auf `storage.objects` fehlen nach jeder Wiederherstellung; Registrierungen erzeugen dann keine Profile, Uploads sind verboten. Die offizielle Anleitung verlangt, sie getrennt wiederherzustellen. | Das Skript erzeugt sie aus den im Manifest gesicherten Definitionen (nur die im Ziel fehlenden) und prüft sie anschließend gegen die Quelle. |
| W4 | Storage-**Dateien** liegen nicht in der Datenbank. Ein DB-Dump stellt nur Metadaten wieder her. In der CI nachgewiesen: Die Zeilen in `storage.objects` sind nach dem Restore identisch, die Storage-API listet sie aber nicht und hat keine Dateien dazu. | Der Bucket `materials` ist derzeit leer. Sobald er Dateien enthält, ist eine eigene Sicherung nötig (Storage-API/S3, `rclone`). |
| W5 | Vault-Secrets sind mit einem projektspezifischen Schlüssel verschlüsselt und in einem anderen Projekt nicht entschlüsselbar; `vault.secrets` ist für `postgres` nicht beschreibbar und deshalb ausgeschlossen. | Enthält `vault.secrets` Zeilen, ist die Abnahme blockiert (W8). Werden Secrets genutzt: getrennt dokumentieren, Root Key nach offizieller Anleitung übertragen oder Secrets neu setzen. |
| W6 | Nicht in der Datenbank: Auth-Einstellungen (Provider, SMTP, Redirect-URLs, Passwortregeln), JWT-Secret und API-Keys. | Werte aus Phase 1 dokumentieren. Bei Wiederherstellung in ein neues Projekt neue Keys verwenden, das Frontend neu bauen. Alle Sessions werden ungültig, Passwörter bleiben gültig. |
| W8 | Ein Daten-Dump der Supabase-CLI enthält interne, von Supabase verwaltete Tabellen (z. B. `storage.buckets_vectors`). Beim Einspielen bricht der Restore mit `permission denied` ab. In der CI nachgewiesen. | Solche Tabellen werden ermittelt (fehlendes INSERT-Recht für `postgres`) und vom Daten-Dump ausgeschlossen. **Die Abnahme wird blockiert**, wenn eine davon Zeilen enthält oder nicht lesbar ist. Ausnahme: Buchführungstabellen der Dienste (`auth.schema_migrations`, `storage.migrations`); ihr Inhalt wird über den Versionsvergleich geprüft (Ziel ⊇ Quelle). |
| W7 | Das Verfahren war nie getestet. | Die CI testet jetzt bei jedem Push Manifest → Dump → Löschen → Vorprüfung → Wiederherstellen → Abnahme-Gate → Migrationen (Idempotenz) → **Anmeldung mit den ursprünglichen Passwörtern** → RLS (Job `staging-e2e`, `restore-rehearsal.sh selftest`). |

**Abgleich mit der offiziellen Supabase-Anleitung** ([Backup and restore using the CLI](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore), Stand 2026-12-18):

| Schritt laut Anleitung | Umsetzung hier | Bewertung |
|---|---|---|
| `db dump --role-only`, Schema-Dump, `--data-only --use-copy -x storage.buckets_vectors -x storage.vector_indexes` | Gleich. Die `-x`-Liste wird nicht fest verdrahtet, sondern aus dem Manifest ermittelt (alle Tabellen in Dienst-Schemas ohne INSERT-Recht für `postgres`); sie enthält die beiden offiziellen Tabellen. | strenger: neue verwaltete Tabellen späterer Supabase-Versionen werden automatisch erkannt |
| `psql --single-transaction -v ON_ERROR_STOP=1 -f roles.sql -f schema.sql -c 'SET session_replication_role = replica' -f data.sql` | Gleich (als ein Datenstrom in einer Transaktion). | gleich |
| Trigger und Policies auf `auth`/`storage` getrennt wiederherstellen (`supabase db diff`) | Aus dem Manifest erzeugt (`compare-manifests.mjs --missing-defs`), danach gegen die Quelle geprüft. | automatisiert und geprüft |
| Default Privileges des Ziels gelten für wiederhergestellte Objekte | Vor dem Restore entzieht das Skript die Supabase-Standardrechte für `anon`, `authenticated`, `service_role` in `public`. Danach muss jede Tabellen-ACL exakt der Quelle entsprechen. | Abweichung = Blockade |
| Bei Rechtefehlern `ALTER … OWNER TO "supabase_admin"` auskommentieren; Zeile mit `cli_login_postgres` entfernen | In der Probe nicht aufgetreten (CI). Tritt es bei Produktionsdaten auf, bricht der Restore ab (`ON_ERROR_STOP`); erst dann Dump nach Anleitung anpassen, Änderung im Protokoll festhalten. | dokumentiert, nicht vorweggenommen |
| Eigene LOGIN-Rollen: Passwörter neu setzen | Das Projekt hat keine eigenen LOGIN-Rollen (Manifest/`roles.sql` prüfen). | entfällt derzeit |
| Vault Root Key separat übertragen | `vault.secrets` blockiert die Abnahme, wenn nicht leer (W5). | strenger |
| Nur Storage-Metadaten werden kopiert; Dateien per Skript | W4; Bucket derzeit leer. | gleich |
| Webhooks, Extensions, Realtime-Publikationen, Auth-Einstellungen, API-Keys neu einrichten | W6; Extensions werden im Manifest verglichen (fehlende = Blockade). | teilweise geprüft |
| Optional: Migrationshistorie `supabase_migrations` | Kein Bestandteil des Projekts (Migrationen werden per `psql` angewendet). | entfällt |
| **Prüfung nach dem Restore** | Die Anleitung enthält keine. Hier: Manifestvergleich vor/nach, siehe unten. | ergänzt |

**Abnahme-Gate** (`scripts/staging/compare-manifests.mjs`, Ergebnis `RESTORE ACCEPTED` nur ohne Blockade):

| Prüfung | Regel |
|---|---|
| Zieldatenbank vor dem Restore | leer (`public` ohne Tabellen), `postgres` darf in `public` anlegen und `session_replication_role` setzen, gleiche PostgreSQL-Hauptversion, Dienst-Schemas (`auth.schema_migrations`, `storage.migrations`) **mindestens** auf dem Stand der Quelle, sonst Abbruch vor dem Einspielen |
| Ausgeschlossene Tabellen | 0 Zeilen; nicht lesbar = Blockade; Buchführung nur über Versionsvergleich |
| Tabelleninhalte | Zeilenzahl und Inhalts-Prüfsumme je Tabelle identisch (`public`, `migration_admin`, relevante Spalten von `auth.users`, `auth.identities`, `auth.mfa_factors`, `storage.buckets`, `storage.objects`); Zeilenzahl der übrigen `auth`-/`storage`-Tabellen identisch; abweichende Spaltenmenge = Blockade (nicht zuverlässig prüfbar) |
| Benutzer-IDs | Prüfsumme der ID-Menge je Tabelle (`profiles.id`, `*.user_id`, `auth.users.id`, `auth.identities.user_id`, `storage.objects.owner_id`) identisch |
| Objekte | RLS-Flags, Policies (inkl. `auth`/`storage`), benutzerdefinierte Trigger (inkl. `on_auth_user_created`), Funktionen inkl. `SECURITY DEFINER`/`search_path`/`EXECUTE`, Tabellen- und Schema-Rechte, Eigentümer, Default Privileges identisch |
| Zusätzliches im Ziel | in eigenen Schemas Blockade; neuere Dienst-Objekte in `auth`/`storage` nur Hinweis |
| SQL-Fehler | jeder Fehler bricht ab (`ON_ERROR_STOP`, `set -euo pipefail`); das Skript prüft das vorab mit einer absichtlich fehlerhaften Anweisung |
| Migrationen erneut anwenden | danach erneuter Manifestvergleich: nichts darf sich ändern (Idempotenz) |

**Ablauf der Probe mit Produktionsdaten** 🔒 (Freigabe nötig, weil echte personenbezogene Daten auf den Staging-Stack kommen):

```bash
# 1. Entschlüsseln in ein RAM-Verzeichnis außerhalb des Repos
D=/dev/shm/s2p-restore && mkdir -m 700 -p $D && age -d -i <key> /srv/backup/s2p/<datum>/s2p-<datum>.tar.age | tar -xf - -C $D
# 2. Frischer lokaler Stack, Prüfsummen, Vorprüfung, Wiederherstellung, Abnahme-Gate
scripts/staging/restore-rehearsal.sh from-files $D      # Exit-Code ≠ 0 = nicht abgenommen
```

Zusätzlich zum Gate fachlicher Abgleich mit dem bekannten Bestand (aus `$D/manifest.txt`, z. B. `grep -E '^(table|ids)\|public' $D/manifest.txt`):

| Prüfung | Soll laut Bestand vom 2026-12-17 |
|---|---|
| `public.profiles` / `sessions` / `subjects` / `todos` / `mocks` / `weekly_reviews` / `error_log` / `ai_chat_messages` | 11 / 45 / 42 / 8 / 3 / 1 / 0 / 0 (Summe 110) |
| `auth.users` | 4 (alle anonym, 0 mit E-Mail) |
| `storage.buckets` / `storage.objects` | 1 (`materials`, privat) / 0 |
| ausgeschlossene Tabellen | 0 Zeilen außer Buchführung, sonst Gate blockiert |

Danach auf derselben Kopie (Generalprobe der Phasen 2–7):
```bash
for f in supabase/migrations/20261217*.sql; do docker exec -i supabase_db_s2p-staging psql -U postgres -v ON_ERROR_STOP=1 --single-transaction < $f; done
# Phase 4–7 mit denselben SQL-Befehlen wie unten, gegen supabase_db_s2p-staging statt $PSQL
```
Abschluss: `scripts/staging/staging.sh destroy` (löscht die Volumes), `shred -u $D/*; rmdir $D`. Ergebnis mit Datum im Freigabeprotokoll festhalten.

**Anmeldung mit echten Konten:** In Produktion gibt es derzeit keine Konten mit Passwort, deshalb kann die Anmeldung mit Produktionsdaten nicht geprüft werden. Sie ist durch den CI-Selbsttest mit synthetischen Konten belegt. Nach Phase 3, sobald echte Konten existieren, die Probe wiederholen und mit einem eigenen Konto über die GoTrue-API anmelden:
`curl -s -X POST 'http://127.0.0.1:55321/auth/v1/token?grant_type=password' -H "apikey: <lokaler anon key>" -H 'Content-Type: application/json' -d @login.json`.

**Nie:** einen Dump in die Nexus-PostgreSQL-Instanz oder direkt in das Produktionsprojekt einspielen. Die Staging-App startet auf einem Stack mit Produktionsdaten nicht (Sperrdatei `deploy/staging/.restored-production-data`).

## Phase 1 – Supabase-Projekteinstellungen 🔒

Im Dashboard (Authentication → Providers / Settings / URL Configuration):

| Einstellung | Wert |
|---|---|
| Anonymous sign-ins | **deaktivieren** |
| Email provider | aktiv, **Confirm email** an |
| Minimum password length | 10, „lowercase, uppercase letters and digits“ oder „letters and digits“ |
| Leaked password protection | an (falls Plan es erlaubt) |
| Site URL | `https://<produktive-domain>` |
| Redirect URLs | `https://<produktive-domain>/**`, für Entwicklung `http://localhost:5173/**` |
| SMTP | eigener SMTP-Server (Supabase-Standard-SMTP ist stark limitiert) |
| Data API → Exposed schemas | nur `public` (und `graphql_public`, falls genutzt) – **nicht** `migration_admin` |
| Rate limits (Auth) | Standard beibehalten oder strenger |

## Phase 2 – Schema-Migrationen 🔒

Reihenfolge: Datenbank **vor** dem neuen Frontend. Migration 1 ist mit dem aktuellen Containment-Zustand kompatibel (gleich streng oder strenger).

```bash
$PSQL --single-transaction -f supabase/migrations/20261217100000_security_baseline.sql
$PSQL --single-transaction -f supabase/migrations/20261217100100_identity_migration_infra.sql
$PSQL --single-transaction -f supabase/migrations/20261217100200_referential_integrity.sql
$PSQL --single-transaction -f supabase/migrations/20261217100300_storage_materials_hardening.sql
```
Nicht ausführen: `supabase/migrations/_archive/*` (destruktiv).

Prüfung:
```sql
select relname, relrowsecurity from pg_class where relnamespace='public'::regnamespace and relkind='r';
select tablename, policyname, roles, cmd from pg_policies where schemaname='public' order by 1,2;
select grantee, table_name, privilege_type from information_schema.role_table_grants
 where table_schema='public' and grantee in ('anon','PUBLIC');          -- erwartet: 0 Zeilen
```

## Phase 3 – Neues Frontend + API ausrollen 🔒
Siehe `docs/deployment/DEPLOYMENT.md`. Danach registriert sich jede Person, deren Daten übernommen werden sollen, mit **eigener E-Mail** und bestätigt sie.

## Phase 4 – Bestandsaufnahme

```sql
select owner_kind, table_name, sum(row_count) from migration_admin.inventory() group by 1,2 order by 1,2;
select * from migration_admin.inventory() where owner_kind <> 'auth_user';
```
Erwartung laut Audit: `legacy_profile` 74, `anonymous_auth` 17, `orphan` 8 abhängige Zeilen. Abweichungen dokumentieren, bevor es weitergeht.

## Phase 5 – Zuordnung pro Legacy-Identität 🔒

**Regel: Keine Zuordnung ohne Nachweis.** Anzahl der Datensätze, Namen oder „wer zuletzt aktiv war“ sind kein Nachweis.

Zulässige Nachweise (mindestens einer, im `decision_note` festhalten):
- Die Person beschreibt Inhalte, die nur der Eigentümer kennen kann (z. B. Fächernamen, Notizen bestimmter Sessions, Prüfungsdaten), und der Admin gleicht sie mit `select … from public.subjects where user_id = '<legacy>'` ab.
- Die Person besitzt das Gerät mit den lokalen Altdaten (Settings → „Lokale Altdaten“ zeigt die Legacy-ID).
- Bei `ddb71b69…`: Diese ID ist exakt die aus dem Namen „Ali“ abgeleitete Legacy-ID. Das ist ein **Indiz**, kein Beweis: Jeder, der „Ali“ und die öffentlich im Bundle stehende PIN eingab, erhielt dieselbe ID. Bestätigung durch Inhaltsabgleich erforderlich.

Ablauf je Identität:

```sql
-- 1) Entscheidung festhalten
insert into migration_admin.identity_map (legacy_id, target_user_id, decided_by, decision_note)
values ('<legacy-uuid>', '<auth-uid des neuen Kontos>', '<Name Admin>',
        '<Nachweis, Datum, Ticket/Chat-Referenz>');

-- 2) Dry Run (Standard) – nichts wird verändert
select jsonb_pretty(migration_admin.apply_identity_migration('<legacy>', '<target>'));
```
Prüfen: `moved` (für ddb71b69 erwartet: sessions 45, subjects + todos + mocks + reviews = 18), `subject_id_remaps`, `subjects_with_non_deterministic_id` (≠ 0 → klären), `profile_action`.

```sql
-- 3) Ausführen – in einer expliziten Transaktion, mit Sichtprüfung vor COMMIT
begin;
select jsonb_pretty(migration_admin.apply_identity_migration('<legacy>', '<target>', false));
select count(*) from public.sessions where user_id = '<target>';
select settings = (select old_row->'settings' from migration_admin.row_changes
                    where table_name='profiles' and action='delete' and old_pk='<legacy>')
  from public.profiles where id = '<target>';                      -- erwartet: true
commit;   -- oder rollback;
```
Hat das Zielprofil bereits eigene Einstellungen, bricht die Funktion ab. Dann bewusst `'take_legacy'` oder `'keep_target'` als 4. Parameter wählen.

Anonyme Konten werden genauso behandelt (Quelle = anonyme Auth-UID).

## Phase 6 – Nicht zuordenbare Daten in Quarantäne 🔒

Nur für Identitäten, die **nach Kontaktversuch** nicht zugeordnet werden können. Daten werden nicht gelöscht, sondern vollständig nach `migration_admin.quarantine` verschoben.
```sql
select jsonb_pretty(migration_admin.quarantine_owner('<owner>', 'Grund + Datum'));          -- Dry Run
select jsonb_pretty(migration_admin.quarantine_owner('<owner>', 'Grund + Datum', false));   -- ausführen
```
Später identifiziert:
```sql
select migration_admin.restore_quarantine('<owner>', false, '<neue auth uid>', '<Admin>', '<Nachweis>');
```

## Phase 7 – Integrität validieren 🔒 (Point of no Return)

```sql
select jsonb_pretty(migration_admin.validate_integrity());          -- Bericht, ändert nichts
```
Erst wenn `violations_total = 0`: **neues Backup** (Phase 0, Schritt 1), dann
```sql
select jsonb_pretty(migration_admin.validate_integrity(false));
```
Danach sind Reverts von Legacy-Zuordnungen (Wiederherstellung von Profilen ohne Auth-Konto) nicht mehr möglich (ADR 0003).

## Phase 8 – Lokale Daten der Nutzer
Nutzer mit Altdaten auf einem Gerät: Einstellungen → „Lokale Altdaten“ → Exportieren → „Backup wiederherstellen“. Einträge, deren IDs noch einem nicht migrierten Legacy-Eigentümer gehören, werden von RLS abgelehnt und lokal als „Nicht synchronisierbare Änderungen“ aufbewahrt (exportierbar), nie stillschweigend verworfen.

## Phase 9 – Aufräumen 🔒
- Vercel-Deployment und GitHub-Pages-Workflow (`.github/workflows/deploy.yml`) abschalten, sobald der Dell-Betrieb läuft.
- Supabase-Anon-Key rotieren, falls er über die alten Deployments hinaus verteilt wurde (optional; er ist öffentlich vorgesehen).
- `migration_admin` erst entfernen (`supabase/rollback/20261217100100_…down.sql`), wenn keine Quarantäne mehr offen ist **und** ein Export des Schemas archiviert wurde.

## Verifikation nach Abschluss

```sql
select count(*) from auth.users u where not exists (select 1 from public.profiles p where p.id=u.id);   -- 0
select owner_kind, count(*) from migration_admin.inventory() group by 1;                               -- nur auth_user
select (select count(*) from public.sessions)+(select count(*) from public.subjects)+(select count(*) from public.todos)
     +(select count(*) from public.mocks)+(select count(*) from public.weekly_reviews)+(select count(*) from public.error_log)
     +(select count(*) from migration_admin.quarantine where restored_at is null and table_name <> 'profiles');   -- = 99 (bzw. Bestand aus Phase 4)
```
