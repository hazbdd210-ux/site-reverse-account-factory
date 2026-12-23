# better-auth passwordless email OTP flows

Many new sites use **better-auth** with email OTP (no password). Seen on
nanobanana3ai.cloud. Detect it from `/api/auth/...` paths in the JS bundle or
`Set-Cookie: __Secure-better-auth.session_token=<token>.<sig>`.

## Endpoints (typical)

| Step | Request | Notes |
|---|---|---|
| Send code | `POST /api/auth/email-otp/send-verification-otp` body `{"email","type":"sign-in"}` | May return `{"code":"CAPTCHA_REQUIRED"}` → solve Turnstile and retry with header `x-captcha-response: <token>` |
| Sign in | `POST /api/auth/sign-in/email-otp` body `{"email","otp":"123456"}` | Response `{token, user}` + `Set-Cookie: __Secure-better-auth.session_token=...` |
| Session | `GET /api/auth/get-session` | `{session, user}` or `null` |
| Balance | `GET /api/credits/balance` | `{balance, userId, modelTrial?}` |
| Billing | `GET /api/billing/me` | plan/subscription info |

Send `Origin` + `Referer: <base>/text-to-image` (or `/login`), gzip accepted,
`Accept: application/json`.

## Cookies

- Cookie name: `__Secure-better-auth.session_token`; value looks like
  `<token>.<base64 signature>` and is URL-encoded (`%2F`, `%2B`, `%3D`).
- Store the raw `Set-Cookie` pair and reuse as a `Cookie:` header.
- urllib may not retain `Secure` cookies for manually built requests; add a
  `CookieJar` + fallback manual `Cookie` creation helper if needed.

## Error shapes

- HTTP 200 with `{"code":"CAPTCHA_REQUIRED","message":"..."}` → solve captcha.
- `{"code":"OTP_SEND_LIMITED"}` / `OTP_SEND_RATE_LIMITED` with `retryAfter` →
  sleep and retry; keep per-email and per-IP pacing.
- `DISPOSABLE_EMAIL` / `INVALID_EMAIL` / `"Invalid email"` / `"not accepted"`
  → temp-mail domain rejected: generate a **new address** (up to 5 tries).
- `INVALID_OTP` / `OTP_EXPIRED` → resend verification OTP once, then re-poll.
- Some sites reject Gmail `+alias` / dot aliases ("Email aliases are not
  supported") — default to Emailnator `type=1` (domain addresses).

## OTP extraction from email

- Subject often `<code> is your <site> sign-in code` (or similar).
- `extract_otp`: find a 6-digit code near keywords
  (`code|otp|pin|verify|confirm|sign-in|كود|رمز`), else strip HTML tags and
  fall back to the first standalone 6-digit number.
- Poll inbox every ~4s with a timeout (~120s); skip existing message ids.

## Signup verification loop (working pattern)

1. `mail.generate(types=[1])`
2. `send_otp(email)` → handle `CAPTCHA_REQUIRED` (solve, verify egress IP,
   retry with header) and `RateLimited` (sleep `retryAfter`)
3. wait for inbox message, extract OTP
4. `signin_otp(email, otp)` → on `INVALID_OTP`/`OTP_EXPIRED`, resend once
5. `credits()` + optional `/api/auth/get-session` to confirm `user` and
   `emailVerified`
6. Save `email<TAB>cookie` in `accounts.txt` and full JSON record in
   `accounts.jsonl`.
7. New accounts commonly start with a small credit balance (6 on
   nanobanana3ai.cloud) plus a model-specific free trial (`modelTrial` in
   `/api/credits/balance`).
   **2026-12-23 update (nanobanana3ai):** new accounts get `signupHold:
   {gift:false, trial:true}` and `modelTrial: {remaining:0, reason:"not_eligible"}`
   → only the 6 credits are usable (no free trial; nano-banana-3 1k = 10 cr is out
   of reach). Always read `signupHold`/`modelTrial` from `/api/credits/balance`
   before choosing a model.

## Check "is captcha even required?"

Historically (2026-12-20 run) the nanobanana OTP request succeeded without any
`CAPTCHA_REQUIRED` and the solver stayed dormant. **2026-12-23 update:** the site
now sets `VITE_OTP_CAPTCHA_EVERY_SEND:"true"` — send-otp ALWAYS requires a
Turnstile token (`x-captcha-response`) and the sitekey is unchanged. So keep the
solver as a fallback AND check the site config/bundle: when the widget is
rendered unconditionally, solve proactively with the right `action`.
Don't gate account creation on a browser being installed unless the API/site
actually asks.
