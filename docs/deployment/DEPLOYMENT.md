# Deployment Guide – Dell-Server (Ubuntu 24.04, Docker)

> Deployments sind freigabepflichtig 🔒. Der Nexus-PostgreSQL-18-Stack wird nicht berührt: eigenes Compose-Projekt `semester2plattform`, eigene Netze, keine Datenbank im Stack (Daten liegen in Supabase Cloud).

## Architektur

```
Browser ──HTTPS──> Cloudflare ──Tunnel──> cloudflared ──> web (nginx :8080) ──/api/──> api (node :3001) ──> Supabase Auth (Token-Prüfung)
                                                              │                                  └──> Kalender-Hosts (Allowlist)
                                                              └── statische Dateien (Vite-Build)
Browser ──HTTPS──> Supabase (Auth, PostgREST mit RLS, Storage)
```

## Voraussetzungen
- Docker Engine + Compose v2, `git`, `curl`.
- Supabase-Projekt gemäß Runbook Phase 1 konfiguriert und Migrationen aus Phase 2 angewendet.
- Cloudflare-Zero-Trust-Tunnel mit Token.

## Erstinstallation

```bash
sudo mkdir -p /opt/semester2plattform && sudo chown $USER /opt/semester2plattform
git clone https://github.com/alibrb666/Semester2Plattform.git /opt/semester2plattform
cd /opt/semester2plattform && git checkout <freigegebener Commit/Tag>
cp .env.example .env && chmod 600 .env && $EDITOR .env      # Werte eintragen, NIE committen
scripts/docker-smoke-test.sh                                # isolierter Testlauf, räumt sich selbst auf
APP_VERSION=$(git rev-parse --short HEAD) docker compose up -d --build --wait
docker compose ps                                          # web + api: healthy
curl -fsS http://127.0.0.1:8080/healthz
```

### Cloudflare Tunnel
1. Zero Trust → Networks → Tunnels → Tunnel anlegen, Token in `.env` (`CLOUDFLARE_TUNNEL_TOKEN`).
2. Public Hostname: `<domain>` → Service `http://web:8080`.
3. `docker compose --profile tunnel up -d --wait`
4. Domain in Supabase → URL Configuration (Site URL + Redirect URLs) eintragen.

### CSP scharf schalten
Start mit `CSP_HEADER=Content-Security-Policy-Report-Only`. Im Browser (DevTools → Console) Login, Dashboard, Stundenplan inkl. ICS-Sync, Statistik, PDF-Vorschau durchklicken. Wenn keine CSP-Verstöße gemeldet werden: `.env` → `CSP_HEADER=Content-Security-Policy`, `docker compose up -d`.

## Update

```bash
cd /opt/semester2plattform && git fetch && git checkout <neuer Tag>
scripts/docker-smoke-test.sh
APP_VERSION=$(git rev-parse --short HEAD) docker compose up -d --build --wait
```

## Rollback
```bash
git checkout <vorheriger Tag>
APP_VERSION=$(git rev-parse --short HEAD) docker compose up -d --build --wait
```
(Images bleiben pro `APP_VERSION` lokal erhalten; `docker image ls semester2plattform-*`.)

## Betrieb
- Logs: `docker compose logs -f web api`. Access-Logs enthalten keine Query-Strings; die API loggt nur Host, Status, Dauer und einen gekürzten Hash der Nutzer-ID.
- Healthchecks: Docker-intern (`/healthz` beider Container); extern z. B. Uptime-Monitor auf `https://<domain>/healthz`.
- Ressourcen: je Container 128 MB Limit.
- Sicherheitsupdates: Base-Images regelmäßig neu bauen (`docker compose build --pull`), `npm audit` in CI.

## Lokale Entwicklung
```bash
npm ci
cp .env.example .env.local    # VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY eines Entwicklungsprojekts
npm run api &                 # ICS-API auf :3001 (liest SUPABASE_URL/SUPABASE_ANON_KEY oder VITE_*)
npm run dev                   # Vite proxyt /api an :3001
npm test                      # Unit-, API-, DB-Tests (PGlite, kein Docker nötig)
```

## Konfiguration (`.env`)
Siehe `.env.example`. Wichtig: **kein** `service_role`/`sb_secret_`-Key – das Frontend verweigert den Start mit einem privilegierten Key, die API braucht keinen.
