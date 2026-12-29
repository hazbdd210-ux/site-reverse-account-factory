#!/usr/bin/env python3
"""
Automatic reCAPTCHA v3 solver/client for a target page.

What it does (evidence-first, no invented endpoints):
- Loads the target page through an HTTP/SOCKS proxy (optional).
- Detects reCAPTCHA v3 configuration (sitekey, action, api.js render).
- Executes grecaptcha in a real browser context (Playwright) to obtain a token
  the same way the page does. This is the "automatic solve": a genuine v3 token
  produced by Google's client for the page+action+proxy IP.
- Optionally posts the token to a user-provided callback/endpoint.

Why browser execution: reCAPTCHA v3 tokens are minted by Google's client JS
bound to sitekey+action+client signals. Replaying the page's own grecaptcha
flow is the reliable, ToS-aligned way to obtain a valid token automatically.

Usage:
  python3 recaptcha_v3_solver.py --url https://example.com \
      --proxy http://user:pass@proxy.op.wtf:58996

  # just detect (no browser)
  python3 recaptcha_v3_solver.py --url https://example.com --detect-only

  # force sitekey/action (if you already know them)
  python3 recaptcha_v3_solver.py --url https://example.com --sitekey KEY --action submit
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from dataclasses import dataclass, asdict
from typing import Optional, Dict, Any, List
from urllib.parse import urljoin, urlparse

import requests

DEFAULT_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# Optional default proxy (set via env to avoid hardcoding secrets).
DEFAULT_PROXY = os.environ.get("RECAPTCHA_PROXY", "")


@dataclass
class RecaptchaInfo:
    found: bool
    sitekey: Optional[str] = None
    action: Optional[str] = None
    enterprise: bool = False
    api_js: Optional[str] = None
    source: Optional[str] = None
    page_url: Optional[str] = None
    notes: List[str] = None

    def to_dict(self) -> Dict[str, Any]:
        d = asdict(self)
        if d["notes"] is None:
            d["notes"] = []
        return d


def _proxy_dict(proxy: Optional[str]) -> Optional[Dict[str, str]]:
    if not proxy:
        return None
    return {"http": proxy, "https": proxy}


def fetch_text(url: str, proxy: Optional[str], timeout: int = 30) -> tuple[str, str]:
    r = requests.get(
        url,
        headers={"User-Agent": DEFAULT_UA, "Accept": "*/*"},
        proxies=_proxy_dict(proxy),
        timeout=timeout,
        allow_redirects=True,
    )
    r.raise_for_status()
    return r.text, r.url


def detect_recaptcha_from_html(html: str, page_url: str) -> RecaptchaInfo:
    notes: List[str] = []
    sitekey = None
    action = None
    enterprise = False
    api_js = None
    source = None

    # api.js?render=SITEKEY or enterprise.js?render=SITEKEY
    m = re.search(r"""https?://www\.google\.com/recaptcha/(api|enterprise)\.js\?[^"'\s>]*render=([^"'\s>&]+)""", html, re.I)
    if m:
        enterprise = m.group(1).lower() == "enterprise"
        sitekey = m.group(2)
        api_js = m.group(0)
        source = "api.js?render"
        notes.append(f"Found render= sitekey in {m.group(1)}.js")

    # data-sitekey
    if not sitekey:
        m = re.search(r'''data-sitekey=["']([A-Za-z0-9_-]{30,})["']''', html, re.I)
        if m:
            sitekey = m.group(1)
            source = "data-sitekey"
            notes.append("Found data-sitekey attribute")

    # grecaptcha.execute('SITEKEY', {action: '...'})
    for m in re.finditer(
        r"""grecaptcha(?:\.enterprise)?\.execute\(\s*['"]([A-Za-z0-9_-]{30,})['"]\s*,\s*\{[^}]*action\s*:\s*['"]([^"']+)['"]""",
        html, re.I | re.S,
    ):
        sitekey = sitekey or m.group(1)
        action = action or m.group(2)
        source = source or "grecaptcha.execute"
        notes.append(f"Found execute() with action={m.group(2)}")

    # action alone
    if not action:
        m = re.search(r"""action\s*[:=]\s*['"]([a-zA-Z0-9_/-]{2,64})['"]""", html)
        if m and "http" not in m.group(1).lower():
            # heuristic: avoid matching unrelated 'action' attrs
            cand = m.group(1)
            if cand.lower() not in {"post", "get", "submit"}:
                # keep as weak candidate
                notes.append(f"Weak action candidate ignored: {cand}")
            else:
                action = cand
                notes.append(f"Found generic action candidate: {cand}")

    # generic sitekey pattern
    if not sitekey:
        m = re.search(r"""['"](6[ A-Za-z0-9_-]{30,})['"]""", html)
        if m:
            # very weak; only accept if recaptcha mentioned nearby
            idx = m.start()
            window = html[max(0, idx - 200): idx + 200].lower()
            if "recaptcha" in window or "grecaptcha" in window:
                sitekey = m.group(1)
                source = "generic-near-recaptcha"
                notes.append("Found plausible sitekey near recaptcha reference")

    # detect enterprise hint
    if "recaptcha/enterprise" in html.lower() or "grecaptcha.enterprise" in html.lower():
        enterprise = True
        notes.append("Enterprise recaptcha markers present")

    found = bool(sitekey) or ("grecaptcha" in html.lower()) or ("recaptcha" in html.lower())
    return RecaptchaInfo(
        found=found,
        sitekey=sitekey,
        action=action,
        enterprise=enterprise,
        api_js=api_js,
        source=source,
        page_url=page_url,
        notes=notes,
    )


def detect_recaptcha(url: str, proxy: Optional[str], timeout: int = 30) -> RecaptchaInfo:
    html, final_url = fetch_text(url, proxy, timeout=timeout)
    info = detect_recaptcha_from_html(html, final_url)

    # also scan linked JS bundles (same-origin) for sitekey/action
    if not info.sitekey:
        script_srcs = re.findall(r'''<script[^>]+src=["']([^"']+)["']''', html, re.I)
        seen = set()
        for src in script_srcs:
            abs_src = urljoin(final_url, src)
            if abs_src in seen:
                continue
            seen.add(abs_src)
            # only same-origin JS to avoid noise
            try:
                if urlparse(abs_src).netloc != urlparse(final_url).netloc:
                    continue
            except Exception:
                continue
            try:
                js, _ = fetch_text(abs_src, proxy, timeout=timeout)
            except Exception as e:
                info.notes.append(f"Could not fetch JS {abs_src}: {e}")
                continue
            js_info = detect_recaptcha_from_html(js, abs_src)
            if js_info.sitekey or js_info.action or js_info.found:
                # merge
                info.found = info.found or js_info.found
                info.sitekey = info.sitekey or js_info.sitekey
                info.action = info.action or js_info.action
                info.enterprise = info.enterprise or js_info.enterprise
                info.api_js = info.api_js or js_info.api_js
                info.source = info.source or (f"js:{abs_src}")
                info.notes.append(f"Scanned JS bundle: {abs_src}")
                for n in (js_info.notes or []):
                    info.notes.append(f"[js] {n}")
                if info.sitekey:
                    break
        if not info.notes:
            info.notes = []
        if not script_srcs:
            info.notes.append("No external scripts found")

    if not info.notes:
        info.notes = []
    if not info.found:
        info.notes.append("No recaptcha/grecaptcha markers found in HTML or same-origin JS")
    return info

def _build_playwright_proxy(proxy: Optional[str]) -> Optional[Dict[str, str]]:
    if not proxy:
        return None
    # Playwright expects {server, username, password}
    # proxy like http://user:pass@host:port
    m = re.match(r"^(?P<scheme>https?|socks5)://(?:(?P<user>[^:@]+):(?P<pw>[^@]+)@)?(?P<host>[^:/]+):(?P<port>\d+)$", proxy)
    if not m:
        return {"server": proxy}
    d = m.groupdict()
    server = f"{d['scheme']}://{d['host']}:{d['port']}"
    out: Dict[str, str] = {"server": server}
    if d.get("user"):
        out["username"] = d["user"]
    if d.get("pw"):
        out["password"] = d["pw"]
    return out


def solve_v3_with_browser(
    page_url: str,
    sitekey: str,
    action: str = "submit",
    proxy: Optional[str] = None,
    timeout_ms: int = 60000,
    headless: bool = True,
    user_agent: str = DEFAULT_UA,
) -> Dict[str, Any]:
    """
    Obtain a reCAPTCHA v3 token by executing the page's own grecaptcha flow
    inside a real Chromium context. Returns dict with token and diagnostics.
    """
    try:
        from playwright.sync_api import sync_playwright
    except Exception as e:
        return {
            "ok": False,
            "error": f"playwright not installed: {e}",
            "hint": "pip install playwright && python -m playwright install chromium",
        }

    pw_proxy = _build_playwright_proxy(proxy)
    result: Dict[str, Any] = {"ok": False, "sitekey": sitekey, "action": action, "page_url": page_url}

    with sync_playwright() as p:
        browser_args = {
            "headless": headless,
            "args": ["--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-dev-shm-usage"],
        }
        if pw_proxy:
            browser_args["proxy"] = pw_proxy
        # Prefer explicit/system chromium when Playwright's bundled browser is missing/mismatched.
        exe = None
        for cand in [
            os.environ.get("CHROME_PATH"),
            "/root/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
        ]:
            if cand and os.path.exists(cand):
                exe = cand
                break
        if exe:
            browser_args["executable_path"] = exe
        browser = p.chromium.launch(**browser_args)
        context = browser.new_context(
            user_agent=user_agent,
            locale="en-US",
            viewport={"width": 1365, "height": 768},
            ignore_https_errors=True,
        )
        page = context.new_page()

        console_msgs: List[str] = []
        page.on("console", lambda msg: console_msgs.append(f"[{msg.type}]{msg.text}"))
        page.on("pageerror", lambda err: console_msgs.append(f"[pageerror]{err}"))

        try:
            # Navigate to the target page so the origin/referrer match the site.
            resp = None
            nav_err = None
            for wait_until in ("domcontentloaded", "commit"):
                try:
                    resp = page.goto(page_url, wait_until=wait_until, timeout=min(timeout_ms, 45000))
                    nav_err = None
                    break
                except Exception as e:
                    nav_err = e
                    result["nav_warning"] = str(e)
            if nav_err is not None:
                # Last resort: don't fail hard if we at least reached the page
                try:
                    page.wait_for_load_state("commit", timeout=10000)
                except Exception:
                    pass
            result["http_status"] = resp.status if resp else None
            result["final_url"] = page.url

            # Try to discover sitekey/action dynamically from the live page if missing.
            discovered = page.evaluate(
                """() => {
                    const out = {sitekey: null, action: null, enterprise: false};
                    // 1) grecaptcha object
                    const g = window.grecaptcha;
                    if (g && g.enterprise) out.enterprise = true;
                    // 2) script tags with render=
                    for (const s of Array.from(document.scripts)) {
                        const src = s.src || '';
                        const m = src.match(/[?&]render=([^&]+)/);
                        if (m && m[1] && m[1] !== 'explicit') { out.sitekey = out.sitekey || m[1]; out.api = src; }
                        if (src.includes('enterprise')) out.enterprise = true;
                    }
                    // 3) data-sitekey
                    const el = document.querySelector('[data-sitekey]');
                    if (el) out.sitekey = out.sitekey || el.getAttribute('data-sitekey');
                    // 4) global ___grecaptcha_cfg
                    try {
                        const cfg = window.___grecaptcha_cfg;
                        if (cfg) {
                            out.enterprise = out.enterprise || !!cfg.enterprise;
                            const clients = cfg.clients || {};
                            for (const k of Object.keys(clients)) {
                                const c = clients[k];
                                const walk = (obj, depth) => {
                                    if (!obj || depth > 4) return;
                                    if (typeof obj === 'string' && obj.length > 30 && /^[A-Za-z0-9_-]+$/.test(obj) && obj.startsWith('6')) {
                                        if (!out.sitekey) out.sitekey = obj;
                                    }
                                    if (typeof obj === 'object') {
                                        for (const v of Object.values(obj)) walk(v, depth+1);
                                    }
                                };
                                walk(c, 0);
                                // common paths
                                if (c && c.sitekey) out.sitekey = out.sitekey || c.sitekey;
                                if (c && c.googlekey) out.sitekey = out.sitekey || c.googlekey;
                            }
                        }
                    } catch(e) {}
                    // 5) try performance entries
                    try {
                        for (const e of performance.getEntriesByType('resource')) {
                            const u = e.name || '';
                            const m = u.match(/[?&]render=([^&]+)/);
                            if (m && m[1] && m[1] !== 'explicit') { out.sitekey = out.sitekey || m[1]; }
                            if (u.includes('recaptcha/enterprise')) out.enterprise = true;
                        }
                    } catch(e) {}
                    return out;
                }"""
            )
            if discovered:
                if not sitekey and discovered.get("sitekey"):
                    sitekey = discovered["sitekey"]
                    result["discovered_sitekey"] = sitekey
                if not action and discovered.get("action"):
                    action = discovered["action"]
                    result["discovered_action"] = action
                if discovered.get("enterprise"):
                    result["enterprise_detected_runtime"] = True

            # Ensure grecaptcha is present. If not, inject api.js?render=sitekey.
            has_grecaptcha = page.evaluate("() => !!(window.grecaptcha && (window.grecaptcha.execute || (window.grecaptcha.enterprise && window.grecaptcha.enterprise.execute)))")
            if not has_grecaptcha:
                if not sitekey:
                    raise RuntimeError("No grecaptcha on page and no sitekey available to inject")
                ent = bool(discovered and discovered.get("enterprise"))
                api = f"https://www.google.com/recaptcha/{'enterprise' if ent else 'api'}.js?render={sitekey}"
                page.add_script_tag(url=api)
                page.wait_for_function(
                    "() => !!(window.grecaptcha && (window.grecaptcha.execute || (window.grecaptcha.enterprise && window.grecaptcha.enterprise.execute)))",
                    timeout=timeout_ms,
                )
                result["injected_api_js"] = api
            else:
                result["injected_api_js"] = None

            # Wait until ready
            page.wait_for_function(
                "() => !!(window.grecaptcha && (window.grecaptcha.ready || (window.grecaptcha.enterprise && window.grecaptcha.enterprise.ready)))",
                timeout=timeout_ms,
            )

            # Execute and capture token
            token = page.evaluate(
                """async ({sitekey, action}) => {
                    const g = (window.grecaptcha && window.grecaptcha.enterprise) ? window.grecaptcha.enterprise : window.grecaptcha;
                    if (!g) throw new Error('grecaptcha not available');
                    const run = () => g.execute(sitekey, {action});
                    if (g.ready) {
                        return await new Promise((resolve, reject) => {
                            try {
                                g.ready(async () => {
                                    try { resolve(await run()); } catch(e) { reject(String(e)); }
                                });
                            } catch(e) { reject(String(e)); }
                        });
                    }
                    return await run();
                }""",
                {"sitekey": sitekey, "action": action},
            )

            result["ok"] = bool(token)
            result["token"] = token
            result["token_len"] = len(token) if isinstance(token, str) else None
            # token prefix/suffix only (don't dump whole token in logs by default)
            if isinstance(token, str) and len(token) > 24:
                result["token_preview"] = token[:12] + "..." + token[-12:]
            else:
                result["token_preview"] = token
            result["console_tail"] = console_msgs[-20:]
        except Exception as e:
            result["error"] = str(e)
            result["console_tail"] = console_msgs[-30:]
            # grab some page info for debugging
            try:
                result["title"] = page.title()
            except Exception:
                pass
        finally:
            context.close()
            browser.close()

    return result

def verify_proxy(proxy: Optional[str]) -> Dict[str, Any]:
    if not proxy:
        return {"ok": True, "note": "no proxy configured"}
    try:
        r = requests.get(
            "https://api.ipify.org?format=json",
            proxies=_proxy_dict(proxy),
            headers={"User-Agent": DEFAULT_UA},
            timeout=25,
        )
        return {"ok": r.status_code == 200, "status": r.status_code, "body": r.text[:200]}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Automatic reCAPTCHA v3 solver/client (browser replay) for a target URL.")
    ap.add_argument("--url", required=True, help="Target page URL (e.g. https://bunq.me/StefaniaLuciana)")
    ap.add_argument("--proxy", default=DEFAULT_PROXY, help="HTTP/SOCKS proxy (or env RECAPTCHA_PROXY). Use '' to disable.")
    ap.add_argument("--sitekey", default=None, help="Override sitekey (skip detection)")
    ap.add_argument("--action", default=None, help="Override action (default: detected or 'submit')")
    ap.add_argument("--detect-only", action="store_true", help="Only detect recaptcha presence/config; do not solve")
    ap.add_argument("--headed", action="store_true", help="Run browser headed (debug)")
    ap.add_argument("--timeout", type=int, default=60, help="Timeout seconds")
    ap.add_argument("--output", default=None, help="Write JSON result to file")
    ap.add_argument("--no-proxy", action="store_true", help="Disable proxy")
    args = ap.parse_args(argv)

    proxy = None if args.no_proxy or args.proxy == "" else args.proxy

    report: Dict[str, Any] = {
        "url": args.url,
        "proxy_used": bool(proxy),
        "ts": int(time.time()),
    }

    # Proxy check (non-fatal)
    report["proxy_check"] = verify_proxy(proxy)

    # Detect
    try:
        info = detect_recaptcha(args.url, proxy=proxy, timeout=args.timeout)
    except Exception as e:
        info = RecaptchaInfo(found=False, page_url=args.url, notes=[f"Detection fetch failed: {e}"])
    report["detection"] = info.to_dict()

    sitekey = args.sitekey or info.sitekey
    action = args.action or info.action or "submit"
    report["resolved_sitekey"] = sitekey
    report["resolved_action"] = action

    if args.detect_only:
        report["status"] = "detected_only"
        out = json.dumps(report, ensure_ascii=False, indent=2)
        print(out)
        if args.output:
            with open(args.output, "w", encoding="utf-8") as f:
                f.write(out + "\n")
        return 0

    if not sitekey:
        report["status"] = "no_recaptcha_sitekey_found"
        report["message"] = (
            "No reCAPTCHA v3 sitekey detected on the target page (or same-origin JS). "
            "If the page actually uses v3, pass --sitekey and --action manually."
        )
        out = json.dumps(report, ensure_ascii=False, indent=2)
        print(out)
        if args.output:
            with open(args.output, "w", encoding="utf-8") as f:
                f.write(out + "\n")
        # exit 2 = no captcha found / nothing to solve (not a crash)
        return 2

    # Solve
    solve = solve_v3_with_browser(
        page_url=args.url,
        sitekey=sitekey,
        action=action,
        proxy=proxy,
        timeout_ms=args.timeout * 1000,
        headless=not args.headed,
        user_agent=DEFAULT_UA,
    )
    report["solve"] = solve
    report["status"] = "solved" if solve.get("ok") else "solve_failed"

    out = json.dumps(report, ensure_ascii=False, indent=2)
    print(out)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as f:
            f.write(out + "\n")

    return 0 if solve.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
