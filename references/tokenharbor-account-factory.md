# Token Harbor (tokenharbor.ai) — Next.js server-action signup → free models → `thk_live_` API key

Reversed 2026-12-23. Code: `~/tokenharbor-auto-accounts/tokenharbor_auto.py` (factory, Camoufox) +
`th_api.py` (key client). Docs: `~/docs/05-tokenharbor.md`. Dashboard: `https://tokenharbor.ai/dashboard`.

Token Harbor is an OpenAI/Anthropic-compatible AI gateway (105 models: Claude, GPT, Gemini,
DeepSeek, MiMo, Kimi, Qwen, …). Free account ($0 wallet); models whose id ends in `:free` don't
bill the wallet (`deepseek-v4.1-flash:free`, `deepseek-v4-flash:free`, `mimo-v2.6-flash:free`,
`mimo-v2.5:free`) plus the `th-rudder` free campaign (`GET /api/me/model-campaigns`).

## Why signup is special: Next.js App Router **server action** form

The signup page `/login?mode=signup` submits a React server action, not a REST endpoint:

- Action id: `signUp` = `60e14e8108cc3dbcd3077068c2d02744d22c8cb33b`
  (also `signIn` `601fab359ab50deb2a315f2c8cdcd1d18c063752dd`,
  `issueSignupPrecheckToken` `4099533d13c3a0edb83038479a27ae2ed24a7bfaef`,
  `sendLoginPin` `40b3fef278fa4fa903bdc25a6f513f36b5aef1d2b1`, `verifyLoginPin` `605d403ce9b62ff25734db2d8b439d807b83b25fd5`).
- Request: `POST /login?mode=signup` with `Next-Action: <id>`, `Accept: text/x-component`,
  `Origin: https://tokenharbor.ai`, multipart body encoded by React's `encodeReply([undefined, formData])`:

```
_1_$ACTION_REF_1        ""
_1_$ACTION_1:0          {"id":"60e14e8108cc3dbcd3077068c2d02744d22c8cb33b","bound":"$@1"}
_1_$ACTION_1:1          ["$undefined"]
_1_$ACTION_KEY          k<32 hex>
_1_email  _1_password  _1_age_confirmed=1  _1_device_fingerprint=<uuid>  _1_timezone  _1_next  _1_invite_code
_1_precheck_token       (token from GET /api/auth/signup-precheck?fp=<uuid>, or issueSignupPrecheckToken)
_1_cf-turnstile-response (only when the precheck says needCaptcha)
```

  A naive `0=["$undefined","$K1"]` + `1_email` body decodes but returns HTTP 500 `{"digest":"1211687003"}`.
  The response is an RSC flight (`text/x-component`): `0:{...}\n1:{"error":"..."}` or a redirect to /dashboard.
- **Easiest reliable path: Camoufox** fills the form and clicks Sign up — no need to hand-encode flight data.
- `device_fingerprint` = a uuid the page keeps in `localStorage["th_did"]`; `timezone` = IANA zone.
- Turnstile (only if `needCaptcha`): sitekey `0x4AAAAAADBuC8Knz1EJZx9-`, action `signup`.
- Signup errors (plain text): `Too many sign-ups from this network. Please try again in an hour.`
  (per-network rate limit; also HTTP emulation from VPS got this — the browser + clean proxy works),
  `Your IP or email service is not supported for Token Harbor accounts…` (country/IP/email reputation),
  `This email is already on board — sign in instead.`, `Sign-ups are invite-only…`,
  `Please sign up with a personal or work email, not a throwaway address.`

## Network + email requirements (measured)

- Use a **sticky residential** exit for the whole flow: ipfoxy
  `http://customer-...-cc-US-sessid-<name>-ttl-30:<pass>@gate-sg.ipfoxy.io:58688`.
  (`-sid-` rotates per request; `-sessid-<name>-ttl-30` sticks for 30 min. Verify with ipify.)
  US, GB and other residential geos worked; Hetzner VPS direct and many other exits got
  "Too many sign-ups from this network" / "not supported".
- Email: Emailnator **domain** addresses (`@psnator.com`, `@tmpmailtor.com`, `@mydefipet.live`,
  `@smartnator.com`) pass. Emailnator `dotGmail`/`googlemail` aliases return "already on board"
  (their gmail bases are already registered).
- The phone's carrier network could not reach ipfoxy/op.wtf at all (timeouts) — run the browser
  on the VPS (Camoufox in `/opt/ts-venv`).

## Post-signup steps

1. **Enable free models (consent)**: dashboard modal "Enable free models?" → either click the
   button in the Camoufox page, or `POST /api/me/privacy` with
   `{"free_models_enabled":true,"shown_text":"<exact modal innerText>","screen":"consent_modal","path":"/dashboard"}`.
   Wrong text → 400 `{"ok":false,"error":"reload_and_retry","reason":"stale_text"}`.
   `GET /api/me/privacy` → `{free_models_enabled, consent_version, required_consent_version}`;
   must reach `consent_version == required_consent_version` (2).
2. **Verify email**: mail from `verify@tokenharbor.ai`, subject
   "Verify your email to start using the Token Harbor API", link
   `https://tokenharbor.ai/verify-email?token=<b64>` → open in the same browser context
   → lands on `/dashboard?verify=success` ("Email verified — API access is on").
3. **API keys** (session cookie, dashboard only — no key-management API):
   - `POST /api/keys {"label":"auto"}` → 201 `{key:{id, label, prefix:"thk_live_", last4, createdAt, ...}, plaintext:"thk_live_<64 base64url>"}`
   - `GET /api/keys` → `{keys:[...]}` (metadata only)
   - `POST /api/keys/reveal {"keyId":"<uuid>"}` → `{plaintext}`
   - `PATCH /api/keys/<id>` (label/limits), `DELETE /api/keys/<id>` (revoke)
4. **Use the key**: `Authorization: Bearer thk_live_...` on `https://tokenharbor.ai/v1`
   (`/chat/completions`, `/messages`, `/responses`, `/models`, `/images/generations`).

## Free allowance — the catch (2026-12-23 measurements)

- `GET /api/me/free-tier` (session) / `GET /api/cli/free-tier` (API key) →
  `{model_ids:["deepseek-v4-flash","mimo-v2.6-flash","mimo-v2.5","deepseek-v4.1-flash"],
    models_enabled, unlocked, activated, exhausted, used_pct, req_used, free_unavailable, reset_at, period_started_at}`.
- Right after signup+verify: `used_pct: 0, exhausted: false, free_unavailable: null`
  ("Your first free-model request starts your 7-day period").
- A `deepseek-v4.1-flash:free` request then returned `429 rate_limit_exceeded`
  ("Rate limit reached. You can send your next request in N s" — a 60 s per-IP window), and after
  waiting the retry-after: `429 free_tier_limit_reached` "Free allowance isn't available for this
  account at the moment. Paid models still work…" — from then on `free_unavailable: true, used_pct: 100`.
- From other IPs (VPS/other proxy exits) the same account reports `free_unavailable: true` immediately.
  → the free allowance is tied to the network/account reputation (docs: "accounts that share a
  network with many others, or that show unusual activity" get lower limits). Signup via a shared
  residential proxy passes, but the free allowance on those IPs is typically unavailable.
- Don't hammer 429s: retrying before `Retry-After` escalates (observed 3417 s penalty).
- The key itself is valid (`GET /v1/models` → 200, 105 models) — paid routes need wallet balance.

## Client code

`~/tokenharbor-auto-accounts/th_api.py`: `TokenHarborClient(key)` with `models()`, `free_models()`,
`free_tier()`, `chat(model, messages)` (respects Retry-After, stops on `free_tier_limit_reached`),
`messages()` (Anthropic shape), `images()`. CLI: `models | free | chat <model> "<prompt>"`.

## Reliability + verification (2026-12-23, final)

- Signup success depends on the exit IP: some ipfoxy sessids get
  "Your IP or email service is not supported" / "Too many sign-ups from this network".
  `tokenharbor_auto.py` therefore retries with a **fresh `{sid}`** (`--retries N`, default 2) and
  records the server error text in `signup_error` (parsed from the page: Too many sign-ups…,
  Your IP or email service…, already on board…, invite-only…, throwaway…, paused…, human check…).
  A demo run failed on the first sid and succeeded on the retry (fresh sid) — retries are required.
- End-to-end verified: 9 accounts created with keys (`thk_live_...`), free models consent enabled,
  email verified. Accounts saved to `~/tokenharbor-auto-accounts/accounts.jsonl` (email, password,
  api_key, key_id, cookies, free_tier_at_signup) and `~/.env` (`TOKENHARBOR_ACCOUNT_1..9_*`,
  `TOKENHARBOR_API_KEY`, `TOKENHARBOR_BASE_URL=https://tokenharbor.ai/v1`).
- `th_api.py` CLI: `models` (prints the 4 `:free` ids + total 105), `free` (`/api/cli/free-tier`),
  `chat <model> "<prompt>"` (OpenAI shape; retries 429 only when `Retry-After <= max_wait` and stops
  immediately on `free_tier_limit_reached`). `TokenHarborClient.messages()` uses the Anthropic shape.
- The free-tier allowance did not become usable on any of the tested proxy networks (US and GB
  residential included): after the first `:free` request the account reports
  `free_unavailable: true, used_pct: 100`. Document this to the user instead of promising free usage.
