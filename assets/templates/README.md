# {{SITE}} Auto Accounts

Private automation for creating {{SITE}} accounts.

## Local

```bash
pip install -r requirements.txt
python -m camoufox fetch        # Camoufox browser (Turnstile solver); patchright is optional legacy
python -m playwright install chromium   # optional: Vercel clearance / Playwright chat engine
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

## Vercel challenge v2 clearance (`vercel_clearance.py`)

Obtains the httpOnly `_vcrcs` cookie from a real browser (the site's own worker solves the Go WASM challenge). The script's legacy pure-Python solver is rejected live (HTTP 400/705/708) — see `references/vercel-challenge-v2.md`.

```bash
python vercel_clearance.py --url https://target.example/ --out cookies.json
# Playwright revision mismatch (expects 1260, has 1248) -> pass executable or symlink revisions:
python vercel_clearance.py --url https://target.example/ \
  --executable /path/to/ms-playwright/chromium-1248/chrome-linux64/chrome
```

Live-tested 2026-12-25 on VPS against `chat.together.ai`: `ok:true`, `_vcrcs` found in ~1 s (domain `chat.together.ai`, httpOnly/secure/sameSite=None, ~58 min expiry). Outputs cookie names only by default; `--out` writes full cookies JSON mode 0600; `--print-cookie-header` prints just the clearance cookie as `name=value`. See `references/vercel-challenge-v2.md` in the skill for the full protocol notes.

## Clerk auth client (`clerk_auth.py`)

Generic Clerk frontend-API client written from the documented protocol: `ClerkSession(app_origin, clerk_origin, cookie_file=...)` with `get_client()`, `sign_in_with_password()`, `VerificationNeeded` + `submit_email_code()`, `activate()`, `handshake()`, `session_is_active()`, `put_cookie()`, `import_cookie_header()`, and jar persistence (0600).

```bash
python clerk_auth.py --app https://target.example --clerk https://clerk.target.example --jar clerk_cookies.txt
# with credentials: CLERK_PASSWORD=... python clerk_auth.py ... --email you@example.com
```

Live-tested read-only 2026-12-25 (Termux + VPS) against `clerk.chat.together.ai`: `GET /v1/client` returned the documented key set and set `__client` / `__client_uat=0` (+ suffixed twin) / `__cf_bm` / `_cfuvid`; `handshake()` without a session returned `False`. **Sign-in/OTP/token-mint paths are code-derived and not live-tested with credentials.** Bare urllib UA got HTTP 403 — Chrome-like headers are required (already included). See `references/clerk-auth-flow.md` in the skill.

## SSE fetch hook (`sse_fetch_hook.js`)

Injected into a Playwright page to capture streaming chat responses without consuming the page's own stream:

```python
events = []
page.expose_function("__sse_emit", lambda raw: events.append(json.loads(raw)))
page.add_init_script(path="sse_fetch_hook.js")
```

It wraps `window.fetch`, matches URLs containing `/api/chat-completion` (edit `URL_INCLUDES` in the file), clones the response body, and emits `{url, type:"data", data}` for each `data:`/JSON line plus `{url, type:"end"}`. Live-tested 2026-12-25 on VPS against `chat.together.ai`: 57 events captured from a guest chat; answer reconstructed from `choices[].delta.content`. See `references/kasada-playwright-sse.md` in the skill.
