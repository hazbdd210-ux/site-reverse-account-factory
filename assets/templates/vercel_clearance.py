#!/usr/bin/env python3
"""Obtain a Vercel Challenge v2 clearance cookie (`_vcrcs`) with a real browser.

Why a browser: Vercel's current challenge (challenge.v2.min.js + challenge.v2.wasm,
Go WASM solver) submits a binary proof/telemetry body that the server validates.
A pure-Python/legacy solver that only sends the token/solution headers is rejected
(HTTP 400/705/708). Letting the site's own worker run inside Chromium is the
reliable path.

Tested live 2026-12-25 against https://chat.together.ai/ (Chromium on a VPS):
POST /request-challenge returned 204 and `_vcrcs` was set on the target host.

Usage:
  python vercel_clearance.py --url https://example.com/ --out cookies.json
  python vercel_clearance.py --url https://example.com/ \
      --executable /root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome

Notes:
  * No values are printed by default (cookie names/domains only). `--out` writes
    the full cookie list with mode 0600. `--print-cookie-header` prints
    `name=value; ...` for the clearance cookie only.
  * Playwright revision mismatch: if Playwright expects chromium-1260 but only
    chromium-1248 exists, pass --executable (or set PLAYWRIGHT_CHROMIUM_EXECUTABLE),
    or symlink the revision directory.
  * Keep the token/clearance fresh; challenge tokens can expire quickly. Reuse
    the resulting cookie jar immediately.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36"
)


def _launch(pw, executable: str | None, headless: bool):
    kwargs = {
        "headless": headless,
        "args": ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
    }
    if executable:
        kwargs["executable_path"] = executable
        return pw.chromium.launch(**kwargs)
    last = None
    for extra in ({"channel": "chrome"}, {}):
        try:
            return pw.chromium.launch(**kwargs, **extra)
        except Exception as exc:  # channel/chromium missing -> try next
            last = exc
    raise RuntimeError(f"could not launch Chromium: {last}")


def _wait_for_cookie(ctx, names: list[str], timeout: float) -> dict | None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        cookies = ctx.cookies()
        for name in names:
            for c in cookies:
                if c.get("name") == name and c.get("value"):
                    return c
        time.sleep(0.25)
    return None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--url", required=True, help="Target URL that triggers the Vercel challenge")
    ap.add_argument("--wait-cookie", default="_vcrcs", help="Comma-separated cookie names to wait for")
    ap.add_argument("--timeout", type=float, default=60.0, help="Seconds to wait for the cookie")
    ap.add_argument("--executable", default=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"),
                    help="Chromium executable path (Playwright revision workaround)")
    ap.add_argument("--headed", action="store_true", help="Run headed (requires a display; usually not needed)")
    ap.add_argument("--user-agent", default=DEFAULT_UA)
    ap.add_argument("--locale", default="en-US")
    ap.add_argument("--timezone", default="")
    ap.add_argument("--out", help="Write full cookies JSON here (mode 0600)")
    ap.add_argument("--print-cookie-header", action="store_true",
                    help="Print clearance cookie as a Cookie header value")
    args = ap.parse_args()

    want = [n.strip() for n in args.wait_cookie.split(",") if n.strip()]
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright is not installed: pip install playwright", file=sys.stderr)
        return 2

    started = time.time()
    with sync_playwright() as pw:
        browser = _launch(pw, args.executable, headless=not args.headed)
        ctx_kwargs = {
            "user_agent": args.user_agent,
            "locale": args.locale,
            "viewport": {"width": 1360, "height": 950},
        }
        if args.timezone:
            ctx_kwargs["timezone_id"] = args.timezone
        ctx = browser.new_context(**ctx_kwargs)
        page = ctx.new_page()
        try:
            page.goto(args.url, wait_until="domcontentloaded", timeout=int(args.timeout * 1000))
        except Exception as exc:
            print(f"goto warning: {exc}", file=sys.stderr)
        found = _wait_for_cookie(ctx, want, args.timeout)
        cookies = ctx.cookies()
        elapsed_ms = int((time.time() - started) * 1000)
        browser.close()

    if not found:
        print(json.dumps({
            "ok": False, "url": args.url, "elapsed_ms": elapsed_ms,
            "cookies": [{"name": c["name"], "domain": c["domain"]} for c in cookies],
            "error": f"cookie(s) {want} not found",
        }, ensure_ascii=False, indent=2))
        return 1

    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps({"url": args.url, "elapsed_ms": elapsed_ms, "cookies": cookies}, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.chmod(out, 0o600)
        except OSError:
            pass
    if args.print_cookie_header:
        print(f"{found['name']}={found['value']}")
    summary = {
        "ok": True,
        "url": args.url,
        "elapsed_ms": elapsed_ms,
        "clearance": {"name": found["name"], "domain": found["domain"], "path": found.get("path", "/")},
        "cookies": [{"name": c["name"], "domain": c["domain"]} for c in cookies],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
