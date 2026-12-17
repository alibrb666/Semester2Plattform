# ADR 0002 – Identitätsmigration nur über administrative Zuordnung

Status: angenommen · 2026-12-17

## Kontext
99 abhängige Datensätze gehören zu 7 Legacy-Profilen (ohne Auth-Konto), 4 anonymen Auth-Konten und 2 unbekannten Eigentümer-IDs. Frühere Bereinigungen (`_archive/20260519_*`) haben Eigentum nach Namen bzw. Heuristik erraten und ohne Archiv gelöscht.

## Entscheidung
- Privates Schema `migration_admin` (nicht über die Data API erreichbar).
- `identity_map(legacy_id → target_user_id)` mit Pflichtfeldern `decided_by` und `decision_note`: Jede Übertragung beruht auf einer dokumentierten menschlichen Entscheidung. Keine Zuordnung nach Anzahl der Datensätze, Namen oder Heuristik.
- `apply_identity_migration()` – standardmäßig **Dry Run**, der exakt denselben Codepfad ausführt und zurückrollt; transaktional; Advisory-Lock; zeilengenaues Änderungsprotokoll (`row_changes`) inkl. vollständiger Vorher-/Nachher-Zeilen; idempotent (zweiter Aufruf = No-Op).
- Ziel muss ein nicht-anonymes Auth-Konto sein; echte Konten können nie Quelle sein.
- Konflikte (Fach-ID/Slug existiert, Zielprofil hat Einstellungen) führen zum Abbruch, außer es wird explizit `take_legacy` oder `keep_target` gewählt.
- JSONB-Einstellungen werden unverändert übernommen; das Legacy-Profil wird archiviert (nicht verloren).
- Deterministische Subject-IDs (`24 Hex der Owner-ID + 8 Hex FNV(slug)`) werden für den neuen Eigentümer neu berechnet, damit Client-Upserts keine Duplikate erzeugen.
- `revert_run()` stellt den Ausgangszustand exakt wieder her und verweigert, wenn Daten nach der Migration verändert wurden (außer `p_force`).
- Nicht zuordenbare Eigentümer: `quarantine_owner()` (explizit pro Eigentümer, Begründung Pflicht, Dry Run Standard) verschiebt Zeilen vollständig nach `migration_admin.quarantine`; `restore_quarantine()` stellt wieder her oder ordnet einem identifizierten Konto zu.
- Keine automatische Löschung vermeintlicher Testkonten.

## Konsequenzen
Mehr manueller Aufwand, dafür nachvollziehbar und reversibel bis zur Integritätsvalidierung (ADR 0003).
