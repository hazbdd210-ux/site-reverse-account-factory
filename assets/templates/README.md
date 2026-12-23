# {{SITE}} Auto Accounts

Private automation for creating {{SITE}} accounts.

## Local

```bash
pip install -r requirements.txt
python -m camoufox fetch        # Camoufox browser (Turnstile solver); patchright is optional legacy
python {{site}}_auto_accounts.py -n 1 -v
```

## Bundled Turnstile service (`turnstile_service.py`)

FastAPI + sync Camoufox remote solver (see `references/turnstile-remote-solver.md`):

- `POST /turnstile` `{"url", "sitekey"?, "action"?}` + `X-API-Key` → `{ok, token, elapsed_ms, attempts, error}`.
  `sitekey` = explicit render (the HTML renders `action` from the request and writes the token into
  `<input name="cf-turnstile-response">`, read from the DOM); no `sitekey` = generic page flow.
- `POST /http_post` `{"url","headers","body"}` + `X-API-Key` → forwards a JSON POST through a fresh
  SOCKS5 exit IP (for Cloudflare Workers whose egress IP is rate-limited; host allowlist `TS_FORWARD_HOSTS`).
- `GET /health` → `{"ok":true,"warm":true,"pool":2}`.
- Env: `TS_API_KEY`, `TS_PROXY` (use `socks5h://...-sessid-<name>-ttl-30:<pass>@host:port` — ipfoxy
  `-sessid-` is sticky; a fresh `-sessid-<hex>-ttl-30` is generated per solve so the exit IP is
  stable for the solve and matches the geoip lookup), `TS_PORT=8080`, `TS_POOL=2`, `TS_FORWARD_HOSTS=app.protoface.com`.
- Run: `xvfb-run -a python -m uvicorn turnstile_service:app --host 0.0.0.0 --port 8080`
  (Workers can only reach ports 80/443/8080/8443 and need a hostname, not a bare IP).

## GitHub Actions

Workflow runs on `workflow_dispatch` and creates test accounts.
