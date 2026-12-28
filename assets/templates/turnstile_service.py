#!/usr/bin/env python3
"""Self-hosted Turnstile token service (FastAPI + Camoufox sync).

POST /turnstile   header X-API-Key   {"url": "...", "sitekey": "...", "action": "signup"?}
    url only          -> generic: open the real page (needs a CloudflareSolver
                         module next to this file, e.g. main.py from the solver repo)
    url + sitekey     -> explicit render: serve our HTML under the target origin,
                         poll the cf-turnstile-response DOM input (NOT window.turnstileToken - isolated world), click the checkbox
                         + optional "action": MUST match the widget's action on the real
                         page (e.g. protoface uses action:"signup"; a token without it is
                         rejected: "Please complete the signup verification and try again.")
POST /http_post   header X-API-Key   {"url":"https://app.protoface.com/api/...","headers":{...},"body":"<json string>"}
                  -> forwards a JSON POST through a FRESH ipfoxy/socks5 exit IP (curl). Used by
                     Cloudflare Workers (which cannot use proxies) for signup/register when the
                     site rate-limits the shared Cloudflare egress IP.
GET  /health      -> {"ok": true, "warm": true, "pool": 2}

Run:  TS_API_KEY=... TS_PROXY=http://user:pass@host:port xvfb-run -a python ts_service.py
      (or: xvfb-run -a python -m uvicorn ts_service:app --host 0.0.0.0 --port 8080)

Env:
  TS_API_KEY        required key (X-API-Key header)
  TS_PROXY          proxy URL, prefer SOCKS5 with a sticky `-sessid-<name>-ttl-30` username, e.g.
                    socks5h://customer-...-sessid-tsbase-ttl-30:<pass>@gate-sg.ipfoxy.io:58688
                    (http:// works too, but SOCKS5 avoids Camoufox LeakWarnings).
                    ipfoxy `-sessid-` pins the exit IP for the TTL; `-sid-` rotates per request.
                    A fresh `-sessid-<random hex>-ttl-30` is generated per solve -> new exit IP
                    that stays stable for that solve (so the ipify geoip IP matches the browser).
                    Verified 2026-12-23: ipfoxy SOCKS5 on gate-sg.ipfoxy.io:58688.
  TS_PORT           listen port (default 8080 - use an allowed Workers port if the
                    caller is a Cloudflare Worker: 80, 443, 8080, 8443)
  TS_POOL           generic-solver browser pool size (default 2)
  TS_FORWARD_HOSTS  comma list of hosts allowed for /http_post (default app.protoface.com)
"""
import os
import random
import secrets
import subprocess
import time
import asyncio
from urllib.parse import urlparse, quote, unquote

from fastapi import FastAPI, Header, HTTPException, Request
from pydantic import BaseModel

PORT = int(os.getenv("TS_PORT", "8080"))
KEY = os.getenv("TS_API_KEY", "").strip()
PROXY = os.getenv("TS_PROXY", "").strip() or None
POOL = int(os.getenv("TS_POOL", "2"))

app = FastAPI()
_generic_solver = None
_attempts_by_ip = {}


def _fresh_proxy_and_ip():
    """Playwright proxy dict with a FRESH sticky sessid (new exit IP per solve)
    + the exit IP (fetched via ipify through the same proxy) for Camoufox geoip.

    The TS_PROXY scheme is preserved (`http`, `socks5`, `socks5h`; `socks5h` becomes
    `socks5` for the browser, curl keeps `socks5h`). For ipfoxy usernames
    (`customer-...`, tested 2026-12-23) `-sessid-<name>-ttl-NN` pins the exit IP for
    NN minutes while `-sid-<name>` rotates per request, so any existing
    `-sid-`/`-sessid-` segment is replaced with `-sessid-<random hex>-ttl-30` to keep
    one fresh IP for the solve. Other proxies use the credentials exactly as given."""
    if not PROXY:
        return None, None
    p = urlparse(PROXY)
    if p.scheme not in ("http", "https", "socks5", "socks5h") or not p.hostname:
        raise ValueError("bad TS_PROXY (expected http:// or socks5h://user:pass@host:port)")
    user = unquote(p.username or "")
    pwd = unquote(p.password or "")
    port = p.port or (443 if p.scheme == "https" else 1080 if p.scheme.startswith("socks") else 80)
    if user.startswith("customer-"):
        for marker in ("-sid-", "-sessid-"):
            if marker in user:
                user = user.split(marker)[0]
                break
        user = user + "-sessid-" + secrets.token_hex(4) + "-ttl-30"
    browser_scheme = "socks5" if p.scheme == "socks5h" else p.scheme
    pw = {"server": f"{browser_scheme}://{p.hostname}:{port}"}
    if user:
        pw["username"] = user
    if pwd:
        pw["password"] = pwd
    ip = None
    try:
        out = subprocess.run(
            ["curl", "-s", "-m", "15", "-x",
             f"{p.scheme}://{quote(user, safe='')}:{quote(pwd, safe='')}@{p.hostname}:{port}",
             "https://api.ipify.org"],
            capture_output=True, timeout=25)
        ip = (out.stdout or b"").decode().strip() or None
    except Exception:
        ip = None
    return pw, ip


def _proxy_dict(url):
    """Playwright/Camoufox proxy dict - credentials split out of the URL."""
    if not url:
        return None
    p = urlparse(url)
    if p.scheme not in ("http", "https", "socks5", "socks5h") or not p.hostname:
        raise ValueError("bad TS_PROXY")
    server = f"{p.scheme}://{p.hostname}" + (f":{p.port}" if p.port else "")
    d = {"server": server}
    if p.username:
        d["username"] = p.username
    if p.password:
        d["password"] = p.password
    return d


HTML_TEMPLATE = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Turnstile</title>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
  <style>body{margin:40px;font-family:sans-serif}#cf-widget{margin-top:20px}</style>
</head>
<body>
  <div id="cf-widget"></div>
  <script>
    window.turnstileToken = null;
    window.turnstileError = null;
    window.turnstileRendered = false;
    window.onTurnstileSuccess = function(token) {
      window.turnstileToken = token;
      var inp = document.querySelector('[name=cf-turnstile-response]');
      if (!inp) {
        inp = document.createElement('input');
        inp.type = 'hidden';
        inp.name = 'cf-turnstile-response';
        document.body.appendChild(inp);
      }
      inp.value = token;
    };
    function renderTurnstile() {
      if (window.turnstile && !window.turnstileRendered) {
        window.turnstileRendered = true;
        try {
          window.turnstile.render('#cf-widget', {
            sitekey: 'SITEKEY_PLACEHOLDER',
            ACTION_LINE
            callback: window.onTurnstileSuccess,
            'error-callback': function(code) { window.turnstileError = String(code || 'unknown'); },
            'expired-callback': function() { window.turnstileToken = null; },
            theme: 'light',
            size: 'normal'
          });
        } catch (error) {
          window.turnstileRendered = false;
          window.turnstileError = String(error);
          setTimeout(renderTurnstile, 500);
        }
      } else if (!window.turnstile) {
        setTimeout(renderTurnstile, 300);
      }
    }
    window.addEventListener('load', renderTurnstile);
    setTimeout(renderTurnstile, 800);
  </script>
</body>
</html>"""


def solve_explicit_sync(url: str, sitekey: str, max_attempts: int = 60, click_delay: float = 0.6, action: str | None = None):
    """Sync Camoufox: explicit-render widget under target origin + checkbox click.

    This was the only path that worked reliably: an async/threaded port inside a
    long-lived browser pool never returned a token.
    """
    from camoufox.sync_api import Camoufox

    u = urlparse(url)
    origin = f"{u.scheme}://{u.netloc}"
    url_slash = origin + "/"
    html = HTML_TEMPLATE.replace("SITEKEY_PLACEHOLDER", sitekey)
    # "action" must match the real page's turnstile.render({sitekey, action}) - grep the bundle
    html = html.replace("ACTION_LINE", ("action: %s," % __import__("json").dumps(str(action))) if action else "")
    pw, exit_ip = _fresh_proxy_and_ip()
    kw = {"headless": False, "os": ["windows"], "locale": "en-US",
          "geoip": (exit_ip or False), "canvas_noise": False}
    if pw:
        kw["proxy"] = pw

    with Camoufox(**kw) as browser:
        ctx = browser.new_context(viewport={"width": 1280, "height": 720}, locale="en-US")
        page = ctx.new_page()
        try:
            # Only the exact root document is fulfilled - never "**/*" (would hijack the Turnstile iframe).
            page.route(url_slash, lambda route: route.fulfill(
                body=html, status=200, content_type="text/html; charset=utf-8"))
            page.goto(url_slash, wait_until="domcontentloaded", timeout=90000)
            page.wait_for_timeout(3000)
            token = None
            clicks = 0
            for attempt in range(max_attempts):
                try:
                    # NOTE: page.evaluate runs in an ISOLATED world in Camoufox ->
                    # window.turnstileToken is undefined there. Read the DOM input
                    # that the callback fills (DOM is shared across worlds).
                    token = page.evaluate(
                        "() => { const el = document.querySelector('input[name=cf-turnstile-response], textarea[name=cf-turnstile-response]');"
                        " return (el && (el.value || el.textContent)) || ''; }")
                except Exception:
                    token = None
                if token and len(token) > 20:
                    break
                if clicks < 3 and attempt % 3 == 2:
                    for frame in page.frames:
                        if not frame.url.startswith("https://challenges.cloudflare.com"):
                            continue
                        try:
                            el = frame.frame_element()
                            el.scroll_into_view_if_needed(timeout=2000)
                            box = el.bounding_box()
                            if not box or box["width"] <= 0 or box["height"] <= 0:
                                continue
                            x = box["x"] + 20 + random.uniform(-2, 2)
                            y = box["y"] + box["height"] / 2 + random.uniform(-2, 2)
                            page.mouse.move(x, y, steps=random.randint(10, 25))
                            page.wait_for_timeout(random.randint(100, 300))
                            page.mouse.click(x, y, delay=random.randint(60, 140))
                            clicks += 1
                            break
                        except Exception:
                            continue
                time.sleep(click_delay)
            return token
        finally:
            try:
                page.close()
            except Exception:
                pass
            try:
                ctx.close()
            except Exception:
                pass


@app.on_event("startup")
async def _startup():
    global _generic_solver
    solver = None
    try:
        from main import CloudflareSolver  # optional generic page-based solver
        solver = CloudflareSolver(
            challenge_type="turnstile", headless=False, proxy=PROXY,
            pool_size=POOL, sleep_time=1, timeout=90, debug=False)
        # CloudflareSolver only starts its BrowserPool inside __aenter__; without this
        # every generic solve raises "BrowserPool is not started; use 'async with BrowserPool(...)'".
        if hasattr(solver, "_ensure_pool"):
            await solver._ensure_pool()
        _generic_solver = solver  # only assigned after the pool started successfully
        print("generic solver ready, pool", POOL, flush=True)
    except Exception as exc:  # explicit mode still works without main.py
        _generic_solver = None
        if solver is not None:
            try:
                await solver.close()
            except Exception:
                pass
        print("generic solver unavailable (%s); explicit mode only" % exc, flush=True)


PLACEHOLDER_KEYS = {"", "change-me-to-a-long-random-string"}


def _check(request: Request, x_api_key: str):
    """X-API-Key auth (fail-closed) + simple per-IP rate limit (30/min).

    TS_API_KEY must be set to a real secret. Never deploy this service without it.
    """
    if KEY in PLACEHOLDER_KEYS:
        raise HTTPException(status_code=503, detail="TS_API_KEY is not configured on the server")
    if not x_api_key or not secrets.compare_digest(x_api_key, KEY):
        raise HTTPException(status_code=401, detail="bad or missing X-API-Key")
    ip = request.client.host if request.client else "?"
    now = time.time()
    q = _attempts_by_ip.setdefault(ip, [])
    while q and now - q[0] > 60:
        q.pop(0)
    if len(q) >= 30:
        raise HTTPException(status_code=429, detail="rate limit")
    q.append(now)


class Req(BaseModel):
    url: str
    sitekey: str | None = None
    action: str | None = None


@app.post("/turnstile")
async def turnstile(req: Req, request: Request, x_api_key: str = Header(default="")):
    _check(request, x_api_key)
    t0 = time.time()
    if req.sitekey:
        err = None
        attempts = 0
        token = None
        for _ in range(2):
            attempts += 1
            try:
                token = await asyncio.to_thread(solve_explicit_sync, req.url, req.sitekey, 60, 0.6, req.action)
            except Exception as exc:
                err = str(exc)
                token = None
            if token:
                err = None
                break
        return {"url": req.url, "ok": bool(token), "token": token,
                "elapsed_ms": int((time.time() - t0) * 1000), "attempts": attempts, "error": err}
    if _generic_solver is None:
        return {"url": req.url, "ok": False, "token": None,
                "error": "generic solver not loaded; pass sitekey",
                "elapsed_ms": int((time.time() - t0) * 1000), "attempts": 0}
    if getattr(_generic_solver, "pool", None) is None and hasattr(_generic_solver, "_ensure_pool"):
        await _generic_solver._ensure_pool()
    rep = await _generic_solver.solve_report(req.url)
    res = rep.result
    return {"url": req.url, "ok": bool(res and getattr(res, "token", None)),
            "token": getattr(res, "token", None) if res else None,
            "elapsed_ms": int((time.time() - t0) * 1000), "attempts": rep.attempts, "error": rep.error}


FORWARD_HOSTS = [h.strip() for h in os.getenv("TS_FORWARD_HOSTS", "app.protoface.com").split(",") if h.strip()]


class HttpPostReq(BaseModel):
    url: str
    headers: dict | None = None
    body: str | None = None


@app.post("/http_post")
async def http_post(req: HttpPostReq, request: Request, x_api_key: str = Header(default="")):
    """Forward a JSON POST through a FRESH socks5/ipfoxy exit IP (curl).

    Cloudflare Workers cannot use proxies, so their signup/register requests come from
    shared Cloudflare egress IPs that quickly hit per-IP signup rate limits
    ("Too many signup attempts. Please wait and try again later."). Call this from the
    Worker and only the register call leaves from a fresh residential IP.
    """
    _check(request, x_api_key)
    u = urlparse(req.url)
    if u.scheme != "https" or u.hostname not in FORWARD_HOSTS:
        raise HTTPException(status_code=400, detail="host not allowed")
    pw, _exit_ip = _fresh_proxy_and_ip()
    proxy_args = []
    if pw:
        user, pwd = pw.get("username", ""), pw.get("password", "")
        port = int((pw.get("server") or ":1080").rsplit(":", 1)[-1])
        host = (pw.get("server") or "").split("://", 1)[-1].rsplit(":", 1)[0]
        socks_url = f"socks5h://{quote(user, safe='')}:{quote(pwd, safe='')}@{host}:{port}"
        proxy_args = ["-x", socks_url]
    # No proxy configured (e.g. TS_PROXY removed because ipfoxy was down) -> direct VPS IP.
    # Still a different IP from the Cloudflare Worker egress, so it avoids the signup rate limit.
    ua = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
          "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
    cmd = ["curl", "-sS", "-m", "45", *proxy_args, "-X", "POST", req.url, "-A", ua,
           "-H", "Content-Type: application/json", "-w", "\n%{http_code}"]
    for k, v in (req.headers or {}).items():
        if str(k).lower() in ("content-type", "user-agent", "content-length", "host"):
            continue
        cmd += ["-H", "%s: %s" % (k, v)]
    data = (req.body or "{}").encode("utf-8")
    try:
        out = subprocess.run(cmd + ["--data-binary", "@-"], input=data, capture_output=True, timeout=60)
    except Exception as exc:
        raise HTTPException(status_code=502, detail="curl failed: %s" % exc)
    raw = (out.stdout or b"").decode("utf-8", "replace")
    body, _, code = raw.rpartition("\n")
    return {"status": int(code) if code.isdigit() else 0, "body": body,
            "stderr": (out.stderr or b"").decode("utf-8", "replace")[:200]}


@app.get("/health")
def health():
    return {"ok": True, "warm": _generic_solver is not None, "pool": POOL}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=PORT)
