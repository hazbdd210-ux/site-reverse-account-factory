# Capture checklist (run before writing code)

## Browser setup

1. Open target homepage
2. Open signup / register / get-started
3. Enable network capture (includeNetwork=true)
4. If SPA modal, click through until email/password fields appear

## Record for every auth request

- Full URL (scheme + host + path + query)
- Method (POST/GET)
- Request headers (especially content-type, origin, referer, authorization, cookie)
- Request body (raw JSON or form)
- Response status
- Response body (first 2–4 KB)
- Set-Cookie values

## Captcha

- Search page HTML / network for turnstile, recaptcha, hcaptcha
- Extract sitekey (data-sitekey or sitekey: in JS)
- Note render mode (explicit / implicit / managed)
- **Widget options in the bundle**: grep JS chunks for `turnstile.render(` /
  `action:` near `sitekey` — record the `action` (protoface: `"signup"`) and any
  `cdata`. A token solved without the page's action is rejected `challenge_failed`.
- **How the site stores the token**: does it write `input[name=cf-turnstile-response]`
  (DOM-readable) or keep it only in React state via the callback (protoface →
  generic page solver cannot see it; use explicit render + action)?
- Is the widget rendered unconditionally on the signup page (solve proactively)
  or only after a `CAPTCHA_REQUIRED` API response (lazy solver)?
- Note any extra anti-bot form fields the real page sends (protoface register:
  `displayedTermsVersion:"2026-12-04"`, `eventId:<uuid>`).

## Verification

- After signup, check response for requiresVerification / message
- Poll temp inbox; save full email HTML once
- Regex candidates for links and 4–8 digit codes

## Negative cases

- Wrong password / existing email responses
- Rate-limit status codes (429, 403)
- Captcha-required error shape

## OAuth detection

If only "Sign in with Google/Microsoft" and no email register form:
→ mark OAuth-only, do not invent email signup endpoint

## Output of capture phase

Short table:

| Item | Value |
|------|-------|
| Signup URL | |
| Body shape | |
| Sitekey | |
| Verify type | link / otp / none |
| Auth model | email-api / form / oauth-only |

## When browser network capture is unavailable (SPA / TanStack Start bundles)

1. `curl` the page HTML; collect every `<script src>` / preload `<link>`
   asset (hashed filenames like `index-XXXX.js`, `generate-XXXX.js`).
2. Download chunks to a scratch directory (one new empty dir, scripts kept
   outside it) and search with Python `str.find` (regex over huge minified
   files is slow) or plain `grep -F` for:
   - `/api/` endpoint literals, `_serverFn`, `handler(n("` + 64-hex ids,
   - `fetch(`, `FormData`, `multipart`, header names (`x-tsr-serverFn`,
     `x-captcha-response`),
   - schema tokens: field names/enums/regexes/defaults,
   - `turnstile`, `sitekey`, captcha providers.
3. For each server fn, find the call site (minified helper calls with
   `{data:{...}}`) and note whether it is called with `GET` or `POST`
   (the method is in the bundle: `o({method:"GET"}).handler(n("hash"))`).
4. Identify the response wire format: plain JSON vs `x-tss-serialized`
   (Seroval tree). See `references/tanstack-seroval-api.md`.
5. Re-download chunks on later visits: hashes change every deploy.

## Post-signup API capture (if the user also wants site features)

- Capture one request per feature with real values and save the raw response
  body verbatim (needed to decode Seroval/protobuf/etc.).
- Note pricing/credit/trial rules: credit table shape, cost formula,
  free-trial eligibility (`getMyModelTrial` style), validation constraints
  (aspect ratios, resolutions, max references, required fields).
- Note download URL shape (relative vs absolute, auth requirements, Referer,
  query `key`) and image/file field structure.
- Test read-only calls first (balances, tables, status with bogus id) before
  any call that can spend credits.

## Negative cases — record exact payloads

- Wrong/expired OTP, resend behaviour
- Rate limit status + `retryAfter` shape
- Captcha-required JSON/header shape (e.g. `{"code":"CAPTCHA_REQUIRED"}`)
- Validation error shape (zod array / field paths)
- Insufficient credits / quote mismatch / blocked prompt codes
- Upload errors (`too_large`, `not_an_image`, `reference_unreadable`, ...)
