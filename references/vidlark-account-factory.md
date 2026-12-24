# Vidlark (vidlark.ai) — account factory + API client + CLI

Repo: `hazbdd210-ux/vidlark` (private; staging copy `~/repos-separate/vidlark/`). Live-tested
2026-12-23/24 on the VPS (direct, no proxy): account created → verified → 103 credits →
`flux-2-pro` image generated.

## Files

| File | Purpose |
|---|---|
| `vidlark_auto_accounts.py` | Account factory: Emailnator → `/api/device` fingerprint → signup → Turnstile `/api/human` → verify link → login → daily check-in → save `accounts/accounts.txt` + `.jsonl` |
| `vidlark_auth.py` | `VidlarkAuthClient` + `FastTurnstileSolver` (Camoufox explicit render) |
| `vidlark_images.py` | Post-signup client: credits, check-in, upload, generate (image/video), task status, download, API keys |
| `vidlark.py` | Unified CLI (`models`, `price`, `balance`, `checkin`, `generate`, `edit`, `upload`, `status`, `download` ...) |
| `proxy_config.py` | `ProxyConfig`, `Socks5HttpBridge`, `probe_proxy`, `fetch_public_ip` |
| `vidlark_catalog.json` | Cached model catalog (56 models: 29 video, 27 image) |
| `emailnator.py` | Minimal temp-mail client (`EmailnatorMini`) |
| `tests/test_auth.py` | Offline unit tests (21 tests) |

## Captured flow

1. `GET /api/config/public` → `{turnstile_site_key: 0x4AAAAAAFTfSh3zaXmlLvrh,
   email_verification_enabled: "true", gift_withheld, visitor_country}`
2. `POST /api/device {fp: sha256hex, visit: {page, query, referrer, utm}}` → `{id: d_...}`
   + cookies `vl_did`, `vl_fp` (gift flag in `gifted`).
3. `POST /api/human {token}` (Turnstile token) → human-check cookie; without it signup /
   send-verification answer HTTP 403 `HUMAN_CHECK_REQUIRED`.
4. `POST /api/auth/sign-up/email {name, email, password, callbackURL}` (better-auth).
5. `POST /api/auth/send-verification-email {email, callbackURL}` (needs human check).
6. Mail "Verify your email for Vidlark" → link `/api/auth/verify-email?token=...` → GET →
   302 to `/` (error `/?error=INVALID_TOKEN` on failure).
7. `POST /api/auth/sign-in/email {email, password}` (403 `EMAIL_NOT_VERIFIED` before step 6).
8. Checks: `GET /api/auth/get-session`, **`POST /api/user/is-email-verified`** (GET → 405!),
   `GET /api/credits`, `GET /api/user/info`, `GET/POST /api/user/checkin`.
9. Save: `accounts/accounts.txt` (`email<TAB>password<TAB>cookie`) and `accounts.jsonl`.

## Email rules (important)

- **Disposable domains are rejected**: `tmpmailtor.com` → *"Please sign up with a permanent
  email address."* Treat this message as an email rejection and retry the next address/type
  (`permanent email` was added to the rejection matcher).
- Emailnator types: `3` = dotGmail (`first.last@gmail.com`) works and is the best default;
  `8` = googlemail; `2` = plusGmail (`+tag`, avoid); `1` = domain (rejected).
  Default order in the repo: `3,8,2,1`; 5 attempts cycle through types.
- New account credits: **100 signup gift + 3 check-in day 1 = 103**. The signup gift depends
  on the email domain / network (`gift_withheld` in `/api/config/public`).

## Turnstile (local Camoufox)

- Sitekey from `/api/config/public` (`0x4AAAAAAFTfSh3zaXmlLvrh`).
- Explicit render at the **origin root** (`page.route(origin + "/", fulfill)`, never `**/*`),
  click checkbox at `box.x+20, box.y+height/2`, read token from
  `input[name=cf-turnstile-response]` DOM node. Solved in ~7–7.5 s on the VPS (direct IP).
- Camoufox kwargs: `geoip=<exit ip>`, `canvas_noise=False` (TypeError fallback for old
  camoufox), proxy = `{"server": "socks5://host:port", "username": ..., "password": ...}`.
  Do **not** route the browser through the local HTTP bridge (HTTP proxy causes LeakWarnings
  and the cloudflare trace IP check failed with `NS_ERROR_PROXY_CONNECTION_REFUSED` on ipfoxy
  HTTP); urllib keeps using the SOCKS→HTTP bridge while Camoufox talks SOCKS5 directly.
- `solve()` reads the page egress IP via `https://www.cloudflare.com/cdn-cgi/trace`; the
  factory compares it with the urllib exit IP (`_check_proxy_ip`) and aborts on mismatch.

## Credits / generation (measured 2026-12-24)

- `flux-2-pro` image 1k = 30 credits → **succeeded** on gift credits (webp downloaded;
  balance 103 → 73).
- **Video models are plan-gated**: `seedance-1-5-pro` and `wan-3-0` answered
  `"… needs a plan or a credit pack"` even with 103 credits. Image models 30–55 cr work.
- Catalog: 27 image models (10–110 cr; most 30–55; `flux-2-pro` 1k = 30 was the one
  live-tested), 29 video models (1.6–585 credits/second, `minPrice` 8–1000). Audio spec
  variants (`720p-audio` etc.) are normal specs in `vidlark_catalog.json`.
- Payload builder: video `mode` in `text|image|reference|motion`; motion requires
  `video=` / `video_url=` (CLI flags `--video`, `--video-url`; auto-selects motion when a
  video is given and the model supports it).

## Proxy / config

- `.env.example`: `VIDLARK_PROXY` (`socks5h://user:pass@host:port`), `VIDLARK_PROXY_SID`,
  `VIDLARK_EMAIL`, `VIDLARK_PASSWORD`, `VIDLARK_COOKIES`, `EMAILNATOR_BASE_URL`.
- `ProxyConfig.from_url` handles ipfoxy `-sessid-<name>-ttl-NN` usernames: replaces the
  name with the normalized per-account sid and keeps `-ttl-NN` (does not append `-sid-`).
  `ProxyConfig.browser_proxy` returns the direct SOCKS5 dict (`socks5://host:port`).
- Proxy fallback: `probe_proxy()` failing → run direct; env `VIDLARK_PROXY_SID` is ignored
  in that case (only an explicit `--proxy-sid` without proxy is an error).
- Emailnator fallback to direct only on proxy-level errors (URLError/timeout/OSError,
  HTTP 407/502/504) — not on target 4xx/5xx.
- 2026-12-23/24: both ipfoxy (`gate-sg.ipfoxy.io:58688` http and socks5h) and op.wtf were
  unreachable from the VPS; direct Hetzner IP worked (`country=FI`).

## CLI sign-in

- `VidlarkClient._signin` retries sign-in through `_solve_human()` when the site answers
  `HUMAN_CHECK_REQUIRED`; used for `--email/--password` on every CLI command.
- `make_client()` mirrors the factory: direct SOCKS browser proxy + `geoip=<exit ip>`.

## Deliverables

Run: `python vidlark_auto_accounts.py -n 1 -v --verify-timeout 180` (account factory),
`python vidlark.py generate --account 1 --model flux-2-pro --spec 1k --prompt "..." --out out`
(image). Tests: `python -m unittest discover -s tests -v` (21 tests).
