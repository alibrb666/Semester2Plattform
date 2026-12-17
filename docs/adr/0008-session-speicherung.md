# ADR 0008 – Session-Speicherung im Browser

Status: angenommen · 2026-12-17

supabase-js speichert Access-/Refresh-Token in `localStorage`. Alternativen (HttpOnly-Cookies via eigenem Backend/SSR) würden eine serverseitige Session-Schicht für eine sonst statische App erfordern. Entscheidung: localStorage beibehalten, PKCE-Flow, kurze Access-Token-Laufzeit (Supabase-Standard 1 h) und das XSS-Risiko konsequent reduzieren (zentrales Escaping, Text-only-Modal/Toast, URL-/Farb-/ID-Validierung, CSP ohne Inline-Skripte, SRI). Das Restrisiko „XSS ⇒ Token-Diebstahl“ ist im Restrisiko-Register geführt.
