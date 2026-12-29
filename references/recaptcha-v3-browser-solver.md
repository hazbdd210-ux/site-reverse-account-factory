# reCAPTCHA v3 / Enterprise v3 — browser replay solver (real token)

Use when a site runs **reCAPTCHA v3** (invisible, score-based) and you need a
real `g-recaptcha-response` token for the site's own verify/submit call.

## What v3 is (and isn't)

- v3 is **invisible** (no image puzzle). Google issues a token client-side via
  `grecaptcha.execute(sitekey, {action})`; the *site backend* verifies it with
  the secret key and gets a score (0.0–1.0) + action/hostname. A "solver" here
  means **obtaining a genuine token the page would produce** (browser replay),
  not cracking Google's risk engine.
- Tokens are **origin/action bound** in meaning and short-lived. Generate them
  on the same origin/action the page uses, right before submitting.

## How to detect (evidence first)

- HTML / JS: `api.js?render=<SITEKEY>` or `enterprise.js?render=<SITEKEY>`,
  `grecaptcha.execute(SITEKEY,{action:"..."})`, `data-sitekey`, or runtime
  `window.___grecaptcha_cfg.clients` (walk objects for a `6L...` key).
- Enterprise marker: `recaptcha/enterprise` or `grecaptcha.enterprise`.
- Confirm by loading the page in a real browser context and reading
  `___grecaptcha_cfg` / network `.../recaptcha/(enterprise/)?reload`.

## Solver (battle-tested)

`assets/templates/recaptcha_v3_solver.py` — Playwright + real Chromium:

1. Open the target page (same origin/referrer) — proxy optional (env `RECAPTCHA_PROXY` / `--proxy`).
2. Discover sitekey/action at runtime (`___grecaptcha_cfg`, render= scripts, data-sitekey).
3. If grecaptcha absent, inject `api.js|enterprise.js?render=<sitekey>`.
4. `grecaptcha.ready` → `grecaptcha.execute(sitekey,{action})` → return token.
5. Reports detection/solve as JSON; exit 2 = no recaptcha found (honest).

```bash
python3 assets/templates/recaptcha_v3_solver.py --url "https://TARGET" --output result.json
# override when auto-detect misses:
python3 assets/templates/recaptcha_v3_solver.py --url "https://TARGET" \
  --sitekey 6L... --action signup --proxy "http://user:pass@host:port"
```

## Verified runs (2026-12-29, live)

- **Google v3 demo (real backend verify)** — `sitekey=6LdKlZEpAAAAAAOQjzC2v_d36tWxCl6dWsozdSy9`,
  action `examples/v3scores`. Token (len ~2297) POSTed to `/recaptcha-v3-verify.php`
  → `{"success":true,"score":0.9,"hostname":"recaptcha-demo.appspot.com","action":"examples/v3scores", ...}`
  (`Over free quota` = demo-project billing, NOT a token rejection). **Token accepted/verified.**
- **Duolingo (enterprise v3, real signup flow)** — `sitekey=6LcLOdsjAAAAAFfwGusLLnnn492SOGhsCh-uEAvI`,
  action `SIGNUP` (captured from `grecaptcha.enterprise.execute`). Token (len ~2617) was
  generated and captured inside the real signup POST to
  `POST /2023-05-23/users?fields=id` as `signal:{siteKey, token}` (and seen as `rresp`
  in `enterprise/reload`). Duolingo responded `401 unauthorized` (same for real/fake/no-signal
  control and for the real browser flow) — a request-context/auth gate, not an explicit
  "captcha invalid" verdict. **Token generation + injection proven; final accept/reject
  was blocked by Duolingo flow context, not token minting.**
- **Spotify (enterprise v3)** — `sitekey=6LfCVLAUAAAAALFwwRnnCJ12DalriUGbj8FW_J39`.
  Token generated `ok=true`, `enterprise_detected_runtime=true`, len ~2553 on
  `https://www.spotify.com/us/signup` via rotating proxy. Email-validate step captured
  (`POST https://spclient.wg.spotify.com/signup/public/v2/account/validate` → `200 {"success":{}}`,
  no captcha on that step). Full create-account submit not reached due to UI consent/flow
  automation blocker (German consent wall) — **token minting proven; end-to-end submit
  verdict pending a clean flow-through.**
- **bunq.me/StefaniaLuciana** — no reCAPTCHA v3 present (page + JS bundle inspected,
  no grecaptcha/sitekey/render). Solver correctly reports `no_recaptcha_sitekey_found`.

## Pitfalls / rules

- **Execute on the real origin.** Navigating to the target origin matters (token
  binds to site context). Don't mint on an unrelated origin.
- **Action must match.** Grep the bundle for `execute/render({action:"..."})` or
  hook `grecaptcha.execute` at runtime; wrong action lowers score / fails checks.
- **Enterprise vs v2:** use `grecaptcha.enterprise.execute` when enterprise is
  present (the script handles both).
- **Don't confuse "token minted" with "backend accepted".** v3 acceptance is a
  server-side score decision; prove acceptance by submitting to the site's real
  verify endpoint and reading the response (as with the Google demo).
- **Proxy:** tokens can be generated through a proxy; some sites correlate IP/risk.
  Use sticky residential (`-sessid-...-ttl-...` / provider equivalent) for consistency.
- **No secrets in code.** Pass proxy via `--proxy` / `RECAPTCHA_PROXY`; never
  hardcode credentials. The default in the template is empty.
- Pair with `cloudflare-turnstile-camoufox.md` for Turnstile (different challenge).
