# ADR 0003 – Referenzielle Integrität

Status: angenommen · 2026-12-17

## Entscheidung
- `profiles.id → auth.users(id) ON DELETE CASCADE`
- `subjects|sessions|todos|error_log|mocks|weekly_reviews.user_id → profiles(id) ON DELETE CASCADE`, `user_id NOT NULL`
- `UNIQUE (subjects.user_id, subjects.slug)`
- `ai_chat_messages.user_id → auth.users` existiert bereits.
- `sessions/todos/… .subject_id` bleibt eine **weiche** Referenz auf den Slug: Beim Löschen eines Fachs wird es in `profiles.settings.__appData.archivedSubjects` archiviert, seine Sessions bleiben erhalten (Commit 87ed809). Ein FK würde dieses Produktverhalten brechen.
- Die Constraints werden erst durch `migration_admin.validate_integrity(false)` angelegt, und nur bei null Verstößen. NOT-VALID-Constraints vorab würden Reverts und Quarantäne-Wiederherstellungen blockieren, weil sie für neu eingefügte Zeilen bereits gelten.

## Konsequenzen
- Bis zur Validierung schützen RLS und der Wegfall von Client-INSERTs auf `profiles` die Eigentümerschaft.
- Die Validierung ist der „Point of no Return“ für Reverts von Legacy-Zuordnungen.
- Löschen eines Auth-Kontos löscht dessen Anwendungsdaten (DSGVO-konform, bewusst).
