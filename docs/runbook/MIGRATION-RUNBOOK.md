# Migration Runbook – Datenbank & Identitäten

> Jeder Schritt, der die **Produktionsdatenbank** oder das **Supabase-Projekt** verändert, ist mit 🔒 markiert und braucht eine **separate, schriftliche Freigabe** des Betreibers. Dieses Runbook wurde bisher nur gegen die rekonstruierte Test-Datenbank (PGlite, PostgreSQL 17.5) ausgeführt, nicht gegen Produktion.

Variablen: `PROD_DB_URL` = Session-Pooler- oder Direct-Connection-String des Supabase-Projekts (Rolle `postgres`), nur in der Shell setzen, nie committen.

```bash
export PSQL="psql $PROD_DB_URL -v ON_ERROR_STOP=1"
```

---

## Phase 0 – Vorbereitung (nur lesend)

1. **Frisches Backup** (zusätzlich zum vorhandenen, verschlüsselt ablegen):
   ```bash
   pg_dump "$PROD_DB_URL" -Fc --no-owner -n public -n storage -f s2p-pre-migration-$(date +%F).dump
   pg_dump "$PROD_DB_URL" -Fc --data-only -t auth.users -f s2p-auth-users-$(date +%F).dump
   age -r <public-key> -o s2p-pre-migration.dump.age s2p-pre-migration-*.dump && shred -u s2p-pre-migration-*.dump
   ```
   Hinweis: Ein vollständiger Supabase-Restore (Auth, Vault, Rechte) wurde nie getestet – siehe Restrisiken R1.
2. **Schema-Abgleich**: `$PSQL -f scripts/db/inspect-schema.sql > inspect-before.txt` und mit `supabase/tests/fixtures/baseline_schema.sql` vergleichen. Abweichende Spaltentypen bei `id`/`user_id` → **Stopp**, Fixture anpassen, Tests erneut laufen lassen. Die Ausgabe enthält die Definition von `handle_new_user()` – für den Rollback aufbewahren.
3. **Generalprobe auf dem Dell (empfohlen)**: isolierter `postgres:17`-Container mit eigenem Port/Netz (nicht die Nexus-Instanz):
   ```bash
   docker run -d --name s2p-rehearsal --network none -e POSTGRES_PASSWORD=$(openssl rand -hex 16) postgres:17
   docker exec -i s2p-rehearsal psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/fixtures/supabase_stub.sql
   # Auth-Konten OHNE E-Mail-Adressen übernehmen (nur id + is_anonymous):
   $PSQL -c "\copy (select id, is_anonymous from auth.users) to 'auth-ids.csv' csv"
   docker exec -i s2p-rehearsal psql -U postgres -c "\copy auth.users (id, is_anonymous) from stdin csv" < auth-ids.csv
   pg_restore -U postgres --no-owner -n public … (Restore der Anwendungstabellen wie beim bisherigen Restore-Test)
   # danach Phase 2–5 gegen den Container ausführen; anschließend: docker rm -f s2p-rehearsal; shred -u auth-ids.csv
   ```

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
