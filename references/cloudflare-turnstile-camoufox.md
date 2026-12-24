# Cloudflare Turnstile with Camoufox (battle-tested recipe)

Proven on nanobanana3ai.cloud (better-auth OTP — since the 2026-12-23 site
update send-otp ALWAYS requires a token) and on protoface signup (widget always
rendered; explicit render with `action:"signup"`). Patchright/Playwright left
the widget blank or stuck spinning; **Camoufox solved it reliably**.

## Flow

1. Prefer lazy: send the request first without a token, and solve when the API
   answers `CAPTCHA_REQUIRED`. **But check the page/bundle first** — many sites
   render the widget unconditionally on the signup page (e.g. protoface: the
   bundle calls `turnstile.render(el, {sitekey, action:"signup"})` and the
   register API rejects a missing token). For those, solve proactively with the
   same `action` the bundle passes.
2. If the JSON API answers with code `CAPTCHA_REQUIRED` (HTTP 200/4xx), start
   the solver, get a token, retry the same request with header
   `x-captcha-response: <token>` (or whatever header the site's JS uses).
3. If the retry still wants a token, request a fresh one and retry up to 3x.

## Solver setup (Camoufox)

- Import lazily (`from camoufox.sync_api import Camoufox`) so modules import
  on machines without browsers.
- Launch headless by default for plain page work, but for Turnstile solves use **headed**
  Camoufox under `xvfb-run` (headless is more detectable; the VPS solver runs headed). Proxy settings split into
  `server` / `username` / `password` (playwright format). For SOCKS5 give Camoufox the
  direct SOCKS dict (`server: socks5://host:port` + username/password) together with
  `geoip=<exit ip>` and `canvas_noise=False`; keep the local `Socks5HttpBridge`
  (`http://127.0.0.1:<port>`) for urllib only — an HTTP proxy makes Camoufox print the
  "HTTP proxy carries no UDP" LeakWarning and the cloudflare-trace IP check failed with
  `NS_ERROR_PROXY_CONNECTION_REFUSED` on ipfoxy HTTP (2026-12-24) (see `proxy-and-bridge.md`).
- Use `browser.new_context(...)`; one persistent context per solver instance;
  guard with a `threading.Lock`.

## Explicit-render page

Serve your own HTML under the **target origin** with `page.route` (so the
Turnstile iframe and sitekey are accepted for that host), e.g.
`context.route("https://target.example/__turnstile__", handler)` and
`page.goto("https://target.example/__turnstile__")`.

HTML skeleton:

```html
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"></script>
<div id="c"></div>
<script>
  window.__rendered = false;
  window.onToken = function (t) {
    window.turnstileToken = t;
    var inp = document.querySelector('[name=cf-turnstile-response]');
    if (!inp) { inp = document.createElement('input'); inp.type = 'hidden';
                inp.name = 'cf-turnstile-response'; document.body.appendChild(inp); }
    inp.value = t;                 // DOM is shared with page.evaluate (isolated world!)
  };
  function render() {
    if (window.__rendered || !window.turnstile) return;   // duplicate-render guard
    window.__rendered = true;
    window.turnstile.render('#c', {
      sitekey: SITEKEY,
      action: WIDGET_ACTION,       // MUST match the real page's turnstile.render action (e.g. "signup"); omit if none
      callback: window.onToken,
      'error-callback': function (e) { window.turnstileError = String(e); },
      'expired-callback': function () { window.turnstileToken = null; },
    });
  }
  // wait for api.js load; fall back to polling
  window.addEventListener('load', render);
  setInterval(render, 500);
</script>
```

Important: without the duplicate-render guard you get
`Turnstile has already been rendered` and blank widgets on slow loads.
Record `window.turnstileError` and surface it in logs.

## Polling + checkbox click

- Poll the DOM input — NOT `window.turnstileToken` (isolated world, see pitfalls):
  `page.evaluate("() => document.querySelector('input[name=cf-turnstile-response]')?.value || ''")`
  every ~0.5–0.8s up to ~60 attempts (~40–45s). `window.turnstileToken` is only readable
  via the `mw:` prefix or inside the page's own JS.
- Some managed widgets need a real click: locate the iframe
  `iframe[src*="challenges.cloudflare.com"]`, read `frame.bounding_box()`,
  then `page.mouse.click(box["x"] + 20, box["y"] + box["height"] / 2)`
  (the checkbox sits near the left edge; `x + 20` worked, `width/9` did not).
- Re-click at most ~3 times, e.g. on attempts 2, 5, 8.
- On success wait ~1s for the token to settle; on failure save a debug
  screenshot (`turnstile-failure.png`) when debug is on.

## Egress IP check (when using a proxy)

After solving, open the public-IP endpoint in the same browser context
(`https://api.ipify.org?format=json` or a trace endpoint) and compare with the
IP seen by the plain HTTP client (`urllib`).

**Site-dependent:** a mismatching exit IP is a strong diagnostic for a burnt
proxy and same-IP consistency is the safest default for the *browser-driven*
step. But Turnstile tokens are NOT universally IP-bound: nanobanana3ai and
protoface accepted tokens solved from a different exit IP than the signup API
request (siteverify does not check the client IP). Test cross-IP portability
early on a new site instead of aborting unconditionally — especially when the
solver runs on a VPS and the signup runs in a Cloudflare Worker (which cannot
use a proxy and therefore always differs).

## Common pitfalls

- Do not put proxy credentials in the `server` URL passed to Playwright; it
  rejects them. Split into username/password fields.
- Sticky proxy session ids with hyphens were rejected by one provider (407) —
  normalize `sid` to `[A-Za-z0-9]` before sending.
- Plain HTTP proxy endpoint may time out for a target while the provider's
  SOCKS5 endpoint works; prefer SOCKS5 (direct to Camoufox, local bridge for urllib).
- Cache nothing across accounts when a fresh sticky IP is used; close the
  browser/context between accounts.
- **Camoufox `page.evaluate` runs in an isolated world** — `window.turnstileToken`
  (and any custom page JS global) reads as `undefined` even when the widget shows
  green "Success!". Have the render callback write the token into an
  `<input name="cf-turnstile-response">` element and read it from the DOM
  (`document.querySelector('input[name=cf-turnstile-response]')?.value`), or use
  `page.evaluate("mw: () => …")` (main-world prefix). Always look at the failure
  screenshot: "Success!" + empty token = this read bug, not a challenge failure.
- `[Cloudflare Turnstile] Error: 600010` = generic challenge failure / bot
  behavior detected. Fix the Camoufox LeakWarnings (install libavcodec, use
  SOCKS5 proxy, pass geoip=<exit ip>, canvas_noise=False) + fresh sticky sid
  per solve — see `turnstile-remote-solver.md` "Turnstile error 600010".
- The remote solver service (`ts_service.py`) on the VPS should give every solve
  a fresh sticky `-sessid-<hex>-ttl-30` and read the token from the DOM input (see the same reference).
