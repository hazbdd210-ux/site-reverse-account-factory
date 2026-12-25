# Vercel Challenge v2 — detection, protocol, and browser clearance

Live-tested on `chat.together.ai` on **2026-12-25**; audited user-supplied CLI.
**TL;DR:** the pure-Python solver in that script is **broken** live (POST returns
HTTP 400 / 705 / 708; no `_vcrcs`). Clearance works by letting a **real browser**
run Vercel's v2 loader + WASM, then exporting the `_vcrcs` cookie to the HTTP
client. The legacy solver is kept below only for recognition and token
diagnostics — do not use it as a solver.

Labels: **[live]** = directly observed in the 2026-12-25 audit; **[code]** = read
from the audited CLI / challenge assets, not proven live; **[unknown]** =
observed, but mechanism or meaning was not established.

## 1. Detection

- **[live]** A challenged request returned **HTTP 429** with `x-vercel-mitigated: challenge` and
  `x-vercel-challenge-token: 2.<epoch>.<window>.<base64-payload>.<signature>` (309 bytes observed).
- The script also treats **HTTP 403** as a challenge when the token header is present (`Session.open`).
  Expect 403 or 429; live only saw 429.
- Challenge assets live under `/.well-known/vercel/`: `security/static/challenge.v2.min.js`,
  `challenge.v2.wasm` (loaded by that JS, same static directory), and
  `POST security/request-challenge`. Success sets cookie **`_vcrcs`**.
- Apply to Vercel-hosted sites that enable this challenge; detect from response headers rather than a
  stale hardcoded rule. Challenge issuance depends on IP/UA (see §5).
- **[live]** No challenge is not the same as reusable clearance: on a residential IP the page returned
  HTTP 200 with no cookies and no `_vcrcs`.

## 2. Token structure (diagnostic only)

Shape **[live]** (example lengths; base64 padding may be omitted):

```text
2.<10-digit epoch-like seed>.<window>.<base64-payload>.<32-hex signature>
```

Observed parts: `['1', '10', '2', '260', '32']` chars → 309 total. `parts[1]` is a Unix-seconds-looking
integer (the script calls it `seed`); `parts[2]` was `60` (whether seconds/TTL/window is **[unknown]**);
`parts[4]` is 32 hex chars. Never forge or manually craft a token; parse only for diagnostics.

The base64 payload (194 bytes when `rounds=3`) splits on `;` into **[live]**:

| Index | Shape | Script label / notes |
|---|---|---|
| 0 | 32 hex chars | purpose **[unknown]** (looked constant-ish early; differed in a later capture) |
| 1 | 8 hex chars | `prefix` in the script; used in the legacy PoW hash |
| 2 | 40 hex chars | `target` in the script; initial digest material |
| 3 | decimal, e.g. `3` | `rounds` |
| 4 | `<pop>::<seed>-<id>-<hash>` | edge metadata (`fra1::` / `arn1::` observed) |
| 5 | binary remainder | non-ASCII signature bytes (46 B in one capture) |

The `prefix` / `target` names are the script's labels, not verified server semantics. The script splits
with `maxsplit=4`, so fields 0–3 are separate (`prefix`=1, `target`=2, `rounds`=3) and field 4 holds
the edge metadata followed by the remaining binary bytes; the table's index 5 applies only to a full
split. Field lengths may vary; treat everything except `2` and decimal rounds as opaque.

## 3. Current protocol (v2, 2026-12-25)

1. **[live]** Request hits the edge → challenge headers (429 observed live; 403 also possible) + token. The token belongs to this challenge;
   reuse it only immediately and only on this host.
2. **[live]** Browser loads obfuscated `challenge.v2.min.js` (48,097 B; `application/javascript`,
   `cache-control: private, no-store, max-age=0`) and `challenge.v2.wasm` (504,346 B;
   `application/wasm`, same no-store caching).
3. **[code]** Loader starts a worker (`onmessage({data:{port}})`), enters via `wo({token, version:'2'})`,
   and instantiates the WASM. It is Go (`gojs`, `wasi_snapshot_preview1`; package
   `github.com/vercel/proxy/services/https-terminator/requestchallenge/v2/solver`; exported `Solve` /
   `main.solveResponse`).
4. **[code]** JSON field strings found in the WASM/loader: `version`, `browserFailure`, `canvasDigest`,
   `webgl`, `signals`, `mouseAtProbe`, `timingsUs`, `badInfo`, `solution`, `telemetry`
   (`TelemetryFrameBase64URL`). These are browser-signal / proof fields; the exact schema and what is
   mandatory were not reversed.
5. **[live]** The worker POSTs the proof:

   ```http
   POST /.well-known/vercel/security/request-challenge HTTP/2
   x-vercel-challenge-token: <token>
   x-vercel-challenge-solution: <solution>
   x-vercel-challenge-version: 2

   <binary proof body>
   ```

   The Node sandbox capture produced a **144-byte** proof body; the real browser also posted a
   **non-empty binary body** (exact length and `content-type` not recorded in either capture).
6. **[live]** Success was **HTTP 204** with `set-cookie` including **`_vcrcs`** on the target host; retry
   the original request with that cookie, after which the page loaded normally.

### Observed solution formats (important)

- **[live] Real Chromium:** solution was three 16-hex nonces joined by `;` with **no prefix**
  (`<hex16>;<hex16>;<hex16>`). POST → **204**, `_vcrcs` set.
- **[live] Node-run real loader + WASM** in a VM with mocked `navigator` and no browser signals returned
  **`3.0;<hex16>;<hex16>;<hex16>`** and a 144-byte body; POST with a fresh token (age < 1 s) → **705**.
- **[unknown]** Why the prefix differs and why Node was rejected. Evidence does not isolate prefix
  formatting, missing browser telemetry, UA/TLS binding, or anything else. Do not hand-edit the prefix
  and do not replay a Node-generated proof.

## 4. Legacy pure-Python solver in the audited CLI — DO NOT USE

**[code]** Fixed-round PoW implementation:

- `MULTIPLIERS = (498787, 533737, 619763, 708403, 828071)`.
- `_challenge_fields(token)`: `seed = int(parts[1])`; base64-decode `parts[3]`; take fields 1, 2, 3 as
  `prefix`, `target`, `rounds`.
- `solve_challenge(token)`: `current = target[seed * MULTIPLIERS[seed % 5] % 36:]`. For round `i`:
  `want = current[:4]`; start a 64-bit counter from `sha256(token + i.to_bytes(2,'big'))[:8]`, format
  as 16 hex chars, increment until `sha256(prefix + nonce).hexdigest()[:4] == want`; append nonce;
  update `current = digest[seed * MULTIPLIERS[i % 5] % 60:]`. Returns nonces joined by `;` (no
  `3.0;` prefix). Solved ~2.04 s on Termux (~14k/99k/18k tries across 3 rounds), 0.2–0.4 s on the VPS.
- **Live result: FAILED.** `challenge_headers` POST (token/solution/version `2`, `content-length: 0`,
  empty body, Chrome-ish UA/referer) returned **HTTP 400** on Termux and the VPS; other urllib
  Chrome-UA variants returned **HTTP 705 / 708**; **no `_vcrcs`** was ever obtained. `force_clearance()`
  (curl UA, separate jar, same solver) solved in 5.93 s and also returned no `_vcrcs`.
- `Session.prime()` on the VPS got challenged, ran the solver, then raised
  `CliError: Challenge solution rejected (HTTP 400)`. The script's `info` label "Vercel solved locally
  (PoW)" is misleading. Keep this code only for token recognition and diagnostics.

## 5. Working approach: real browser, then export the cookie

1. Open the target in a real browser (Playwright Chromium or Camoufox) and let the site's own JS fetch
   the v2 loader/WASM and solve. Do not intercept or replace the solver.
2. Wait until the page is ready **and** `_vcrcs` exists in `context.cookies()`. `_vcrcs` is `httpOnly`
   in the live capture, so `document.cookie` will not show it.
3. Export cookies to a jar (Netscape file or `storage_state`) and use it in the HTTP client. Keep the
   same egress IP and a matching `User-Agent`; avoid replaying with `curl/8.5.0` or bare urllib UA.
4. **[live]** On the VPS, headless Chromium loaded the page in 10.1 s: title "Together Chat", one
   textarea, `_vcrcs` on `chat.together.ai` plus `_ga*` and Clerk/Cloudflare app cookies. The script's
   `Engine.start()` also reached ready (3.7–3.9 s) and a guest send worked; its Python
   `_refresh_clearance()` fallback is unusable because `force_clearance()` returned no cookie.
5. **[live]** Challenge issuance varied by IP/UA: full Chrome-like headers via `Session.prime()` got
   HTTP 200 / 103,509 B / no challenge / 0.66 s on Termux (residential), while the same call on the
   Hetzner VPS got a challenge. The browser still cleared it on the VPS. Test on the actual egress
   host; never conclude "no challenge" from one environment.
6. **[live]** `_vcrcs` attributes from the VPS capture: `domain=chat.together.ai`, `path=/`,
   `httpOnly=true`, `secure=true`, `sameSite=None`, `expires ≈ issue + 58 min` (so clearance lasts
   about an hour; still refresh it on 429 rather than caching for a day).
7. **Tested helper:** `assets/templates/vercel_clearance.py` implements steps 1–3 (waits for `_vcrcs`,
   writes cookies JSON mode 0600, optional `--executable` for the Playwright revision mismatch, optional
   `--print-cookie-header` for the single clearance cookie; it does not export a Netscape jar). Live
   VPS run 2026-12-25: `ok:true`, `_vcrcs` found in ~1.0 s.

### Generic Playwright clearance snippet

```python
# pip install playwright && python -m playwright install chromium
import os, time, http.cookiejar, urllib.request
from pathlib import Path
TARGET = os.environ.get("TARGET_URL", "https://target.example/")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36")

def browser_clearance(ready_selector=None, timeout_s=45, require_vcrcs=True):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True,
            args=["--disable-blink-features=AutomationControlled"])
        try:
            ctx = browser.new_context(user_agent=UA, locale="en-US",
                timezone_id="UTC", viewport={"width": 1360, "height": 950})
            page = ctx.new_page()
            try:
                resp = page.goto(TARGET, wait_until="domcontentloaded", timeout=90000)
                if resp:
                    print("initial:", resp.status, resp.headers.get("x-vercel-mitigated"))
            except Exception as exc:
                print("goto warning (challenge may reload):", exc)
            vc, deadline = None, time.time() + timeout_s
            while time.time() < deadline:
                vc = next((c for c in ctx.cookies() if c["name"] == "_vcrcs"), None)
                ready = ready_selector is None or page.locator(ready_selector).count() > 0
                if vc and ready:
                    break
                page.wait_for_timeout(500)
            cookies = ctx.cookies()               # includes httpOnly cookies
            Path("session").mkdir(exist_ok=True); ctx.storage_state(path="session/storage_state.json")
        finally:
            browser.close()
    if require_vcrcs and not vc:
        raise RuntimeError("no _vcrcs: challenge not cleared; check IP/UA/browser")
    return cookies

def export_netscape(cookies, path):
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    lines = ["# Netscape HTTP Cookie File", ""]
    for c in cookies:
        dom = c["domain"]
        sub = "TRUE" if dom.startswith(".") else "FALSE"  # jar asserts TRUE iff dot
        exp = max(int(c.get("expires") or 0), 0)          # Playwright -1 = session
        sec = "TRUE" if c.get("secure") else "FALSE"
        ho = "#HttpOnly_" if c.get("httpOnly") else ""
        lines.append("\t".join([ho + dom, sub, c.get("path") or "/", sec,
                                str(exp), c["name"], c["value"]]))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8"); os.chmod(path, 0o600)

if __name__ == "__main__":
    export_netscape(browser_clearance(), "session/cookies.txt")
    jar = http.cookiejar.MozillaCookieJar("session/cookies.txt")
    jar.load(ignore_discard=True, ignore_expires=True)
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    req = urllib.request.Request(TARGET, headers={"user-agent": UA})
    with opener.open(req, timeout=45) as r:
        print("status:", r.status, "bytes:", len(r.read()))
```

Cookie / snippet notes:

- `ready_selector` is site-specific (e.g. a visible form/textarea) to avoid racing the reload. On an IP where the first response is HTTP 200 with no challenge, `_vcrcs` may legitimately be absent; check the initial status/headers too. A challenge may navigate/reload, so catch `page.goto()` exceptions and keep polling `ctx.cookies()` on the same context.
- Cookie export preserves `domain`/`path`/`secure`; `MozillaCookieJar` asserts the Netscape include-subdomains flag is `TRUE` iff the domain starts with `.`. Playwright `expires=-1` becomes `0` (session); load with `ignore_discard=True, ignore_expires=True`. Keep jars chmod 0600 and out of git; never log cookie values, tokens, or solutions.
- If headless Chromium is rejected on a stricter IP, try headed Chromium under `xvfb-run` or Camoufox; the live VPS clearance worked headless, so do not assume headed is always required.

## 6. Pitfalls

- **Token/UA/TLS/IP binding:** the token belongs to one request context; reusing it later, from another UA, or from a different HTTP/TLS stack likely fails. Browser and HTTP client should share egress IP and UA. Do not read every 400/705/708 as "expired token".
- **Token freshness:** `parts[1]` is epoch-like and `parts[2]` was `60`; exact TTL was not measured. Keep the 429 → solve → POST gap to seconds; never queue tokens.
- **`_vcrcs` is httpOnly:** verify via `context.cookies()` / jar, not `document.cookie`; check the domain matches the request host.
- **Don't replay Node proofs:** real loader + WASM in Node still got 705 with a fresh token; the edge checks more than nonce formatting/timing.
- **Solution prefix:** browser = `h;h;h`; Node = `3.0;h;h;h`. Do not hand-edit the prefix or assemble nonces in Python; let the browser JS emit it.
- **705 / 708 meanings are unknown:** report the HTTP status (and safe headers such as `x-vercel-mitigated`, never token/cookie values) and stop; do not guess semantics or blindly retry.
- **Success check:** observed success is 204 + `_vcrcs`; log both. A 200 page with no `_vcrcs` may simply mean no challenge was issued on that IP.
- **Version drift:** header `x-vercel-challenge-version: 2`, assets `challenge.v2.*`; future versions may change paths/fields. Detect from response/network rather than assuming `2` forever.
- **WASM MIME/cache:** `application/wasm`, `no-store`; preserve both if you mock/cache the asset.
- **Retry discipline:** `Session.open` retries once on 403/429 with a token; drain the error body (`e.read()`) before retrying, and treat a second challenge as failure.
- **Playwright packaging:** the audit host expected Chromium rev 1260 while 1248 was installed (symlinks used); a missing `chrome` channel fell back to bundled Chromium. Run `python -m playwright install chromium` and check launch logs.

## 7. Evidence table (live tests, 2026-12-25)

| Test | Where | Result |
|---|---|---|
| `GET /` bare urllib UA `Chrome/146` | Termux | 429, `x-vercel-mitigated: challenge`, token len 309 |
| `Session.prime()` full Chrome-like headers | Termux (residential) | 200, 103,509 B, no challenge, no cookies, 0.66 s |
| `Session.prime()` same headers | Hetzner VPS | challenge issued; legacy solver then HTTP 400 |
| Legacy solver + `challenge_headers` POST | Termux and VPS | HTTP 400; other urllib Chrome-UA variants 705/708; **no `_vcrcs`** |
| `force_clearance()` (curl UA jar) | Termux | solved 5.93 s; no `_vcrcs` |
| Real Playwright Chromium loads `/` | VPS | auto-solved; POST 204; solution 3×16-hex `;`-joined, no prefix; non-empty binary body; `_vcrcs` set |
| Browser page readiness | VPS | 10.1 s; title "Together Chat"; 1 textarea; `_vcrcs` + app cookies |
| Loader + WASM in Node VM, no browser signals | Local sandbox | `3.0;<hex16>;<hex16>;<hex16>`, 144-byte body; POST 705 (token age < 1 s) |
| Challenge asset fetch | Live | JS 48,097 B; WASM 504,346 B; both `private, no-store, max-age=0` |
| Script `Engine.start()` / guest send | VPS (Playwright) | start 3.7–3.9 s; guest reply OK in 1.8 s (login untested) |

## 8. What to reimplement vs what NOT to copy from the audited CLI

Source: user-supplied third-party single-file CLI (78,035 B, ~1,500 lines; audit
copy kept outside the skill/repos; static audit found network hosts limited to `chat.together.ai`,
`clerk.chat.together.ai`, and derived Vercel endpoints; no credential storage or obvious
exfiltration). Treat it as untrusted third-party code; do not import/execute or copy code from
it. Reimplement from the **protocol and behavior** described above instead.

**Reimplement from the protocol:** detection + single-retry shape (on 403/429 inspect the
token header, drain the body, retry once); token parser for diagnostics only (tolerant base64
padding, never log values); cookie plumbing (raw/JSON/Netscape import, chmod 0600,
`MozillaCookieJar` with `ignore_discard/expires`); browser-ready loop idea and realistic context
settings (UA, locale, timezone, viewport, `--disable-blink-features=AutomationControlled`,
bundled Chromium fallback); cookie injection fed only with a browser-produced `_vcrcs`.

**Do NOT copy:** `MULTIPLIERS`, `solve_challenge`, `challenge_headers`, `Session.solve`, and
`force_clearance` as a solver/clearance producer (failed live: 400/705/708, no `_vcrcs`); the
empty-body `content-length: 0` POST and JS-referer + Chrome-UA combo as a browser-proof substitute;
`Engine._refresh_clearance` as a working fallback (calls broken `force_clearance`); hardcoded
`x-vercel-challenge-version: '2'` without checking the challenge response; stale fingerprinted
headers (`Chrome/146`, `sec-ch-ua`) as proof of browser identity; site-specific bits
(`textarea[placeholder="Ask anything"]`, model-selector IDs, locale `ar`, timezone `Asia/Riyadh`,
Clerk/Kasada handling); and the misleading `info` label "Vercel solved locally (PoW)".
