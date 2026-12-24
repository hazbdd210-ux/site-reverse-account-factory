# Veo3AI (www.veo3ai.io) — account factory + site API notes

Repo: `hazbdd210-ux/veo3` (private, renamed from `veo3-auto-accounts`; staging copy
`~/repos-separate/veo3/`). Live-tested 2026-12-24 on the VPS (direct, no proxy): account
created + email verified; generation NOT possible without paid credits.

## Files

| File | Purpose |
|---|---|
| `veo3_auto_accounts.py` | Account factory: Emailnator → Turnstile → `/api/auth/signup` → verify mail link → save `accounts/accounts.txt` + `.jsonl` |
| `veo3ai_auth.py` | `Veo3AuthClient` (signup / email-signin / forgot / resend / signout) + `FastTurnstileSolver` (Camoufox explicit render) + small CLI |

(`accounts.txt` format here is `email:password` — colon, not tab. The GitHub Actions
redaction splits on `:` and keeps an allowlist of JSONL fields; never upload raw `accounts_out/`.)

## Captured flow

1. Turnstile sitekey `0x4AAAAAABwzqT6AqNwHJZWq` (solved locally in Camoufox ~7.5 s; explicit
   render at origin root, DOM input read; `geoip=<exit ip>` + `canvas_noise=False`).
2. `POST /api/auth/signup {email, password, captchaToken}` → `{code:0, data:{requiresVerification}}`.
   `code != 0` carries `data.error_code`; only a real captcha message/error code is treated as
   `CaptchaRequired` (a generic `code:-1`, e.g. duplicate email / `+tag` alias, is an `ApiError`).
3. Verification mail "Veo3AI - Confirm Your Signup" → open link → `verified=True`.
   Snapshot inbox message ids BEFORE the first wait (`known_ids`) so a fast mail is not
   skipped and a pre-existing message is not opened.
4. Errors / helpers: `/api/auth/email-signin`, `/api/auth/forgot-password`,
   `/api/auth/resend-verification`, `/api/auth/signout-cleanup`.

## Live-test result (2026-12-24)

- Account creation works end-to-end (Emailnator domain `mydefipet.live`, direct VPS IP):
  Turnstile 7.48 s → signup → verify mail in ~7 s → link OK → `verified=True`.

## Session for site APIs (Auth.js / NextAuth)

`POST /api/auth/email-signin {email, password}` returns `{success:true, user}` **without a
session cookie** — it only checks credentials. The site's own `login()` then calls
`signIn("email")` (Auth.js). To get a working session cookie with pure HTTP:

1. `GET /api/auth/csrf` → `{csrfToken}` (+ `__Secure-authjs.csrf-token` cookie)
2. `POST /api/auth/callback/email` form-encoded
   `csrfToken, email, password, callbackUrl` with the cookie jar → sets
   `__Secure-authjs.session-token` (header `X-Auth-Return-Redirect: 1` → JSON `{url}`)
3. Now `GET /api/credits` → `{data:{credits}}`, `POST /api/get-user-info {}` (GET → 405),
   `GET /api/membership/status`, `GET /api/campaign/active`,
   `GET /api/video-models/availability`, `GET /api/subscription/current` work.

Providers list: `email`, `email-verified`, `google-one-tap`, `google`, `vk`.
(`callback/email` with the `email` provider is the credentials login; `email-verified` failed
with `CredentialsSignin`.)

## Video generation

- `POST /api/video-generation/submit`
  `{model, prompt, duration, aspect_ratio, resolution, generate_audio,
    enable_prompt_enhancement, image_url/image_urls/media_urls, captchaToken?}`
  - **New users need `captchaToken`**: without it → `{code:-1, message:"CAPTCHA verification
    is required for new users"}` (Turnstile for the same sitekey `0x4AAAAAABwzqT6AqNwHJZWq`).
  - Valid model ids (74) are listed in the error for an unsupported model, e.g.
    `byteplus-seedance-2-5-text-to-video`, `byteplus-seedance-2-5-image-to-video`,
    `byteplus-seedance-2-6-*`, `fal-topaz-video-upscale`, `fal-topaz-starlight-precise-2-6`,
    `byteplus-omnihuman-*`, `kie-kling-ai-avatar-standard` …
  - `image-to-video` models answer `"Image-to-video models require at least one image"` if no image.
- `POST /api/video-generation/status {id}` — poll status (`COMPLETED` / `SAVED_TO_R2` /
  `FAILED` + `error_message`).
- `GET /api/video-generations/history`, `POST /api/video-generation/stop-retry`,
  `POST /api/video/duration {url}`, `POST /api/upload/presign|media|audio`.
- **Credits: new accounts have 0.** Submit for `byteplus-seedance-2-5-text-to-video` with a
  valid captchaToken → `{code:-1, message:"积分不足，需要 60 积分，当前剩余 0 积分"}` (need 60,
  have 0). Plans / credit packs required; `/api/promo-codes/pricing` shows plan prices and the
  `XMAS2026` campaign (until 2026-12-27) only adds purchase bonus credits (`bonusCredits`),
  no free signup credits, no daily check-in found on this site.

## Config / repo style

`.env.example` documents `PROXY` (HTTP base URL), `PROXY_SID`, `EMAILNATOR_BASE_URL`,
`VEO3AI_BASE_URL`, `VEO3AI_COOKIE`. Passwords use `secrets.SystemRandom`. Unit tests:
`python -m unittest discover -s tests -v` (14 tests).
