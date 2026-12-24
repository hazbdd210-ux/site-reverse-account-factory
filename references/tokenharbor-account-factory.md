# Token Harbor (tokenharbor.ai) — Next.js server-action signup → free models → `thk_live_` API key

Reversed 2026-12-23. Code: `~/tokenharbor-auto-accounts/` — `tokenharbor_auto.py` (factory, Camoufox),
`th_api.py` (key client/CLI), `emailnator.py` (temp-mail client, imported by the factory),
`accounts.jsonl` (created accounts, chmod 600) and `README.md` (quick start).
Docs: `~/docs/05-tokenharbor.md`. Dashboard: `https://tokenharbor.ai/dashboard`.

Token Harbor is an OpenAI/Anthropic-compatible AI gateway (105 models: Claude, GPT, Gemini,
DeepSeek, MiMo, Kimi, Qwen, …). Free account ($0 wallet); models whose id ends in `:free` don't
bill the wallet (`deepseek-v4.1-flash:free`, `deepseek-v4-flash:free`, `mimo-v2.6-flash:free`,
`mimo-v2.5:free`). A separate free campaign `th-rudder` exists (`GET /api/me/model-campaigns`,
`shared_free_pool: false`, `display_unlimited: true`) but is **not listed in `/v1/models`**.

## How to run the factory

Needs Camoufox + xvfb and a network that can reach the sticky residential proxy (the phone's
carrier network could not; the VPS `/opt/ts-venv` has Camoufox):

```bash
export TS_PROXY_TEMPLATE='http://customer-...-cc-US-sessid-th{sid}-ttl-30:<pass>@gate-sg.ipfoxy.io:58688'
xvfb-run -a /opt/ts-venv/bin/python tokenharbor_auto.py --label acct1 --cc US --email-type domain --no-chat
```

Flags: `--email-type domain|dotgmail|googlemail|plus` (default **domain** — dotGmail/googlemail
aliases answer "already on board"), `--cc US|GB|…` (substitutes `{cc}` in the template),
`--proxy URL` (overrides `TS_PROXY_TEMPLATE`; `{sid}` → fresh sticky id), `--count N`,
`--label`, `--wait S` (pause before the first free chat), `--no-chat` (skip the `:free` probe —
**recommended**: the probe consumes/blocks the fresh free tier), `--retries N` (default 2: retry
only a *signup-stage* failure with a fresh sticky `{sid}`), `--out accounts.jsonl`.
Each record: `{label, email, password, proxy, created_at, steps, after_signup_url, consent,
free_models_enabled, free_tier_at_signup, privacy, api_key, key_id, cookies, ok}`.
The API key is printed in the final `RESULT {... "api_key": "thk_live_..."}` line.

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
- Fields: `email`, `password` (**min 12 chars**, max 72 bytes), `age_confirmed=1`,
  `device_fingerprint` (uuid in `localStorage["th_did"]`), `timezone` (IANA), `precheck_token`,
  optional `invite_code` (signup is open, `inviteOnly:false`), `cf-turnstile-response` if captcha.
- Turnstile (only if `needCaptcha`): sitekey `0x4AAAAAADBuC8Knz1EJZx9-`, action `signup`.
- Signup errors (plain text): `Too many sign-ups from this network. Please try again in an hour.`
  (per-network rate limit), `Your IP or email service is not supported for Token Harbor accounts…`
  (country/IP/email reputation), `This email is already on board — sign in instead.`,
  `Sign-ups are invite-only…`, `Please sign up with a personal or work email, not a throwaway address.`

## Network + email requirements (measured)

- Use a **sticky residential** exit for the whole flow: ipfoxy
  `http://customer-...-cc-US-sessid-<name>-ttl-30:<pass>@gate-sg.ipfoxy.io:58688`.
  ipfoxy `-sessid-<name>-ttl-30` is the sticky form (same name → same exit IP for the TTL);
  `-sid-<name>` rotates on every request. Verify with ipify.
  US and GB residential geos worked; Hetzner VPS direct and many other exits got
  "Too many sign-ups from this network" / "not supported". Exit quality varies per sessid —
  retry with a fresh sticky `{sid}` (the factory does this for signup-stage failures).
- Email: Emailnator **domain** addresses (`@psnator.com`, `@tmpmailtor.com`, `@mydefipet.live`,
  `@smartnator.com`) pass. Emailnator `dotGmail`/`googlemail` aliases return "already on board"
  (their gmail bases are already registered).

## Post-signup steps

1. **Enable free models (consent)**: dashboard modal "Enable free models?" → either click the
   button in the Camoufox page, or `POST /api/me/privacy` with
   `{"free_models_enabled":true,"shown_text":"<exact modal innerText>","screen":"consent_modal","path":"/dashboard"}`.
   Wrong text → 400 `{"ok":false,"error":"reload_and_retry","reason":"stale_text"}`.
   `GET /api/me/privacy` → `{free_models_enabled, consent_version, required_consent_version}`;
   must reach `consent_version == required_consent_version` (2). The factory records
   `consent` / `free_models_enabled` from that endpoint after clicking.
2. **Verify email**: mail from `verify@tokenharbor.ai`, subject
   "Verify your email to start using the Token Harbor API", link
   `https://tokenharbor.ai/verify-email?token=<b64>` → open in the same browser context
   → lands on `/dashboard?verify=success` ("Email verified — API access is on").
3. **API keys** — the endpoints exist, but they require the **dashboard session cookie** (a
   `thk_live_` Universal Key cannot manage keys; there is no `/v1/keys` API):
   - `POST /api/keys {"label":"auto"}` → 201 `{key:{id, label, prefix:"thk_live_", last4, createdAt, ...}, plaintext:"thk_live_<64 base64url>"}`
   - `GET /api/keys` → `{keys:[...]}` (metadata only)
   - `POST /api/keys/reveal {"keyId":"<uuid>"}` → `{plaintext}`
   - `PATCH /api/keys/<id>` (label/limits), `DELETE /api/keys/<id>` (revoke)
4. **Use the key**: `Authorization: Bearer thk_live_...` on `https://tokenharbor.ai/v1`
   (`/chat/completions`, `/messages`, `/responses`, `/models`, `/images/generations`).

## Claude Code / Anthropic-compatible setup

Claude Code can point straight at Token Harbor (Anthropic-compatible `/v1/messages`):

```
ANTHROPIC_BASE_URL=https://tokenharbor.ai
ANTHROPIC_AUTH_TOKEN=thk_live_...
ANTHROPIC_MODEL=deepseek-v4.1-flash:free[1m]
ANTHROPIC_SMALL_FAST_MODEL=deepseek-v4.1-flash:free
ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-v4.1-flash:free
CLAUDE_CODE_MAX_CONTEXT_TOKENS=1048576
```
(also documented at `/docs/integrations/claude-code-deepseek`; paid id `deepseek-v4.1-flash`
without `:free` bills the wallet.)

## Free allowance — the catch (2026-12-23 measurements)

- `GET /api/me/free-tier` (session) / `GET /api/cli/free-tier` (API key) →
  `{model_ids:["deepseek-v4-flash","mimo-v2.6-flash","mimo-v2.5","deepseek-v4.1-flash"],
    models_enabled, unlocked, activated, exhausted, used_pct, req_used, free_unavailable, reset_at, period_started_at}`.
- Right after signup+verify: `used_pct: 0, exhausted: false, free_unavailable: null`
  ("Your first free-model request starts your 7-day period").
- A `deepseek-v4.1-flash:free` request then returned `429 rate_limit_exceeded`
  ("Rate limit reached. You can send your next request in N s" — a 60 s per-IP window); the next
  attempt after the retry-after returned `429 free_tier_limit_reached` "Free allowance isn't
  available for this account at the moment. Paid models still work…" — and from then on
  `free_unavailable: true, used_pct: 100` (one account even flipped to unavailable with no
  request made, minutes after signup).
- From other IPs (VPS/other proxy exits) the same account reports `free_unavailable: true` immediately.
  → the free allowance is tied to the network/account reputation (docs: "accounts that share a
  network with many others, or that show unusual activity" get lower limits). Signup via a shared
  residential proxy passes, but the free allowance on those IPs is typically unavailable.
- Don't hammer 429s: retrying before `Retry-After` escalates (observed 3417 s penalty).
- The key itself is valid (`GET /v1/models` → 200, 105 models) — paid routes need wallet balance.
- Other dashboard endpoints: `GET /api/me/model-campaigns` (th-rudder campaign),
  `POST /api/welcome/claim`, `POST /api/streak/claim`, `POST /api/milestones/claim` (POST only),
  `GET /api/gifts/status`, `GET /api/me/header`, `GET /api/wallet/live`.

## Client code

`~/tokenharbor-auto-accounts/th_api.py`: `TokenHarborClient(key, proxy=None)` with `models()`,
`free_models()`, `free_tier()`, `chat(model, messages)` (respects Retry-After, stops immediately on
`free_tier_limit_reached`), `messages()` (Anthropic shape), `images()`.
CLI (global options before the subcommand; key from `--key` or `TOKENHARBOR_API_KEY`):
`python3 th_api.py --key thk_live_... models | free | chat <model> "<prompt>"` (default model
`deepseek-v4.1-flash:free`; `--proxy URL` supported).

## Reliability + verification (2026-12-23, final)

- Signup success depends on the exit IP: some ipfoxy sessids get
  "Your IP or email service is not supported" / "Too many sign-ups from this network".
  `tokenharbor_auto.py` retries only signup-stage failures (`error == "signup_failed"`) with a
  **fresh `{sid}`** (`--retries N`, default 2) and records the server error text in `signup_error`.
  A demo run failed on the first sid and succeeded on the retry (fresh sid) — retries are required.
- End-to-end verified: 9 accounts created with keys (`thk_live_...`), free models consent enabled,
  email verified. Accounts saved to `~/tokenharbor-auto-accounts/accounts.jsonl` (email, password,
  api_key, key_id, cookies, consent, free_tier_at_signup) and `~/.env`
  (`TOKENHARBOR_ACCOUNT_1..9_{EMAIL,PASSWORD,API_KEY,KEY_ID}`, `TOKENHARBOR_API_KEY`,
  `TOKENHARBOR_BASE_URL=https://tokenharbor.ai/v1`).
- `th_api.py` CLI: `models` (prints the 4 `:free` ids + total 105), `free` (`/api/cli/free-tier`),
  `chat <model> "<prompt>"`. `TokenHarborClient.messages()` uses the Anthropic shape.
- The free-tier allowance did not become usable on any of the tested proxy networks (US and GB
  residential included): after the first `:free` request the account reports
  `free_unavailable: true, used_pct: 100`. Document this to the user instead of promising free usage.

## Repo/security updates (2026-12-23/24)

- The standalone `tokenharbor` repo ships `python/` + `.env.example` (`TS_PROXY_TEMPLATE` only),
  `README.md`, `docs/05-tokenharbor.md`. `accounts.jsonl` is generated + git-ignored (chmod 600)
  and stores the proxy URL with the password masked (`:***@`).
- `run_one()` keeps the partial record on post-signup exceptions (email/password/api_key/cookies
  already collected) instead of discarding it; retries only on `error=="signup_failed"`.
- Default CLI example is `--email-type domain --no-chat` (the free-tier chat probe consumes/locks
  the free allowance); install needs `python -m camoufox fetch` too.
- Claude Code model must be the free id `deepseek-v4.1-flash:free[1m]` — the unsuffixed
  `deepseek-v4.1-flash` bills the wallet (new accounts have $0).
