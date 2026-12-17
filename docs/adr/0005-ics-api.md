# ADR 0005 – ICS-Abruf über eigene, gehärtete API

Status: angenommen · 2026-12-17

## Kontext
Browser können die meisten Kalender-Feeds wegen CORS nicht direkt laden. Bisher: Vite-Dev-Proxy (offenes SSRF, nur lokal vorhanden) und in Produktion öffentliche CORS-Proxys, an die private Kalender-URLs (mit Zugriffstoken) übergeben wurden.

## Entscheidung
Eigener Node-Dienst ohne Laufzeitabhängigkeiten (`server/`), getrennt von Vite:
- `POST /api/ics` mit JSON `{url}` – URL nie im Query-String (Logs), Logs nur Host/Status/Dauer.
- Authentifizierung: Supabase-Access-Token, geprüft über `GET /auth/v1/user` (funktioniert mit symmetrischen und asymmetrischen Signaturschlüsseln, berücksichtigt widerrufene Sessions, kein JWT-Secret auf dem Server), kurz gecacht.
- Rate Limits pro Nutzer und IP (App + nginx `limit_req`), Nebenläufigkeitsgrenze.
- Host-Allowlist (`ICS_ALLOWED_HOSTS`), nur `https`, Port 443, keine Credentials, keine IP-Literale.
- Alle DNS-Antworten müssen öffentliche Unicast-Adressen sein; Verbindung wird auf die geprüfte Adresse gepinnt (DNS-Rebinding), TLS prüft weiterhin gegen den Hostnamen.
- Redirects manuell, max. 3, jede Station erneut vollständig geprüft.
- Timeouts (Connect 5 s, gesamt 10 s), 5 MB Limit, iCalendar-Prüfung, generische Fehlercodes.
- Manueller `.ics`-Import bleibt als Alternative.

## Konsequenzen
Kalenderanbieter außerhalb der Allowlist müssen bewusst freigegeben werden. Die ICS-URL liegt weiterhin in `profiles.settings` (RLS-geschützt) – siehe Restrisiken.
