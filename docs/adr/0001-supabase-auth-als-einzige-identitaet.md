# ADR 0001 – Supabase Auth (E-Mail/Passwort) als einzige Identität

Status: angenommen · 2026-12-17

## Kontext
Die App nutzte einen lokalen Profil/PIN-Login: Die User-ID war SHA-256(`lernplattform:<Name>`), die PIN-Prüfung lief nur im Browser, eine PIN war im Quellcode hinterlegt, und die aktive Identität stand frei änderbar in `localStorage` (`learn.user_id`, `learn.auth_mode`). Parallel wurden anonyme Supabase-Konten erzeugt, deren UID nicht mit der Legacy-ID übereinstimmte. Mit deaktiviertem RLS bedeutete das: Jeder, der einen Namen kannte, konnte dessen Daten lesen und schreiben.

## Entscheidung
- Einzige Anmeldemethode: Supabase Auth mit E-Mail und Passwort (Mindestlänge 10, Buchstaben + Ziffern, max. 72).
- Die Supabase-UID (`auth.uid()`) ist die einzige Benutzer-ID in Client (localStorage-Schlüssel `learn.v1:<uid>`, Sync-Queue), Datenbank (RLS) und Storage (Pfadpräfix).
- Session-Verwaltung durch supabase-js: PKCE-Flow, `persistSession`, `autoRefreshToken`; Logout lokal oder global; Passwort-Reset per E-Mail-Link (`PASSWORD_RECOVERY`).
- Anonyme Sessions werden verworfen; anonyme Anmeldung wird im Supabase-Projekt deaktiviert (Runbook).
- Keine Übernahme von Legacy-Profilen anhand des Namens. Lokale Altdaten bleiben unangetastet und sind nur als Backup exportierbar; die Zuordnung von Cloud-Daten erfolgt ausschließlich administrativ (ADR 0002).

## Konsequenzen
- Bestehende Nutzer müssen ein Konto anlegen; ihre Cloud-Daten erscheinen erst nach der administrativen Zuordnung.
- Fehlermeldungen sind generisch (kein Account-Enumeration-Leak); Rate Limits liegen bei Supabase Auth.
- Ohne konfiguriertes Supabase startet die App nicht mehr im Pseudo-Login (vorher: Local-Fallback).
