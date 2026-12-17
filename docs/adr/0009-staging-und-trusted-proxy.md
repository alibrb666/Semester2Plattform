# ADR 0009 – Staging auf lokalem Supabase-Stack, Trusted Proxy hinter zentralem Nginx

Status: angenommen · 2026-12-18

## Staging
**Kontext:** Die Tests liefen gegen PGlite mit Supabase-Stub (R10). Eine Staging-Umgebung darf keine produktiven Supabase-Zugangsdaten verwenden und muss eine isolierte Testdatenbank nutzen.

**Entscheidung:** Staging verwendet einen lokalen Supabase-Stack aus der Supabase CLI (gepinnt auf 3.7.0, Projekt `s2p-staging`, eigene Ports, eigenes Docker-Netz). Er bringt echtes GoTrue, PostgREST, Storage und PostgreSQL 17 mit. Es gibt kein zweites Cloud-Projekt. Das Schema entsteht wie in Produktion: rekonstruierter Vorfall-Zustand, danach die versionierten Migrationen. `staging.sh` verweigert gehostete Supabase-URLs, privilegierte Keys und Stacks mit wiederhergestellten Produktionsdaten.

Derselbe Stack dient der Wiederherstellungsprobe inklusive Auth. In der CI läuft sie mit synthetischen Daten, auf dem Dell nach Freigabe mit einem Produktionsdump.

**Verworfen:**
- Ein zweites Supabase-Cloud-Projekt: zusätzliche Zugangsdaten, Kosten, Verwechslungsgefahr mit Produktion.
- Die Nexus-PostgreSQL-Instanz: darf nicht verändert werden, und ihr fehlen Auth, PostgREST und Storage.

## Trusted Proxy
**Kontext:** Nginx vertraute `CF-Connecting-IP` aus `172.16.0.0/12` (R19). Auf dem Dell sitzen ein bestehender Cloudflare Tunnel und ein zentraler Nginx vor dem Stack.

**Entscheidung:**
- Der zentrale Nginx ermittelt die Client-IP aus `CF-Connecting-IP`, vertraut dabei nur cloudflared und **überschreibt** `X-Real-IP`.
- Der Stack übernimmt `X-Real-IP` nur von explizit gelisteten Einzeladressen. Ein Startskript lehnt Bereiche breiter als `/28` bzw. `/120` ab.
- Standard sind die beiden Netz-Gateways, also der Host. Feste Subnetze pro Compose-Projekt machen diese Adressen vorhersagbar.

**Konsequenz:** Ist die Proxy-Adresse falsch konfiguriert, fällt der Stack sicher auf die Peer-Adresse zurück. Dann teilen sich alle Clients ein Rate Limit, die Logs zeigen das, und DEPLOYMENT.md beschreibt die Korrektur.
