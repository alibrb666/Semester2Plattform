# Archivierte Migrationen – NICHT AUSFÜHREN

Diese beiden Skripte vom 2026-05-19 löschen Profile und Anwendungsdaten anhand von
Benutzernamen bzw. einer Heuristik („Ali-Profil mit Fach 'Grundlagen IT' behalten“).
Sie raten Eigentümerschaft und löschen ohne Archiv. Das widerspricht ADR 0002.

Sie bleiben nur zur Nachvollziehbarkeit der Historie erhalten und liegen bewusst
außerhalb von `supabase/migrations/`, damit kein Tool sie erneut anwendet.
