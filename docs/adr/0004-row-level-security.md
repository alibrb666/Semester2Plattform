# ADR 0004 – Row-Level Security und Least Privilege

Status: angenommen · 2026-12-17

## Entscheidung
- RLS auf allen 8 Tabellen; alle vorhandenen (unversionierten) Policies werden ersetzt.
- Keine Rechte für `PUBLIC` und `anon`. `authenticated`: SELECT/INSERT/UPDATE/DELETE auf den eigenen Datentabellen; `profiles` nur SELECT und spaltengenaues UPDATE (`name`, `settings`, `updated_at`), kein INSERT/DELETE (Profile entstehen nur durch `handle_new_user()`); `ai_chat_messages` ohne UPDATE.
- Policies `TO authenticated` mit expliziten `USING`- und `WITH CHECK`-Bedingungen `user_id = (select auth.uid())` (Init-Plan, einmal pro Statement ausgewertet).
- Zusätzliche RESTRICTIVE-Policy je Tabelle: JWTs mit `is_anonymous = true` sehen nichts.
- `ALTER DEFAULT PRIVILEGES`: neue Objekte in `public` werden nicht automatisch für API-Rollen freigegeben.
- `handle_new_user()`: SECURITY DEFINER, `search_path = pg_catalog, pg_temp`, voll qualifizierte Namen, keine EXECUTE-Rechte für API-Rollen, Fehler werden **nicht** mehr verschluckt (Registrierung schlägt atomar fehl statt inkonsistente Konten zu erzeugen), `ON CONFLICT DO NOTHING` für Idempotenz.
- Indizes auf `user_id` für RLS-Performance.

## Konsequenzen
Der Client schreibt Profile per `UPDATE … WHERE id = uid` statt `upsert`. Cross-User-Upserts mit fremden IDs scheitern an der UPDATE-Policy (getestet).
