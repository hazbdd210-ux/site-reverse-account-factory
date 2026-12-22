#!/usr/bin/env python3
"""Self-hosted Turnstile token service (FastAPI + Camoufox sync).

POST /turnstile   header X-API-Key   {"url": "...", "sitekey": "..."}
    url only          -> generic: open the real page (needs a CloudflareSolver
                         module next to this file, e.g. main.py from the solver repo)
    url + sitekey     -> explicit render: serve our HTML under the target origin,
                         poll window.turnstileToken, click the checkbox
GET  /health      -> {"ok": true, "warm": true, "pool": 2}

Run:  TS_API_KEY=... TS_PROXY=http://user:pass@host:port xvfb-run -a python ts_service.py
      (or: xvfb-run -a python -m uvicorn ts_service:app --host 0.0.0.0 --port 8080)

Env:
  TS_API_KEY  required key (X-API-Key header)
  TS_PROXY    optional proxy URL (http://user:pass@host:port) - split into
              server/username/password for Camoufox/Playwright
  TS_PORT     listen port (default 8080 - use an allowed Workers port if the
              caller is a Cloudflare Worker: 80, 443, 8080, 8443)
  TS_POOL     generic-solver browser pool size (default 2)
"""
import os
import random
import time
import asyncio
from urllib.parse import urlparse

from fastapi import FastAPI, Header, HTTPException, Request
from pydantic import BaseModel

PORT = int(os.getenv("TS_PORT", "8080"))
KEY = os.getenv("TS_API_KEY", "").strip()
PROXY = os.getenv("TS_PROXY", "").strip() or None
POOL = int(os.getenv("TS_POOL", "2"))

app = FastAPI()
_generic_solver = None
_attempts_by_ip = {}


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


def solve_explicit_sync(url: str, sitekey: str, max_attempts: int = 60, click_delay: float = 0.6):
    """Sync Camoufox: explicit-render widget under target origin + checkbox click.

    This was the only path that worked reliably: an async/threaded port inside a
    long-lived browser pool never returned a token.
    """
    from camoufox.sync_api import Camoufox

    u = urlparse(url)
    origin = f"{u.scheme}://{u.netloc}"
    url_slash = origin + "/"
    html = HTML_TEMPLATE.replace("SITEKEY_PLACEHOLDER", sitekey)
    kw = {"headless": False, "os": ["windows"], "locale": "en-US", "geoip": False}
    pw = _proxy_dict(PROXY)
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
                    token = page.evaluate("() => window.turnstileToken || ''")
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
    try:
        from main import CloudflareSolver  # optional generic page-based solver
        _generic_solver = CloudflareSolver(
            challenge_type="turnstile", headless=False, proxy=PROXY,
            pool_size=POOL, sleep_time=1, timeout=90, debug=False)
        print("generic solver ready, pool", POOL, flush=True)
    except Exception as exc:  # explicit mode still works without main.py
        print("generic solver unavailable (%s); explicit mode only" % exc, flush=True)


def _check(request: Request, x_api_key: str):
    """X-API-Key auth + simple per-IP rate limit (30/min)."""
    if KEY and x_api_key != KEY:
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


@app.post("/turnstile")
async def turnstile(req: Req, request: Request, x_api_key: str = Header(default="")):
    _check(request, x_api_key)
    t0 = time.time()
    if req.sitekey:
        err = None
        try:
            token = await asyncio.to_thread(solve_explicit_sync, req.url, req.sitekey)
        except Exception as exc:
            token, err = None, str(exc)
        return {"url": req.url, "ok": bool(token), "token": token,
                "elapsed_ms": int((time.time() - t0) * 1000), "attempts": 1, "error": err}
    if _generic_solver is None:
        return {"url": req.url, "ok": False, "token": None,
                "error": "generic solver not loaded; pass sitekey",
                "elapsed_ms": int((time.time() - t0) * 1000), "attempts": 0}
    rep = await _generic_solver.solve_report(req.url)
    res = rep.result
    return {"url": req.url, "ok": bool(res and getattr(res, "token", None)),
            "token": getattr(res, "token", None) if res else None,
            "elapsed_ms": int((time.time() - t0) * 1000), "attempts": rep.attempts, "error": rep.error}


@app.get("/health")
def health():
    return {"ok": True, "warm": _generic_solver is not None, "pool": POOL}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=PORT)
