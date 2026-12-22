# Email+password signup → email code confirm → NextAuth login → account ensure → API key

Pattern from protoface.com (app.protoface.com + api.protoface.com). Use when
the site offers API-key access to media models after signup.

## Flow (endpoints)

1. `GET /api/auth/signup-config` → `{"enabled":true,"siteKey":"0x..."}`
2. `POST /api/auth/register` JSON
   `{"email","password","legalAccepted":true,"turnstileToken":"<token>"}`
   - no/invalid token → HTTP 400 `{"error":"Please complete the signup
     verification and try again.","code":"challenge_failed"}`
   - success → HTTP 200 `{"confirmed":false}` (verification required)
   - `+tag` aliases → 400 "Please use an email address without a plus tag"
   - disposable domains (mail.tm etc.) → `email_not_allowed`
   - too many tries from one IP → "Too many signup attempts. Please wait and try again later."
3. Email: subject `Verify your Protoface email`, 6-digit code in body.
4. `POST /api/auth/confirm {"email","code"}` → `{"confirmed":true}` (no link;
   the code is typed into the dashboard).
5. NextAuth credentials login (cookie-jar client):
   `GET /api/auth/csrf` → `csrfToken`; `POST /api/auth/callback/credentials`
   form-urlencoded `csrfToken,email,password,json=true,redirect=false,callbackUrl`;
   then `GET /api/auth/session` → `{user:{email,id},expires}`.
6. **Provisioning**: `POST /api/account/ensure {}` (referer `/onboarding`) →
   `{user_id:"usr_...",org_id:"org_...",org_name,email,...}`. Without it
   `POST /api/keys` → 403 `{"code":"app.account_not_provisioned"}` and
   `GET /api/billing` → 403 too. (Signup UI redirects to `/onboarding` only
   sometimes; the `/create` dashboard also calls ensure.)
7. `POST /api/keys {"label":"auto"}` → 201
   `{"key":"sk_live_...","api_key":{"id":"ak_...","key_prefix":"sk_live_abcd",
   "environment":"prod","revoked":false}}`. `GET /api/keys` may be 405; create
   is POST-only. Try body variants `{"label":...}` first, then `{"name":...}`.
8. Save `email:password:api_key` and the JSON record.

## Discovery tricks

- The login-protected app chunks are not in the public HTML; fetch a logged-in
  page with the session cookie and regex `/_next/static/chunks/[^"]*\.js`, then
  download each chunk and grep `"/api/` and `account/ensure|/api/keys`.
- The signup page chunk contains `"/onboarding"` redirect after confirm →
  hint that onboarding/ensure is a real step.
- `GET /api/keys` 405 means the route exists for POST only.

## Post-signup media API (api.protoface.com, Bearer sk_live_...)

- `GET /v1/billing/quota` → `{"plan_key":"free","balance_credits":50,
  "included_balance_credits":50,"can_start_session":true,...}` — fresh account
  = **50 free credits** (1 credit = $0.01, per `GET /v1/pricing.json`).
- `GET /v1/models` / `/v1/models/{id}` (public); `pricing.json` lists model id,
  display, tiers/rates (518 models: image 203, video, audio).
- `POST /v1/run/{model_id}` with `Idempotency-Key` → `{id:"run_..."}`;
  `GET /v1/runs/{id}/status` (completed|failed|canceled); `GET /v1/runs/{id}`
  → `outputs[]/image/video/audio/file {url}`, `credits.charged/reserved`.
- **`operation` is required** for models exposing several operations:
  `openai/gpt-image-2` → error "Model ... exposes several operations; set
  'operation' to one of: image.edit, image.generate" → send
  `"operation":"image.generate"` in the body (image body: prompt,
  aspect_ratio, quality, resolution, operation).
- Upload: `POST /v1/assets` multipart (`file`, `modality`) → `asset_...` id.
- **Gate**: with a fresh free key, generation answers "Your API key is ready.
  Complete your first credit top-up or paid subscription payment to enable
  media API generation, then retry this request." — account creation works but
  media stays disabled until the account pays. Report this to the user early.
- Cheap defaults in `protoface_media.PRESETS` (image ~1 cr: openai/gpt-image-2
  quality medium 1k; video lightricks/ltx-2.5-fast 480p).
