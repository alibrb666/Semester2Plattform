# Migration Runbook – Datenbank & Identitäten

> Jeder Schritt, der die **Produktionsdatenbank** oder das **Supabase-Projekt** verändert, ist mit 🔒 markiert und braucht eine **separate, schriftliche Freigabe** des Betreibers. Dieses Runbook wurde bisher gegen die rekonstruierte Test-Datenbank (PGlite, PostgreSQL 17.5) und in der CI gegen einen lokalen Supabase-Stack (Staging) ausgeführt, nicht gegen Produktion.

Variablen: `PROD_DB_URL` = Session-Pooler- oder Direct-Connection-String des Supabase-Projekts (Rolle `postgres`), nur in der Shell setzen, nie committen.

```bash
export PSQL="psql $PROD_DB_URL -v ON_ERROR_STOP=1"
```

---

## Phase 0 – Vorbereitung (Produktion nur lesend)

### 0.1 Backup (lesend)
Zusätzlich zum vorhandenen verschlüsselten Dump entstehen zwei Sicherungen. Beide werden nur lesend erstellt und vor dem Ablegen verschlüsselt. Ablage ausschließlich **außerhalb des Repositorys**, z. B. unter `/srv/backup/s2p/`.

```bash
B=/srv/backup/s2p/$(date +%F) && mkdir -p "$B" && chmod 700 "$B" && cd "$B"
SB="npx --yes supabase@3.7.0"
# a) Supabase-Format (Rollen, Schema, Daten inkl. auth.users/identities und storage-Metadaten)
$SB db dump --remote="$PROD_DB_URL" --role-only -f roles.sql
$SB db dump --remote="$PROD_DB_URL"             -f schema.sql
# Von Supabase verwaltete Tabellen, die beim Einspielen nicht beschreibbar sind (z. B. storage.buckets_vectors), ausschließen (W8)
EXCL=$(psql "$PROD_DB_URL" -tA -c "select n.nspname||'.'||c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.relkind in ('r','p') and n.nspname in ('auth','storage','realtime','supabase_functions','vault','graphql','extensions','net','pgsodium') and not has_table_privilege('postgres', c.oid, 'INSERT')" | paste -sd, -)
for t in ${EXCL//,/ }; do psql "$PROD_DB_URL" -tAc "select '$t', count(*) from $t"; done   # erwartet 0, außer *.schema_migrations/storage.migrations (Buchführung der Dienste)
$SB db dump --remote="$PROD_DB_URL" --data-only --use-copy ${EXCL:+-x "$EXCL"} -f data.sql
# b) klassischer Gesamt-Dump als zweite, unabhängige Kopie
pg_dump "$PROD_DB_URL" -Fc --no-owner -f full.dump
# Prüfsummen, dann verschlüsseln und Klartext löschen
sha256sum roles.sql schema.sql data.sql full.dump > SHA256SUMS
tar -cf - roles.sql schema.sql data.sql full.dump SHA256SUMS | age -r <public-key> -o s2p-$(date +%F).tar.age
shred -u roles.sql schema.sql data.sql full.dump
```
Die Dumps enthalten personenbezogene Daten und Passwort-Hashes. Sie dürfen nie ins Repository, in Tickets oder in die CI.

### 0.2 Schema-Abgleich
`$PSQL -f scripts/db/inspect-schema.sql > inspect-before.txt` und mit `supabase/tests/fixtures/baseline_schema.sql` vergleichen. Weichen die Spaltentypen bei `id` oder `user_id` ab: **Stopp**, Fixture anpassen, Tests erneut laufen lassen. Die Ausgabe enthält die Definition von `handle_new_user()`; für den Rollback aufbewahren.

### 0.3 Vollständige Wiederherstellungsprobe inkl. Auth (auf dem Dell, isoliert)

**Prüfergebnis zum bisherigen Stand dieses Runbooks:**

| # | Befund | Konsequenz |
|---|---|---|
| W1 | Das Backup sicherte aus `auth` nur `auth.users`. Es fehlten `auth.identities` (ohne sie ist nach einer Wiederherstellung keine E-Mail-Anmeldung möglich), Rollen und Vault. | 0.1 sichert jetzt Rollen, Schema und alle Daten inkl. `auth`. |
| W2 | Die Generalprobe lief gegen ein nacktes `postgres:17` mit Stub-Schema: kein echtes Auth, PostgREST oder Storage. Auth-Konten wurden nur als IDs übernommen, der Restore-Befehl war ein Platzhalter. | Die Probe läuft jetzt gegen einen echten, lokalen Supabase-Stack (Staging-Stack) mit definierten Abnahmekriterien. |
| W3 | Ein Schema-Dump enthält keine Objekte in `auth`. Der Trigger `on_auth_user_created` auf `auth.users` fehlt nach jeder Wiederherstellung, und Registrierungen erzeugen dann keine Profile mehr. | Nach der Wiederherstellung Migration `20261217100000` anwenden (legt den Trigger an, wenn er fehlt). Das ist Teil der Probe. |
| W4 | Storage-**Dateien** liegen nicht in der Datenbank. Ein DB-Dump stellt nur Metadaten wieder her. In der CI nachgewiesen: Die Zeilen in `storage.objects` sind nach dem Restore identisch, die Storage-API listet sie aber nicht und hat keine Dateien dazu. | Der Bucket `materials` ist derzeit leer. Sobald er Dateien enthält, ist eine eigene Sicherung nötig (Storage-API/S3, `rclone`). |
| W5 | Vault-Secrets sind mit einem projektspezifischen Schlüssel verschlüsselt und in einem anderen Projekt nicht entschlüsselbar. | Die Probe zählt `vault.secrets`. Werden Secrets genutzt, müssen sie getrennt dokumentiert und bei einem Desaster neu gesetzt werden. |
| W6 | Nicht in der Datenbank: Auth-Einstellungen (Provider, SMTP, Redirect-URLs, Passwortregeln), JWT-Secret und API-Keys. | Werte aus Phase 1 dokumentieren. Bei Wiederherstellung in ein neues Projekt neue Keys verwenden, das Frontend neu bauen. Alle Sessions werden ungültig, Passwörter bleiben gültig. |
| W8 | Ein Daten-Dump der Supabase-CLI enthält interne, von Supabase verwaltete Tabellen (z. B. `storage.buckets_vectors`). Beim Einspielen bricht der Restore mit `permission denied` ab. In der CI nachgewiesen. | Solche Tabellen werden ermittelt (fehlendes INSERT-Recht für `postgres`) und vom Daten-Dump ausgeschlossen. Enthält eine davon Zeilen, gibt es eine Warnung. |
| W7 | Das Verfahren war nie getestet. | Die CI testet jetzt bei jedem Push Dump → Löschen → Wiederherstellen → Migrationen → **Anmeldung mit den ursprünglichen Passwörtern** → RLS (Job `staging-e2e`, `restore-rehearsal.sh selftest`). |

**Ablauf der Probe mit Produktionsdaten** 🔒 (Freigabe nötig, weil echte personenbezogene Daten auf den Staging-Stack kommen):

```bash
# 1. Entschlüsseln in ein RAM-Verzeichnis außerhalb des Repos
D=/dev/shm/s2p-restore && mkdir -m 700 -p $D && age -d -i <key> /srv/backup/s2p/<datum>/s2p-<datum>.tar.age | tar -xf - -C $D
(cd $D && sha256sum -c SHA256SUMS)
# 2. Frischer lokaler Stack, Wiederherstellung, Bericht (nur Zahlen, keine Personendaten)
scripts/staging/restore-rehearsal.sh from-files $D
```

Abnahmekriterien (Soll laut Bestand vom 2026-12-17):

| Prüfung | Soll |
|---|---|
| `public.profiles` / `sessions` / `subjects` / `todos` / `mocks` / `weekly_reviews` / `error_log` / `ai_chat_messages` | 11 / 45 / 42 / 8 / 3 / 1 / 0 / 0 (Summe 110) |
| `auth.users` | 4, davon 4 anonym, 0 mit E-Mail |
| Profile ohne Auth-Konto (Legacy) | 7 |
| `storage.buckets` `materials` | privat; `storage.objects` 0 |
| `vault.secrets` | Anzahl notieren, siehe W5 |
| `full.dump` | `pg_restore --list full.dump` ohne Fehler (Format und Version lesbar) |

Danach auf derselben Kopie (Generalprobe der Phasen 2–7):
```bash
for f in supabase/migrations/20261217*.sql; do docker exec -i supabase_db_s2p-staging psql -U postgres -v ON_ERROR_STOP=1 --single-transaction < $f; done
docker exec -i supabase_db_s2p-staging psql -U postgres -c "select count(*) from pg_trigger where tgname='on_auth_user_created'"   # 1 (W3)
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
