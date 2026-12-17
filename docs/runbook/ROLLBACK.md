# Rollback Guide

Grundsatz: Ein Rollback führt **nie** zurück in den unsicheren Vorfall-Zustand (RLS aus, Vollzugriff für `anon`). Ziel ist höchstens der Containment-Zustand.

| Was | Wie | Bedingungen / Folgen |
|---|---|---|
| Einzelne Identitätsmigration | `select migration_admin.revert_run(<run_id>);` (Dry Run), dann `revert_run(<run_id>, false)` | Nur vor `validate_integrity(false)`. Bricht ab, wenn Daten nach der Migration geändert wurden; `p_force => true` nur nach Prüfung. Ein für das Ziel neu angelegtes Profil bleibt bestehen. |
| Quarantäne | `select migration_admin.restore_quarantine('<owner>', false);` | Unverändert nur vor der Validierung; danach nur Zuordnung an ein Auth-Konto (`p_new_owner`). |
| Integritäts-Constraints | `psql … --single-transaction -f supabase/rollback/20261217100200_referential_integrity.down.sql` | Entfernt FKs, NOT NULL und Unique-Index. Daten unverändert. |
| Storage-Limits | `…/20261217100300_storage_materials_hardening.down.sql` | Bucket bleibt privat. |
| Migrations-Tooling | `…/20261217100100_identity_migration_infra.down.sql` | Verweigert, solange angewendete Runs oder offene Quarantäne existieren. Vorher `pg_dump -n migration_admin` archivieren. |
| Security-Baseline | `…/20261217100000_security_baseline.down.sql` | Ergebnis: Containment (RLS an, keine Client-Rechte, keine Policies ⇒ App ohne Cloud-Zugriff). `handle_new_user()` bleibt gehärtet; alte Definition ggf. aus `inspect-before.txt` wiederherstellen. |
| Frontend/API | `docker compose` mit vorherigem `APP_VERSION`-Tag starten (`APP_VERSION=<alt> docker compose up -d`) | Siehe DEPLOYMENT.md. Das alte Vercel-Frontend funktioniert mit der neuen Datenbank **nicht** (Legacy-Login) und darf nicht reaktiviert werden. |
| Vollständige Wiederherstellung (Desaster) | Sicherung aus Runbook 0.1 (`roles.sql`, `schema.sql`, `data.sql`) in ein **neues** Supabase-Projekt: `psql --single-transaction -f roles.sql -f schema.sql -c 'SET session_replication_role = replica' -f data.sql`, danach Migration `20261217100000` erneut (Auth-Trigger), Auth-Einstellungen aus Phase 1 setzen, Frontend mit neuen Keys bauen | Verfahren inkl. Auth in der CI mit synthetischen Daten getestet (`restore-rehearsal.sh selftest`). Die Probe mit Produktionsdaten (Runbook 0.3) steht aus. Storage-Dateien und Vault-Secrets sind nicht im Dump (W4/W5). Nie über die laufende Produktion restoren. |

Reihenfolge für einen kompletten Rückbau: Frontend → Runs revertieren → Quarantäne wiederherstellen → 100200 → 100300 → 100100 → 100000 (jeweils down).

Alle Rollback-Skripte sind automatisiert getestet (`tests/db/rollback.test.js`).
