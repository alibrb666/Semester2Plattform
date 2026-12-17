# ADR 0006 – Lernassistent im Browser

Status: angenommen · 2026-12-17

Zwei regelbasierte Implementierungen (Vite-Dev-Plugin, Vercel-Funktion `api/ai/ask.js`) wichen voneinander ab und erhielten bei jeder Frage Einstellungen, Materialien und das Fehlerbuch inkl. PDF-`dataUrl`s per POST. Da kein LLM beteiligt ist, läuft die Logik jetzt als reines ES-Modul `js/assistant/rules.js` im Browser; es werden keine Lerndaten übertragen. Basis ist die vollständigere Vercel-Variante; die Ausgaben wurden vor dem Entfernen für 15 repräsentative Fragen als identisch verifiziert. Hinweis: Die Ansicht `materials` ist seit `ba06859` nicht geroutet; die Re-Aktivierung ist eine Produktentscheidung.
