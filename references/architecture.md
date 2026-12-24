# Canonical architecture

## Constants

```python
BASE_URL = os.environ.get("SITE_BASE_URL", "https://example.com")
TURNSTILE_SITEKEY = "0x..."  # from page or network
_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
```

## Error hierarchy

```python
class SiteError(Exception): ...
class ApiError(SiteError):
    def __init__(self, message, status=None, payload=None, url="", code=None): ...
class CaptchaRequired(ApiError): ...
class EmailNotConfirmed(ApiError): ...
class RateLimited(ApiError): ...
```

## Result dataclasses

```python
@dataclass
class SignupResult:
    success: bool
    email: str
    requires_verification: bool = False
    message: str = ""
    data: Dict[str, Any] = field(default_factory=dict)
    raw: Dict[str, Any] = field(default_factory=dict)

@dataclass
class Account:
    email: str
    password: str
    created_at: str
    requires_verification: bool = False
    verified: bool = False
    verify_link: Optional[str] = None
    verify_code: Optional[str] = None
    signup_raw: Dict[str, Any] = field(default_factory=dict)
    error: Optional[str] = None
```

## FastTurnstileSolver (persistent browser)

- Launch once with **Camoufox** (`from camoufox.sync_api import Camoufox`;
  lazy import so code works without browsers installed). Patchright /
  playwright were unreliable on some Turnstile widgets (blank/stuck).
- Serve explicit-render HTML under target origin via `page.route` with a
  duplicate-render guard + error callback; pass the widget `action` the site's
  bundle uses (e.g. `action:"signup"` for protoface — a token without it is
  rejected `challenge_failed`)
- The render callback must ALSO write the token into a hidden
  `<input name="cf-turnstile-response">`; poll that DOM input (~60 attempts,
  `page.evaluate` runs in an isolated world and cannot see `window.turnstileToken`);
  optional checkbox click inside `challenges.cloudflare.com` iframe at
  `box.x + 20, box.y + height/2`
- Thread-safe lock; close() stops browser; save debug screenshot on failure
- Invoked lazily on `CAPTCHA_REQUIRED` OR proactively when the signup page always
  renders the widget (check the bundle/signup-config); retry request with
  `x-captcha-response` / `turnstileToken`
- When proxied, compare browser public IP vs urllib public IP as a diagnostic
  (burnt proxy); tokens are not universally IP-bound — test cross-IP portability
- See `references/cloudflare-turnstile-camoufox.md` and `references/turnstile-remote-solver.md`

## Proxy layer (optional but common)

- `ProxyConfig(scheme, host, port, username, password, session_id)`:
  `from_url(value, session_id)` normalizes sid to `[A-Za-z0-9]`; exposes
  `playwright` dict (split server/username/password) and `urllib` dict
  (raises for socks5h).
- `Socks5HttpBridge`: threaded local HTTP CONNECT proxy on `127.0.0.1:0`
  dialing through pysocks with the sticky username/password, so Camoufox and
  urllib share one exit IP per account.
- Fresh sticky session per account (`<prefix>-1`, `<prefix>-2`, ...); close
  bridge/clients after each account. Details: `references/proxy-and-bridge.md`.

## Auth client

- urllib-based request() with cookie jar, gzip, retries, backoff
- better-auth OTP: `send_otp(email, captcha_token=None, language="en")`,
  `signin_otp(email, otp) -> SigninResult`, `get_session()`, `credits()`,
  `billing()`, `session_cookie_header()`
- Failure codes handled: `CAPTCHA_REQUIRED`, `OTP_SEND_LIMITED` /
  `OTP_SEND_RATE_LIMITED` (+ `retryAfter`), `DISPOSABLE_EMAIL` /
  `INVALID_EMAIL`, `INVALID_OTP` / `OTP_EXPIRED`
- Also works as a thin session-cookie client for post-signup APIs (credits,
  server functions, uploads). See `references/better-auth-otp.md`.

## Post-signup API clients (optional)

When the user asks for actions after signup (generate content, edit images,
query account data):
- Prefer the site's own HTTP APIs with the saved session cookie over browser
  automation.
- TanStack Start sites: server functions at `/_serverFn/<hash>` with Seroval
  bodies; discover hashes/schemas from JS chunks; see
  `references/tanstack-seroval-api.md`.
- Include a codec module, typed errors with machine-readable `.code`, live
  read-only checks first (quote/trial/table/status with bogus id), then a
  single live call (free trial first) asserting credits spent.
- Downloads may need Cookie + Referer on same-origin `/api/storage/file`
  endpoints; handle relative URLs and derive file extension from `key`.

## Auto creator loop

1. mail.generate()
2. send OTP (check bundle/signup-config: solve proactively with the matching widget
   `action` when the widget is unconditional, else lazily on `CAPTCHA_REQUIRED`; IP
   consistency check is site-dependent)
3. wait_for_message → extract OTP (link/code)
4. signin OTP (resend once on INVALID_OTP/OTP_EXPIRED)
5. verify session + balance; append Account to jsonl + txt
6. delay between accounts; fresh sticky proxy sid + bridge per account
7. rejected temp-mail domain → new address (up to 5 tries)

## CLI flags (standard)

-n/--count, --delay, --out, --verify-timeout, --poll, --headed, -v/--verbose,
--email-types, --proxy, --proxy-sid, --json (for post-signup API clients)

## Config & standalone repo conventions (2026-12-23/24)

- Every project folder ships `.env.example` with placeholders only (`PROXY`, `PROXY_SID`,
  `TURNSTILE_SOLVER_URL`, `TURNSTILE_API_KEY`, account email/password, API key) + `.gitignore`
  covering `.env`, `accounts/`, `accounts.jsonl`, `accounts.txt`, `*keys*`, `outputs/`.
  Scripts read env vars (`os.environ.get`) and/or matching CLI flags; no credentials in defaults
  or docstrings (`AEON_PROXY_USER/PASSWORD` instead of hardcoded users).
- Standalone project repos contain the project code only (scripts, tests, README, config example,
  LICENSE, .gitignore) — Cloudflare Workers/Pages stay in their own folders, not mixed into the
  project repos, and `*.pages.dev` links are not part of the project README.
- `accounts.txt` formats differ per project: vidlark `email<TAB>password<TAB>cookie`,
  veo3 `email:password`, nanobanana3 `email<TAB>cookie`. CI redaction must split on the actual
  separator and use an allowlist for JSONL fields (never upload raw `accounts_out/`).
