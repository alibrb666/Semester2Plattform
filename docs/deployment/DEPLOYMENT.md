# Deployment Guide – Dell-Server (Ubuntu 24.04, Docker)

> Deployments sind freigabepflichtig 🔒. Der Nexus-PostgreSQL-18-Stack wird nicht berührt: eigenes Compose-Projekt `semester2plattform`, eigene Netze, keine Datenbank im Stack (Daten liegen in Supabase Cloud).

## Architektur

```
Browser ─HTTPS─> Cloudflare ─Tunnel─> cloudflared ─> zentraler Nginx (bestehend) ─> 127.0.0.1:8080 web (nginx) ─/api/─> api (node :3001)
                 (bestehend)          (bestehend)    setzt X-Real-IP               Compose-Projekt semester2plattform      │
                                                                                                                         ├─> Supabase Auth (Token-Prüfung)
                                                                                                                         └─> Kalender-Hosts (Allowlist)
Browser ─HTTPS─> Supabase (Auth, PostgREST mit RLS, Storage)
```

Der bestehende Cloudflare Tunnel und der zentrale Nginx Reverse Proxy bleiben, wie sie sind. Dieses Projekt veröffentlicht nur `127.0.0.1:8080`. Der zentrale Nginx bekommt dafür einen zusätzlichen Server-Block (unten). Das mitgelieferte `cloudflared`-Profil ist nur für Hosts **ohne** zentralen Proxy gedacht und wird auf dem Dell nicht verwendet.

## Voraussetzungen
- Docker Engine + Compose v2, `git`, `curl`.
- Supabase-Projekt gemäß Runbook Phase 1 konfiguriert und Migrationen aus Phase 2 angewendet.
- Bestehender Cloudflare Tunnel und zentraler Nginx Reverse Proxy auf dem Dell (werden nur um einen Hostnamen bzw. Server-Block ergänzt, siehe unten).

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

### Einbindung in den zentralen Nginx und den bestehenden Cloudflare Tunnel 🔒
Das sind Änderungen an der laufenden Dell-Infrastruktur und nur mit Freigabe zulässig. Ablauf:

1. **Cloudflare Zero Trust → Tunnel (bestehend) → Public Hostname** `<domain>` zeigt auf den **zentralen Nginx**, so wie die übrigen Anwendungen. Nicht direkt auf diesen Stack.
2. **Zentraler Nginx:** neuer Server-Block, Vorlage:
   ```nginx
   # Vorlage – Pfade/Includes an die bestehende Konfiguration anpassen
   server {
     listen 80;                                    # bzw. wie die übrigen Tunnel-Backends
     server_name <domain>;

     # Nur cloudflared darf die echte Client-IP liefern (Adresse von cloudflared aus Sicht dieses Nginx)
     set_real_ip_from <cloudflared-adresse>/32;
     real_ip_header CF-Connecting-IP;
     real_ip_recursive off;

     location / {
       proxy_pass http://127.0.0.1:8080;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
       proxy_set_header X-Real-IP $remote_addr;           # ÜBERSCHREIBEN, nie vom Client durchreichen
       proxy_set_header X-Forwarded-For $remote_addr;     # nicht anhängen ($proxy_add_x_forwarded_for)
       proxy_set_header X-Forwarded-Proto https;
       proxy_set_header CF-Connecting-IP "";              # wird im Stack nicht ausgewertet
       client_max_body_size 64k;
       proxy_read_timeout 30s;
       proxy_buffering on;
       proxy_cache off;                                    # /api/ darf nie gecacht werden
     }
   }
   ```
   Security-Header und CSP setzt der Stack selbst. Der zentrale Nginx sollte sie **nicht** doppelt setzen; `add_header` dort würde sonst zu zwei CSP-Headern führen.
3. **Supabase → URL Configuration:** Site URL und Redirect URLs auf `https://<domain>` (Runbook Phase 1).
4. **Prüfen**, siehe „Client-IP / Trusted Proxy“.

### CSP scharf schalten
Start mit `CSP_HEADER=Content-Security-Policy-Report-Only`. Im Browser (DevTools → Console) Login, Dashboard, Stundenplan inkl. ICS-Sync, Statistik, PDF-Vorschau durchklicken. Wenn keine CSP-Verstöße gemeldet werden: `.env` → `CSP_HEADER=Content-Security-Policy`, `docker compose up -d`.

## Client-IP / Trusted Proxy

Die Client-IP wird für die Rate Limits in Nginx und API verwendet, außerdem für die Logs. Gefälschte Header dürfen sie nicht beeinflussen.

- Der Web-Container übernimmt `X-Real-IP` (bzw. `REAL_IP_HEADER`) **nur** von den Adressen in `TRUSTED_PROXIES`. Ein Startskript (`deploy/nginx/05-real-ip.sh`) prüft jede Angabe. Ungültige Adressen, Bereiche breiter als `/28` (IPv4) bzw. `/120` (IPv6) und unbekannte Header verhindern den Start. Leer bedeutet: niemandem vertrauen.
- **Standard:** `172.31.254.1,172.31.254.17`, das sind die Gateways der beiden Projektnetze. Unter diesen Adressen kommen Verbindungen vom Docker-Host an, also vom zentralen Nginx auf dem Host. Andere Container können den nur an `127.0.0.1` gebundenen Port nicht erreichen.
- **Läuft der zentrale Nginx selbst in einem Container,** erreicht er `127.0.0.1` des Hosts nicht. Möglichkeiten:
  - (a) `WEB_BIND` auf die Gateway-Adresse seines Docker-Netzes setzen und den Port per Firewall nur für dieses Netz freigeben.
  - (b) Den zentralen Nginx zusätzlich an das Netz `semester2plattform_edge` anschließen und `proxy_pass http://<web-container-ip>:8080` verwenden.

  In beiden Fällen gehört nur dessen einzelne Adresse (`/32`) in `TRUSTED_PROXIES`.
- **Subnetze:** `EDGE_SUBNET` und `APP_SUBNET` müssen pro Compose-Projekt eindeutig sein. Produktion, Staging und Smoke-Test verwenden verschiedene `/28`-Bereiche in `172.31.254.0/24`. Vor dem ersten Start auf dem Dell prüfen, dass keiner davon belegt ist:
  `docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}'`
- **Verifikation nach Inbetriebnahme:** Eine Seite über `https://<domain>` aufrufen, dann `docker compose logs --tail 5 web`. Die erste Spalte muss die **öffentliche IP des Aufrufers** zeigen.
  - Steht dort eine `172.31.254.x`-Adresse, vertraut der Stack dem Proxy nicht. Das ist sicher, aber alle Nutzer teilen sich dann ein Rate Limit. In diesem Fall die angezeigte Adresse als `/32` in `TRUSTED_PROXIES` eintragen.
  - Steht dort die IP von cloudflared, fehlt im zentralen Nginx `set_real_ip_from` für cloudflared.
- Der Docker-Smoke-Test prüft:
  - Der vertrauenswürdige Pfad übernimmt die IP.
  - Ein nicht vertrauenswürdiger Absender kann sie nicht fälschen.
  - `CF-Connecting-IP` wird ignoriert.
  - Ein zu breiter Bereich verhindert den Start.

## Staging (isoliert, ohne Produktionsdaten)

Staging läuft vollständig lokal auf dem Dell: eigener Supabase-Stack (Supabase CLI, PostgreSQL 17, Auth, PostgREST, Storage, Mailpit) und eigene App-Container. Es werden **keine** produktiven Supabase-Zugangsdaten verwendet, und es gibt keine Verbindung zum Supabase-Cloud-Projekt. Die Nexus-PostgreSQL-Instanz wird nicht verwendet.

| | Produktion | Staging |
|---|---|---|
| Compose-Projekt | `semester2plattform` | `semester2plattform-staging` |
| Supabase | Cloud-Projekt | lokal, Projekt-ID `s2p-staging`, Ports `55321` (API), `55322` (DB), `55324` (Mailpit) |
| Web | `127.0.0.1:8080` | `127.0.0.1:8081` |
| Subnetze | `172.31.254.0/28`, `.16/28` | `172.31.254.64/28`, `.80/28` |
| Daten | echt | Testdaten |

```bash
# Voraussetzungen: Docker Engine + Compose v2, Node.js >= 22 (Supabase CLI 3.7.0 läuft über npx)
scripts/staging/staging.sh all        # Supabase starten, Schema + Migrationen, .env.staging erzeugen, App starten
# Zugriff vom eigenen Rechner per SSH-Tunnel, nicht über Cloudflare:
ssh -L 8081:127.0.0.1:8081 -L 55321:127.0.0.1:55321 -L 55324:127.0.0.1:55324 <dell>
#   App:     http://127.0.0.1:8081   (Bestätigungs-/Reset-Mails: http://127.0.0.1:55324)
scripts/staging/staging.sh down       # App stoppen
scripts/staging/staging.sh destroy    # App + lokalen Supabase-Stack inkl. Daten entfernen
```

- `deploy/staging/.env.staging` wird aus `supabase status` des **lokalen** Stacks erzeugt und ist in `.gitignore`.
- Vor jedem Start prüft `staging.sh`:
  - keine `*.supabase.co`-URL
  - kein `service_role`- oder `sb_secret_`-Key
  - kein Stack, der wiederhergestellte Produktionsdaten enthält
- Das Schema entsteht wie in Produktion: rekonstruiertes Basisschema (Vorfall-Zustand), dann `20260519_materials_storage_bucket.sql`, dann alle `20261217*`-Migrationen.
- Nach dem Start prüfen, an welche Adressen die Supabase-CLI die Ports bindet: `ss -tlnp | grep 553`. Sind sie für das LAN erreichbar, per Firewall auf `127.0.0.1` beschränken. Staging enthält nur Testdaten, soll aber nicht öffentlich sein.
- In der CI läuft derselbe Ablauf im Job `staging-e2e`, mit `tests/e2e/staging.e2e.test.js` und der Wiederherstellungsprobe.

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
