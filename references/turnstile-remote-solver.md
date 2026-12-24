# Remote Turnstile solver over HTTP (self-hosted service)

Used when the automation runs **outside** a browser host (Cloudflare Worker,
CI, phone) and a Turnstile widget must be solved with a real browser on a
separate cheap VPS.

## Service contract

`POST /turnstile`  header `X-API-Key: <key>`  body `{"url": "...", "sitekey": "...", "action": "signup"?}`

- `url` only → generic flow (`CloudflareSolver.solve_report(url)`): navigate the
  real page, look for `cf_clearance` cookie or an `input[name=cf-turnstile-response]`.
- `url` + `sitekey` → **explicit render** flow: serve our own HTML under the
  target origin (see below), the site itself does not need to show a widget.
- optional `action` → passed to `turnstile.render({sitekey, action})` in our HTML.
  It MUST match the action the real page uses (see "action" section below).
- Response: `{"url", "ok": bool, "token": "..."|null, "elapsed_ms", "attempts", "error"}`
- `POST /http_post` `{"url","headers","body"}` → forwards a JSON POST through a fresh
  socks5 exit IP (for Workers; see "/http_post" section below).
- `GET /health` → `{"ok": true, "warm": true, "pool": 2}` (warm = browsers pre-launched).

Ready-to-use service: `assets/templates/turnstile_service.py` (FastAPI + sync Camoufox
+ explicit-render + `/health` + `/http_post`, env `TS_API_KEY` / `TS_PROXY` / `TS_PORT` /
`TS_POOL` / `TS_FORWARD_HOSTS`).

The real service contract (the template implements all of it):
- Pydantic body `class Req(BaseModel): url: str; sitekey: str | None = None; action: str | None = None`.
- Startup builds `CloudflareSolver(challenge_type="turnstile", headless=False, proxy=PROXY,
  pool_size=POOL, sleep_time=1, timeout=90)` and **must call `await solver._ensure_pool()`**
  (the solver only starts its pool in `__aenter__`; without it every generic solve raises
  `BrowserPool is not started; use 'async with BrowserPool(...)'`). If `main.py` is yours,
  add `canvas_noise=False` in `_browser_kwargs` too (LeakWarning bot tell).
- Explicit mode runs the sync Camoufox solver in a thread (`asyncio.to_thread`), tries 2 times,
  and passes `action` into the HTML template.
- `TS_PROXY` is **optional**. When set it should be a SOCKS5 URL with an ipfoxy-style **sticky** `-sessid-<name>-ttl-30`
  username (ipfoxy: `-sessid-` pins the exit IP for the TTL; `-sid-` rotates on every request —
  tested 2026-12-23). The service generates a fresh `-sessid-<hex>-ttl-30` per solve, so the
  exit IP is stable for that solve; it fetches the exit IP via ipify through the same proxy for
  `geoip=<ip>` and sets `canvas_noise=False`. When `TS_PROXY` is unset/empty, everything runs
  direct from the VPS IP (no proxy, no geoip) — this is the current production setup while
  ipfoxy/op.wtf are down (2026-12-24).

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
window.onTurnstileSuccess = function(t){
  window.turnstileToken = t;
  var inp = document.querySelector('[name=cf-turnstile-response]');
  if (!inp) { inp = document.createElement('input'); inp.type = 'hidden';
              inp.name = 'cf-turnstile-response'; document.body.appendChild(inp); }
  inp.value = t;                       // DOM is shared across worlds -> readable from page.evaluate
};
function renderTurnstile(){
  if (window.turnstile && !window.turnstileRendered){
    window.turnstileRendered = true;
    try { window.turnstile.render('#cf-widget', {sitekey: 'SITEKEY_PLACEHOLDER',
      ACTION_LINE                     // replaced with: action: "signup",   (match the real page!)
      callback: window.onTurnstileSuccess,
      'error-callback': function(c){ window.turnstileError = String(c||'unknown'); },
      'expired-callback': function(){ window.turnstileToken = null; },
      theme: 'light', size: 'normal'}); }
    catch(e){ window.turnstileRendered = false; setTimeout(renderTurnstile, 500); }
  } else if (!window.turnstile){ setTimeout(renderTurnstile, 300); }
}
window.addEventListener('load', renderTurnstile); setTimeout(renderTurnstile, 800);
</script></body></html>"""
# html = HTML_TEMPLATE.replace("SITEKEY_PLACEHOLDER", sitekey)
# html = html.replace("ACTION_LINE", ('action: %s,' % json.dumps(action)) if action else "")
```

Loop: read the DOM input (NOT `window.turnstileToken` — isolated world!) every 0.6s
up to 60 attempts:
`page.evaluate("() => document.querySelector('input[name=cf-turnstile-response]')?.value || ''")`;
every 3rd attempt (max 3 clicks) click the challenge checkbox inside the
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
- **Sticky proxy session = IP**: an IP that already failed a few challenges is
  "burned" (widget shows, clicks work, no token). On ipfoxy the sticky form is
  `...-sessid-<newname>-ttl-30` (same name → same exit IP for the TTL); `...-sid-<name>`
  rotates on every request instead (tested 2026-12-23: 3 requests with one `-sid-` gave
  3 different IPs; one `-sessid-` gave the same IP 3×). Change the `-sessid-` name to get
  a fresh exit IP. Verify exit IP with ipify through the same proxy URL before/after.
- Browser console noise is normal: `WebGPU is disabled by blocklist`, `WebGL
  context was lost`, `Blocked ... canvas data`, `Permissions Policy ...`. The
  real failures are `Ignored message from wrong origin` (route hijack) and
  `window.turnstileError` values.
- **Camoufox `page.evaluate` runs in an ISOLATED world**: page JS globals
  (`window.turnstileToken`, custom `window.turnstileEvents`) are undefined there,
  even after the widget shows green "Success!" for minutes. The DOM is shared, so
  the explicit-render callback must write the token into an
  `<input name="cf-turnstile-response">` element and you read it with
  `page.evaluate("() => document.querySelector('input[name=cf-turnstile-response]')?.value || ''")`
  (or `page.evaluate("mw: () => window.turnstileToken")` — Camoufox main-world prefix).
  Symptom of this bug: screenshot shows "Success!" but every poll returns ''.
  Always screenshot at the end of a failed solve — if it shows Success, the token
  was there and the read path is wrong.

## Turnstile error 600010 ("bot behavior detected") — LeakWarning fixes

Cloudflare error `600*` = generic challenge failure / bot behavior detected
(handled by the widget `error-callback`; console shows `[Cloudflare Turnstile] Error: 600010.`).
The widget clicks → "Verifying..." → resets to unchecked. Even Cloudflare's
always-pass test sitekey `3x00000000000000000000FF` fails → environment, not site.
Camoufox prints LeakWarnings for each tell; fix them all:

| LeakWarning | Fix |
|---|---|
| `no system FFmpeg (libavcodec) … Windows Firefox never does` | `apt-get install -y libavcodec62` (Ubuntu 26.04 name; `libavcodec60` on older) |
| `An HTTP proxy carries no UDP … Use a SOCKS5 proxy` | proxy `{"server": "socks5://host:port", "username": …, "password": …}` (op.wtf/ipfoxy same port speak socks5; same sid = same exit IP) |
| `you are using a proxy … pass geoip=True` | Camoufox `geoip="<exit ip>"` (get IP first: `curl -x socks5h://… https://api.ipify.org`; `geoip=True` does ipecho.net lookup which times out → InvalidIP) |
| `Canvas and WebGL readback return random data` | `canvas_noise=False` |
| (`Disabling Cross-Origin-Opener-Policy … can potentially be detected`) | `disable_coop=True` is optional; was not required |

Also: per-solve fresh sticky `-sessid-<hex>-ttl-30` (burnt IPs never emit a token) and the
isolated-world token read above. After these, token came in ~6.5 s (len ~688).
The LeakWarning text is in `camoucore/camoucat/warnings.yml` inside the venv —
read it when a new warning appears.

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
  `{"url": BASE_URL + "/signup", "sitekey": TURNSTILE_SITEKEY, "action": "signup"}` (send the
  widget `action` the site uses; omit it only when the site's widget has none).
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
# Secrets live here (chmod 600): TS_API_KEY=..., [TS_PROXY=socks5h://user:pass@gate.ipfoxy.io:58688],
# TS_PORT=8080, TS_POOL=2, TS_FORWARD_HOSTS=app.protoface.com
# TS_PROXY is optional: leave it unset/empty for direct VPS IP (2026-12-24 setup, ipfoxy down).
# Do NOT put TS_PROXY inline: an inline Environment= overrides EnvironmentFile.
EnvironmentFile=/root/ts.env
WorkingDirectory=/opt/ts
ExecStart=/bin/sh -c 'exec /usr/bin/xvfb-run -a /opt/ts-venv/bin/python -m uvicorn ts_service:app --host 0.0.0.0 --port ${TS_PORT:-8080}'
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

(Full files: `assets/templates/turnstile.service`, `ts.env.example`, `turnstile_service.py`,
`requirements.txt`; same set in the standalone `turnstile-solver` repo.)

Install: `apt-get install -y xvfb curl libavcodec62` (libavcodec60 on older Ubuntu), venv
`/opt/ts-venv`, `pip install -r requirements.txt` (camoufox[geoip], playwright, browserforge,
fastapi, uvicorn, pydantic), `python -m camoufox fetch`.
Smoke: `curl -s -X POST http://<vps>:8080/turnstile -H 'content-type: application/json' -H 'X-API-Key: <key>' -d '{"url":"https://target.tld/signup","sitekey":"0x...","action":"signup"}'`
Expect `ok:true` with a ~500-800 char token in 12-20s. If the site's widget has no explicit action,
omit `action` (or send `""`). Health: `curl http://<vps>:8080/health` → `{"ok":true,"warm":true}`.
When the token is rejected though `ok:true`, check the widget `action` first (see below).

## Explicit render must match the widget's `action` (+ options) — protoface 2026-12-23

Symptom: the solver returns a token (17s) but the site rejects it:
`{"error":"Please complete the signup verification and try again.","code":"challenge_failed"}`.

Cause: the real page calls `turnstile.render(el, {sitekey, action: o, ...})` with a
non-default `action` (protoface signup: `action: "signup"`, found in the signup bundle
`4503-*.js`: `function(e){let{siteKey:t,...,action:o="signup"}=e ... turnstile.render(c.current,{sitekey:t,action:o,...})}`).
Cloudflare's siteverify returns the `action` and the site checks it; a token solved
without the action is invalid.

Fix: add `action` to the solver request and inject it in the explicit HTML:
```json
{"url": "https://app.protoface.com/signup", "sitekey": "0x4AAAAAAEOWhL3JrAJGdgpI", "action": "signup"}
```
```python
html = html.replace("ACTION_LINE", ("action: %s," % json.dumps(action)) if action else "")
```
How to find the action: grep the site's JS chunks for `turnstile.render` / `action:` near
`sitekey`; or download the signup chunk and read the component props.

Also send the same extra fields the real form sends (from the same bundle) — some sites
validate them: protoface register body is
`{email, password, legalAccepted:true, displayedTermsVersion:"2026-12-04", eventId:<uuid>, turnstileToken}`
(success response is `{"confirmed":false}`, not `{ok:true}`).

## Generic flow: pool startup, React-state tokens, canvas_noise

- `BrowserPool is not started; use 'async with BrowserPool(...)'`: `CloudflareSolver`
  (main.py) starts its pool only in `__aenter__`/`_ensure_pool()`. Calling
  `solver.solve_report(url)` on a solver created in startup without entering it raises
  this on every request. Fix: `await solver._ensure_pool()` in the FastAPI startup
  (and again before `solve_report` if `solver.pool is None`).
- `_browser_kwargs` in main.py should pass `canvas_noise=False` (otherwise LeakWarning
  bot tells; the pool launch code drops unknown keys if the constructor has no `**kwargs`).
- Generic flow cannot read a token that the site keeps in React state: protoface's
  signup page uses `turnstile.render(el, {callback: onTokenChange})` and never writes
  `input[name=cf-turnstile-response]` into the DOM → `CloudflareSolver._check_token`
  never finds a token (generic solve times out at 90s even with a good proxy).
  Use explicit render (+ the right action) for such sites.

## Proxy health: op.wtf can go down — check before blaming the solver

2026-12-23: every explicit attempt took 150s+ and returned no token; generic timed out.
Root cause was the proxy in `TS_PROXY` (`proxy.op.wtf:58996`): `curl -x socks5h://...ipify`
and `challenges.cloudflare.com` both timed out. ipfoxy worked fine and the solve returned
a token in 14-17s again.

Health check from the VPS:
```bash
curl -s -m 12 -x "socks5h://USER-sessid-dummy-ttl-30:PASS@gate-sg.ipfoxy.io:58688" https://api.ipify.org
curl -s -m 15 -o /dev/null -w '%{http_code} %{time_total}s\n' -x "socks5h://..." https://challenges.cloudflare.com/turnstile/v0/api.js
```
ipfoxy socks5 accepts the same username pattern as http: sticky =
`socks5h://customer-<id>-sessid-<name>-ttl-30:<pass>@gate-sg.ipfoxy.io:58688` (same name →
same exit IP for the TTL; each new name → new exit IP). `-sid-<name>` instead rotates on
every request. Switch `TS_PROXY` in the systemd unit and restart.
Note: inline `Environment=TS_PROXY=...` in the unit overrides `EnvironmentFile` — edit
the unit itself.

## /http_post — forward a JSON POST through a fresh exit IP (Workers signup rate limit)

Cloudflare Workers cannot use proxies. When the target rate-limits signup per IP
(protoface: after ~2 accounts from Cloudflare egress → HTTP 400
`"Too many signup attempts. Please wait and try again later."`, code `signup_rate_limited`),
have the Worker call the solver VPS instead for the `register` call only:

```
POST {TURNSTILE_SOLVER_URL}/http_post   X-API-Key: <key>
{"url":"https://app.protoface.com/api/auth/register",
 "headers":{"Origin":"https://app.protoface.com","Referer":"https://app.protoface.com/signup"},
 "body":"<JSON string>"}
→ {"status": 200, "body": "{\"confirmed\":false}", "stderr": ""}
```

Implementation (see template): allowlist host (`TS_FORWARD_HOSTS`, default
`app.protoface.com`), build a fresh `socks5h://...-sessid-<random>-ttl-30` from TS_PROXY, run
`curl -x <socks> -X POST ... --data-binary @-`, return `{status, body}`. If `TS_PROXY` is
unset/empty it now runs `curl` **without `-x`** (direct VPS IP) instead of returning 500 — the
VPS IP is still different from the Cloudflare Worker egress, so register no longer hits
`signup_rate_limited` even while ipfoxy/op.wtf are down. The token was
solved via ipfoxy with another sid (different IP) and was still accepted — siteverify
does not bind the token to the solving IP.

## Template/deployment updates (2026-12-23/24 review)

- The canonical service is `assets/templates/turnstile_service.py` (also shipped in the
  standalone `turnstile-solver` repo). It now:
  - preserves the `TS_PROXY` scheme (`http`, `socks5`, `socks5h`; `socks5h` → `socks5` for the
    browser, curl keeps the original), and rewrites usernames to a fresh
    `-sessid-<hex>-ttl-30` ONLY for ipfoxy `customer-...` usernames; other proxies keep the
    credentials exactly as supplied.
  - fails closed: unset/placeholder `TS_API_KEY` → HTTP 503; key compared with
    `secrets.compare_digest`.
  - retries explicit render per attempt (`try` inside the 2-attempt loop) with a fresh proxy.
  - assigns `_generic_solver` only after `_ensure_pool()` succeeds, otherwise resets it
    (`/health` `warm` is false on startup failure). `main.py`'s `_ensure_pool()` also resets
    a half-started pool and `_geoip` accepts an IP string (`--geoip 1.2.3.4`).
  - generic mode (no `sitekey`) still uses the pre-warmed pool with the raw `TS_PROXY` username
    (pins that exit IP until restart); fresh sessid + geoip applies to explicit mode and
    `/http_post`.
- `turnstile.service`: keep proxy/key only in `/root/ts.env` (an inline `Environment=` overrides
  `EnvironmentFile`); port from `TS_PORT` (`sh -c '... --port ${TS_PORT:-8080}'`).
- The deployed VPS `/opt/ts/ts_service.py` was still the pre-review copy (used `-sid-<hex>`
  rotating and had non-fail-closed auth). When debugging, diff the live file against the template.
- ipfoxy (`gate-sg.ipfoxy.io:58688`) was unreachable from the VPS on 2026-12-23/24 over both
  HTTP and SOCKS5; op.wtf also down — `curl -x <proxy> https://api.ipify.org` first. During that
  outage vidlark and veo3 solved Turnstile direct from the Hetzner IP in ~7–7.5 s.
- Local Camoufox solvers in project code (vidlark, veo3) must pass `geoip=<exit ip>` +
  `canvas_noise=False` and use a direct SOCKS5 proxy dict for the browser (username/password
  separate from `server`), never the local HTTP bridge — HTTP proxy LeakWarnings + the
  cloudflare-trace IP check failed (`NS_ERROR_PROXY_CONNECTION_REFUSED`) on ipfoxy HTTP.
- **2026-12-24 production fix — ipfoxy dead, solver now direct on the VPS IP**:
  - ipfoxy briefly answered (gate/gate-us/gate-de returned exit IPs once) then every host
    returned `HTTP 407 Proxy Authentication Required` with the same credentials; op.wtf
    returned 502. Treat ipfoxy as down 2026-12-23/24 — do not trust a single successful
    `curl -x`; test again right before relying on it.
  - Production unit `/etc/systemd/system/turnstile.service` had a **hardcoded inline**
    `Environment=TS_PROXY=socks5h://...@gate-sg.ipfoxy.io:58688` (overrides `/root/ts.env`,
    which only held TS_API_KEY). With the dead proxy, `/turnstile` returned
    `{"ok":false,"token":null,"attempts":2,"elapsed_ms":~89000}` (the two 45s attempts);
    the generic browser pool could also crash startup with
    `camoucore.exceptions.InvalidIP: Failed to get IP address: ... ipecho.net` → systemd
    restart loop, and `/health` stopped answering. A warm pool is not proof the proxy works.
  - Fix: `sed -i '/^Environment=TS_PROXY=/d' /etc/systemd/system/turnstile.service &&
    systemctl daemon-reload && systemctl restart turnstile`. With `TS_PROXY` unset the
    service launches Camoufox direct (no proxy, no `geoip`) from the Hetzner IP (FI) and
    `/health` returns `{"ok":true,"warm":true,"pool":2}`.
  - Verified 2026-12-24: solver token for nanobanana3ai (`sitekey 0x4AAAAAAGm3tqsyUt1HisUA`)
    `ok:true` in **7.5s**; nb3-api `/api/nb3/one-shot` then created an Emailnator account
    (OTP + Turnstile auto-solve) in **~27s** (was failing with `CAPTCHA_REQUIRED` while the
    proxy was dead). vidlark/veo3 also already worked direct.
  - **`/http_post` direct fallback (2026-12-24):** with `TS_PROXY` unset, `ts_service.py`
    now uses `proxy_args = ["-x", socks_url] if socks_url else []` and runs `curl` direct
    from the VPS IP (no 500 "no proxy configured"). Verified live: protoface-api
    `new_account:true` registered through `/http_post` from the VPS IP while the Cloudflare
    Worker egress was returning `signup_rate_limited`, then generated + edited
    `google/nano-banana-3` (4 cr each; 50-credit new accounts). Template, `ts.env.example`,
    `turnstile-solver` repo, and the live VPS `/opt/ts/ts_service.py` all updated/restarted.
