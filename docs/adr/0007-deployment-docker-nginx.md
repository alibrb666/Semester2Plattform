# ADR 0007 – Deployment mit Docker, Nginx und Cloudflare Tunnel

Status: angenommen · 2026-12-17

- Web: Multi-Stage-Build (`node:22-alpine`, `npm ci`, `vite build`, keine Source Maps) → `nginxinc/nginx-unprivileged:1.30-alpine` (nur statische Dateien, kein Vite-Server).
- API: eigener Container, nicht veröffentlicht, nur über nginx `/api/` erreichbar.
- Compose: eigenes Projekt/Netze (keine Berührung mit dem Nexus-PostgreSQL-Stack), Read-only-Root-FS, `cap_drop: ALL`, `no-new-privileges`, Healthchecks, Speicherlimits, Port nur auf `127.0.0.1`.
- Öffentlich über Cloudflare Tunnel (`cloudflared`-Profil); keine offenen Ports am Server.
- Kein Vercel mehr nötig; die Datenbank bleibt Supabase Cloud.
- CSP startet als `Report-Only` und wird nach dem Browser-Smoke-Test über `CSP_HEADER=Content-Security-Policy` scharf geschaltet.
