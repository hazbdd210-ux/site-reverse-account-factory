# Remote Turnstile solver over HTTP (self-hosted service)

Used when the automation runs **outside** a browser host (Cloudflare Worker,
CI, phone) and a Turnstile widget must be solved with a real browser on a
separate cheap VPS.

## Service contract

`POST /turnstile`  header `X-API-Key: <key>`  body `{"url": "...", "sitekey": "..."}`

- `url` only → generic flow (`CloudflareSolver.solve_report(url)`): navigate the
  real page, look for `cf_clearance` cookie or an `input[name=cf-turnstile-response]`.
- `url` + `sitekey` → **explicit render** flow: serve our own HTML under the
  target origin (see below), the site itself does not need to show a widget.
- Response: `{"url", "ok": bool, "token": "..."|null, "elapsed_ms", "attempts", "error"}`
- `GET /health` → `{"ok": true, "warm": true, "pool": 2}` (warm = browsers pre-launched).

Ready-to-use service: `assets/templates/turnstile_service.py` (FastAPI + sync Camoufox
+ explicit-render + `/health`, env `TS_API_KEY` / `TS_PROXY` / `TS_PORT`).

FastAPI skeleton: `ts_service.py` with a module-level `CloudflareSolver(...)`
created on startup (`pool_size=N`, `headless=False`, `proxy=TS_PROXY`), plus an
async endpoint. Pydantic body `class Req(BaseModel): url: str; sitekey: str | None = None`.

## When the generic flow cannot work

- The target is a TanStack/React app whose real page never renders a widget
  (site config `turnstileSiteKey: ""`), or attempts are issued directly to a
  JSON API from JS that calls `turnstile.execute`/explicit render.
- Symptom: solver runs 60s+, `ok:false, token:null, error:null` (no crash).
- Also symptom: every `page.goto` fails instantly (≈2s) with
  `Page.goto: <unknown error> ... waiting until "domcontentloaded"` → **proxy is
  dead**, not the site. Check the proxy first:
  `curl -x <proxy> https://api.ipify.org -w '%{http_code}'` (000 = dead/timeout).

## Explicit-render mode (the proven part)

Serve an HTML page at `origin + "/"` with `page.route(url_slash, fulfill)`
(only that exact URL), then let Turnstile render itself:

```python
HTML_TEMPLATE = """<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
</head><body><div id="cf-widget"></div><script>
window.turnstileToken = null; window.turnstileError = null; window.turnstileRendered = false;
window.onTurnstileSuccess = function(t){ window.turnstileToken = t; };
function renderTurnstile(){
  if (window.turnstile && !window.turnstileRendered){
    window.turnstileRendered = true;
    try { window.turnstile.render('#cf-widget', {sitekey: 'SITEKEY_PLACEHOLDER',
      callback: window.onTurnstileSuccess,
      'error-callback': function(c){ window.turnstileError = String(c||'unknown'); },
      'expired-callback': function(){ window.turnstileToken = null; },
      theme: 'light', size: 'normal'}); }
    catch(e){ window.turnstileRendered = false; setTimeout(renderTurnstile, 500); }
  } else if (!window.turnstile){ setTimeout(renderTurnstile, 300); }
}
window.addEventListener('load', renderTurnstile); setTimeout(renderTurnstile, 800);
</script></body></html>"""
```

Loop: poll `window.turnstileToken` every 0.6s up to 60 attempts; every 3rd
attempt (max 3 clicks) click the challenge checkbox inside the
`challenges.cloudflare.com` iframe:

```python
for frame in page.frames:
    if not frame.url.startswith("https://challenges.cloudflare.com"): continue
    el = frame.frame_element(); el.scroll_into_view_if_needed(timeout=2000)
    box = el.bounding_box()                      # {'x':40,'y':40,'width':300,'height':65}
    page.mouse.move(box['x']+20, box['y']+box['height']/2, steps=random.randint(10,25))
    page.mouse.click(box['x']+20, box['y']+box['height']/2, delay=random.randint(60,140))
```

## Pitfalls that cost hours

- **Route handler must only fulfill the main-frame document** of the target
  origin. `page.route("**/*", ...)` that fulfills *every* document hijacks the
  Turnstile iframe too → console: `Ignored message from wrong origin`, widget
  spins forever. Filter: `route.request.resource_type == "document" and
  route.request.url.startswith(origin) and route.request.frame == page.main_frame`.
- **Sync Camoufox worked, async pooled browser didn't** for the same page: the
  sync `FastTurnstileSolver` (own `Camoufox(...)` context, click loop above)
  returned a token in 15-18s; the async port inside a long-lived browser pool
  never produced a token. If your solver pool is async, run the explicit solve
  in a thread (`await asyncio.to_thread(...)`) with its own sync Camoufox.
- **Sticky proxy sid = IP**: an IP that already failed a few challenges is
  "burned" (widget shows, clicks work, no token). Change the sticky sid
  (`...-sid-<newname>-ttl-30`) to get a fresh exit IP. Verify exit IP with ipify
  through the same proxy URL before/after.
- Browser console noise is normal: `WebGPU is disabled by blocklist`, `WebGL
  context was lost`, `Blocked ... canvas data`, `Permissions Policy ...`. The
  real failures are `Ignored message from wrong origin` (route hijack) and
  `window.turnstileError` values.
- Debug print `window.turnstileToken || window.turnstileError`, and screenshot
  after ~15s: the widget showing "Verify you are human" but no token = need the
  click loop / new IP.

## Reaching the solver from Cloudflare Workers/Pages Functions

- Workers `fetch()` **only allowed ports** (443, 80, 8080, 8443, ...). `:5052`
  → Cloudflare edge answers `error code: 1003` (403, `server: cloudflare`).
- Workers `fetch()` to a **bare IP over http** also gets `error code: 1003`
  (Host = IP). Use a hostname that resolves to the VPS IP, e.g.
  `http://<a-b-c-d>.sslip.io:8080` or a real DNS name.
- Verify from the Worker: simple GET `/health` returns the JSON; if you see
  `cf-ray` + `1003`, it's the edge rejecting the URL, not your server.
- Put URL + key in secrets: `TURNSTILE_SOLVER_URL`, `TURNSTILE_API_KEY`;
  the Worker calls `POST {url}/turnstile` with
  `{"url": BASE_URL + "/", "sitekey": TURNSTILE_SITEKEY}`.
- Token portability: nanobanana3ai accepted the token from a different IP than
  the solver's egress (send-otp with `x-captcha-response: <token>` → 200).
  Same-IP matching is only guaranteed for the browser-solving site itself; test
  the Worker→solver→site chain early.

## systemd on the solver VPS

- `turnstile.service` may carry `Environment=TS_PROXY=http://...@...` inline,
  which overrides `EnvironmentFile`. A dead proxy there = every solve fails
  although ``/health`` says warm. Inspect
  `cat /proc/$(systemctl show -p MainPID --value turnstile)/environ`.
- After editing: `systemctl daemon-reload && systemctl restart turnstile`.
- Run the service under `xvfb-run -a` (headed Camoufox needs a display).
- Two services on different ports (e.g. 5052 + 5054) can coexist while
  debugging; move the final one to 8080 for Workers reachability.


## Deploy on the VPS (systemd)

```ini
[Unit]
Description=Warm Turnstile token service
After=network-online.target

[Service]
EnvironmentFile=-/root/ts.env            # TS_API_KEY=...
Environment=TS_PROXY=http://user:pass@gate-sg.ipfoxy.io:58688
Environment=TS_PORT=8080
WorkingDirectory=/opt/ts
ExecStart=/usr/bin/xvfb-run -a /opt/ts-venv/bin/python -m uvicorn ts_service:app --host 0.0.0.0 --port 8080
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Install: `pip install fastapi uvicorn pydantic camoufox[geoip]` (venv `/opt/ts-venv`).
Smoke: `curl -s -X POST http://<vps>:8080/turnstile -H 'content-type: application/json' -H 'X-API-Key: <key>' -d '{"url":"https://target.tld/","sitekey":"0x..."}'`
Expect `ok:true` with a ~500-800 char token in 12-20s.
