# Clerk auth flow (`clerk.<domain>` frontend API)

Reference for sites that use **Clerk** as an external auth provider (frontend API on
`clerk.<app-domain>`) while the app runs on its own origin. Source: static audit + live
read-only probe of an audited third-party CLI against `chat.together.ai` on
**2026-12-25**. A working generic client is in `assets/templates/clerk_auth.py`.

Labels: **[LIVE]** = observed in read-only probe/browser capture; **[CODE]** = read from the
audited script, not exercised with credentials; **[TEMPLATE]** = tested in
`assets/templates/clerk_auth.py`.

> The audited CLI is untrusted third-party code. The template in this skill is derived from
> the **documented protocol** (endpoints, cookie names, status values), not from its source
> text; reimplement from the tables below rather than copying functions out of that script.

> `_clerk_js_version` and `__clerk_api_version` are target/SDK-specific. Confirm from the
> site bundle (`clerk.browser.js`, `__clerk_js_version`) or DevTools before hardcoding.
> Observed here: JS `5.0.0`, API `2025-11-10`.

## 1. Detection

- Host pattern `clerk.<app-domain>` (e.g. `clerk.chat.together.ai`); look for `clerk.`,
  `__clerk_js_version`, `frontendApi`, a `Clerk` object, or loaded scripts from that host.
- Cookies:
  - `__client` on `.clerk.<app-domain>` (client state token, JWT-like).
  - `__client_uat` (and optionally an instance-suffixed twin like `__client_uat_QCPDW_r5`)
    on the **app** domain; `0` = signed out.
  - `__session` on the app domain once signed in.
  - Cloudflare `__cf_bm`, `_cfuvid` on the Clerk host (bot management, keep in jar, not auth).
  - On the app host `_vcrcs` may also appear — that is Vercel challenge clearance, not Clerk
    (`references/vercel-challenge-v2.md`).

## 2. HTTP shape

All API calls go to the Clerk origin (`https://clerk.chat.together.ai`) with
`?_clerk_js_version=5.0.0` (use `&` if path already has `?`). Form bodies are
`application/x-www-form-urlencoded`. Required headers observed/used:

```
accept: application/json
accept-language: en-US,en;q=0.9
accept-encoding: identity
user-agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/146 ...
sec-ch-ua: "Not-A.Brand";v="24", "Chromium";v="146"
sec-ch-ua-mobile: ?0
sec-ch-ua-platform: "Windows"
origin: https://<app>
referer: https://<app>/
sec-fetch-site: same-site
sec-fetch-mode: cors
sec-fetch-dest: empty
```

**Cloudflare gotcha [LIVE]:** a bare `urllib` request (default Python UA, no browser headers)
to the Clerk host returned **HTTP 403**; adding the Chrome-like headers above made
`GET /v1/client` succeed. Keep these headers on every Clerk call.

Errors arrive as `{"errors":[{"long_message"|"message": "..."}]}`; expose the message in
typed errors. Response bodies may be wrapped as `{"response": {...}}`, carry `client` /
`meta.client`, or be a bare `object=="client"` object.

## 3. Endpoint table

| Step | Method + path | Body / params | Evidence |
|---|---|---|---|
| Read client state | `GET /v1/client` | — | **[LIVE]** |
| Start sign-in | `POST /v1/client/sign_ins` | `{identifier, password}` | **[CODE]** |
| First factor | `POST /v1/client/sign_ins/{id}/attempt_first_factor` | `{strategy: password}` | **[CODE]** |
| Prepare second factor | `POST /v1/client/sign_ins/{id}/prepare_second_factor` | `{strategy: email_code}` | **[CODE]** |
| Submit code | `POST /v1/client/sign_ins/{id}/attempt_second_factor` | `{strategy: email_code, code}` | **[CODE]** |
| Touch session | `POST /v1/client/sessions/{sid}/touch` | — | **[CODE]** |
| Mint session JWT | `POST /v1/client/sessions/{sid}/tokens` | — → `{jwt}` or `{token:{jwt}}` | **[CODE]** |
| Handshake | `GET /v1/client/handshake?redirect_url=<app>%2F&__clerk_api_version=2025-11-10&suffixed_cookies=false` | follow ≤5 redirects | **[LIVE]** signed-out result; flow **[CODE]** |

No `_clerk_js_version` is appended to the handshake URL. The script does not send a body for
`touch`/`tokens`; verify against the target's captured requests if the server demands one.

## 4. Sign-in status machine **[CODE]**

Status comes from the `sign_in` object (`client.sign_in` or a top-level `sign_in_*` object):
fields `status`, `id`, `created_session_id`, `supported_first_factors`.

```
POST sign_ins {identifier, password}
  ├─ status == "complete"              → pick session id → activate()
  ├─ status == ""                      → unexpected (the CLI treated it as success; don't)
  ├─ status == "needs_first_factor"    → require "password" in supported_first_factors,
  │                                       POST attempt_first_factor {strategy:password}, loop
  ├─ status == "needs_second_factor"   → POST prepare_second_factor {strategy:email_code}
  │                                       signal that an email code is required
  ├─ status == "needs_client_trust"    → same prepare (new-device hint), signal code required
  └─ anything else                     → error "Unexpected sign-in status"
```

- **Session id selection**: `sign_in.created_session_id` → `client.last_active_session_id` →
  `client.first_session_id` → first `client.sessions[].id`; if none, fail.
- **Email-code / OTP**: the CLI prompts interactively; non-interactive mode aborts. An account
  factory should replace the prompt with inbox polling and filter mail strictly by sender/
  subject for the target (shared temp inboxes receive unrelated codes; see
  `references/lessons-from-projects.md` protoface OTP race).
- `prepare_second_factor` is best-effort: on failure the script logs a warning and still
  signals that a code is required. It is called **before** the interactive prompt, so even a non-interactive
  login attempt can send an OTP email before aborting — only call it when you can poll the inbox
  (automated factories should poll first / gate the prepare call). If no mail arrives, capture
  the real prepare call from network.
- `attempt_first_factor` is only posted when the server asks for it; the initial
  `POST sign_ins` already carries the password.

## 5. Activation + handshake

1. `POST /v1/client/sessions/{sid}/touch` (ignore errors).
2. `GET /v1/client` (ignore errors) so the jar picks up any `Set-Cookie`.
3. If no `__session` cookie for the app origin → `POST /v1/client/sessions/{sid}/tokens`;
   read `jwt` or `token.jwt`; set `__session` on the app origin; save jar.
4. `GET .../v1/client/handshake?redirect_url=...&__clerk_api_version=2025-11-10&suffixed_cookies=false`;
   follow redirects (≤5); save when a 2xx is reached.
5. `handshake()` returns `True` iff a response was reached **and** (`__session` exists or
   `__client_uat` is not `None`/`"0"`/`0`). In `ClerkSession.activate()` a `False` handshake is
   treated as an error (redirect chain did not complete or cookies are still partial), whereas a
   standalone `handshake()` on a signed-out client returning `False` is expected.

**Why `__client_uat` matters:** it is Clerk's client updated-at epoch; `0` = signed out. The
frontend/middleware uses it to decide whether to render signed-in UI. A `__session` without a
non-zero `__client_uat` is a partial session (the script prints "Partial session").

**Suffixed vs unsuffixed:** the live probe set both `__client_uat` and
`__client_uat_QCPDW_r5` on `.together.ai`. The script reads/writes the unsuffixed names and
requests `suffixed_cookies=false`. Do not hardcode the instance suffix; if a target emits only
suffixed names, adjust checks.

**Handshake `False` without a session [LIVE]:** expected signed-out result (no `__session`).
It isn't an error by itself. On VPS the handshake also set cookie `__clerk_handshake` on the
app domain.

**Domain nuance:** setting `__session` for `https://chat.together.ai` yields domain
`.chat.together.ai` in the helper; a 2xx Clerk handshake may set `.together.ai`. Both match
host checks.

## 6. Cookies observed **[LIVE]**

| Cookie | Domain | Meaning |
|---|---|---|
| `__client` | `.clerk.chat.together.ai` | Clerk client state (JWT-like; redacted) |
| `__client_uat` | `.together.ai` | client updated-at epoch; `0` when signed out |
| `__client_uat_QCPDW_r5` | `.together.ai` | instance-suffixed twin |
| `__cf_bm`, `_cfuvid` | `.clerk.chat.together.ai` | Cloudflare bot management, not auth |
| `__session` | app domain (expected `.together.ai`) | session JWT, set on sign-in |
| `_vcrcs` | `chat.together.ai` | Vercel challenge clearance, not Clerk |

Signed-out `GET /v1/client?_clerk_js_version=5.0.0` keys **[LIVE]**: `captcha_bypass`,
`cookie_expires_at`, `created_at`, `id`, `last_active_session_id`,
`last_authentication_strategy`, `object`, `sessions`, `sign_in`, `sign_up`, `updated_at`;
`sessions=[]`, `last_active_session_id=None`.

## 7. Multi-account pattern (worth copying)

- **Per-account cookie jar**: `session/accounts/<slug>/cookies.txt` + `meta.json`; slug =
  lowercased email with non-alphanumerics collapsed to `_`, else `default`. Cookie jars are
  written atomically (`.tmp` + `os.replace`) and `chmod 0600`; index/metadata JSON in this
  CLI is written directly (also use `.tmp` + `os.replace` in your own factory).
- **Index**: `session/accounts.json` = `{active, accounts:[{slug, email, saved_at, cookies}]}`.
  Cookies live only in the per-account jar (`cookies` is a count). Legacy `session/cookies.txt`
  + `session.json` are migrated on first run.
- **Passwords never stored**: from env (`TCHAT_PASSWORD`), a named env var
  (`--password-env`), or `getpass`; login uses a temporary jar then `_commit_account` moves it
  to the per-account path, updates `accounts.json`, sets active, and resets cached session/
  browser.
- **Cookie-import mode**: `--cookie "raw Cookie header"` or `--cookie-file PATH` (raw header,
  JSON list `[{name,value,domain?}]`, JSON object with `cookies` list, Netscape TSV: domain
  col 0, name col 5, value col 6). Skip attribute tokens (`path/domain/expires/max-age/secure/
  httponly/samesite/priority/partitioned`). Import still requires `__session` to be useful.
  **Netscape gotcha [CODE]:** the script stores column 0 verbatim as the cookie domain;
  browser-exported `#HttpOnly_<domain>` lines keep that prefix, so host matching fails and
  the cookie is never sent. Strip `#HttpOnly_` before storing. **Import bug [CODE]:**
  `cmd_login --cookie` mutates `get_session()` (the active account's jar), then
  `_commit_account` may unlink that old jar when the new email slug differs — the previous
  account's session is deleted and its cookies merged into the new account. Always import
  into a fresh temporary jar and commit atomically, preserving `httpOnly`/path/expiry and
  filtering to target domains.
- **Validity check**: jar has `__session`, then `GET /v1/client` non-empty and
  `last_active_session_id`/`first_session_id` set or a `sessions[]` entry with
  `status=="active"`. **Validity ≠ credits**: credits are separate (textarea disabled check in
  the engine; default package = 0).
- **Switch account**: update `active`, reset session/browser; `_ask_login` can auto-switch to
  another saved account whose session is still valid. `logout` removes the active account's
  directory (others kept).

## 8. Sign-up

**This script has no sign-up flow** — it only logs in and chats; the `sign_up` key in
`/v1/client` is client state, not an endpoint. Do not invent sign-up paths. For account
creation, capture the target's real sign-up calls (Clerk's prebuilt UI typically hits
`/v1/client/sign_ups/...` plus verification prepare/attempt, then the same handshake/
activation tail) from network/bundle and document them with evidence.

## 9. Working client

Use `assets/templates/clerk_auth.py` (`ClerkSession`). It was written from the protocol
above with a state-machine design of its own (not copied from the audited CLI) and implements:
`ClerkSession(app_origin, clerk_origin, cookie_file=...)` with `get_client()`,
`sign_in_with_password(identifier, password)`, `VerificationNeeded` +
`submit_email_code(attempt_id, code)`, `activate()`, `handshake()`,
`session_is_active()`, `put_cookie()`, `import_cookie_header()`, `persist()`.

Live-tested on Termux and VPS (2026-12-25): `get_client()` returned the key list above;
`handshake()` returned `False` signed out and left the cookie set (`__client`,
`__client_uat=0`, suffixed twin, `__cf_bm`, `_cfuvid`; VPS also `__clerk_handshake`).
Sign-in/OTP/tokens paths are **[CODE]**-derived and untested with credentials.

## 10. Security / ToS / secret hygiene

- Only use on accounts/systems you are authorized to test; automated sign-in may violate the
  target's ToS. `captcha_bypass` appears in client state — don't try to bypass CAPTCHA.
- Never commit `session/`, `accounts.json`, `cookies.txt`, `__session` JWT, `__client`, or
  emailed OTPs. Keep jars mode `0600` in a gitignored directory. Log cookie names only.
- Prefer env vars/getpass for passwords; never persist them. Use read-only `/v1/client` for
  validity checks; avoid OTP/touch loops.
