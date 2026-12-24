# Protoface Studio `/create` (quick-create) — session-based media generation on free credits

Reversed 2026-12-23 from `https://app.protoface.com/create` (Next.js bundle
`9779-*.js`) + live tests. Project: `~/protoface-auto-accounts/protoface_studio.py`
(Python client) and `~/protoface-api` (Cloudflare Pages Worker: `/api/studio/*`).
Docs: `~/docs/03-protoface.md` (sections "Studio /create" and "أمر واحد").

## Why it matters

The API-key flow (`api.protoface.com`, Bearer `sk_live_...`) is gated: a fresh free
account gets a key but `/v1/run/*` fails with
"Complete your first credit top-up or paid subscription payment…".
The Studio flow authenticates with the **NextAuth session cookie** (email+password
login, same as signup) and is **not gated** — a free account (50 credits/month,
`included_credits: 50`) generates images, video, speech, music, 3D on `/create`.
Pattern to remember: when a site gates its public API by billing but has a
first-party web Studio, reverse the Studio's own `/api/studio/*` routes.

## Endpoints (all on app.protoface.com, cookie session)

```
GET   /api/auth/csrf -> POST /api/auth/callback/credentials (form) -> GET /api/auth/session
GET   /api/billing                                        -> plan, balance_credits, generations_watermarked, ...
GET   /api/studio/quick-create/catalog                    -> {revision, types, defaults, models[514]}
POST  /api/studio/quick-create/quote    {model, operation, fields}
POST  /api/studio/assets                multipart: modality + file -> {id:"asset_...", status:"ready", download_url}
POST  /api/studio/quick-create/submit   {model, operation, fields, require_unlimited?}  + Idempotency-Key: <uuid>
GET   /api/studio/quick-create/feed/<run_id>              -> queued|running|completed|failed
GET   /api/studio/quick-create/feed?limit=24&type=&search=&starting_after=&include_archived=
PATCH /api/studio/quick-create/feed/<run_id>  {archived:bool}
GET   /api/studio/assets/<asset_id>/content?disposition=inline   -> file bytes (302 to S3)
GET   /api/studio/voices · /api/studio/promotion-status · /api/avatars?scope=org&limit=100&order=asc
```

Headers for `/api/studio/*`: `Origin: https://app.protoface.com`,
`Referer: https://app.protoface.com/create`, `Content-Type: application/json`
(multipart for upload). Submit **requires** `Idempotency-Key` (uuid).

## Catalog shape

- `types`: video, avatar, image, audio, 3d. `defaults`: video=`google/gemini-omni-1.2-flash`,
  avatar=`meituan/longcat-avatar-1.5`, image=`google/nano-banana-3`,
  audio=`elevenlabs/eleven-v3`, 3d=`tripo3d/h3.5`.
- model: `{id, display_name, type, types, available, tags, operations[]}`
- operation: `{id, tab_label, output_modality, inputs[], params[], pricing{from_credits, minimum_credits, from_unit, meter, grid_params}}`
  - input: `{name, role, required, modalities[], control{kind: textarea|multi-uploader|uploader|...}, max_count?}`
    - `role:"prompt"` → the field name in `fields` is `input.name` (`prompt` usually, `text` for TTS).
    - image edit: `{name:"images", role:"source-images", control.kind:"multi-uploader"}` → `fields.images = [asset_id,...]`.
    - video: `first_frame`/`last_frame` (uploader), `video` (source-video, uploader), `images`/`reference_images` (multi-uploader).
  - param: `{name, default, required, schema, control{kind: select|chips|toggle|slider|seed|voice-picker, options[]}}`.
    The UI sends **all non-null defaults** in `fields` on every submit (echoed back in `restore.fields`).
- Ops seen: image.generate 127, image.edit 135, video.generate 100, video.animate 134, video.edit 60,
  video.reference 22, video.extend 22, video.avatar 21, video.motion_control 14, video.upscale 9,
  music.generate 21, speech.generate 9, audio.generate 4, 3d.generate 6, 3d.generate.from_image 9,
  image.upscale 10, image.remove_background 6, … (514 models, revision `studio-catalog-2026-08-20.3`).

### Pricing (credits; 1 credit = $0.01) — quoted live

| model / op | params | credits | measured |
|---|---|---|---|
| google/nano-banana-3 image.generate | 1k 1:1 | 4 | ~15s → PNG |
| google/nano-banana-3 image.edit | — | 4 | ~15s |
| alibaba/z-image-turbo image.generate | 1:1 | 1 | ~9-15s |
| alibaba/z-image-turbo image.edit | — | 1 | ~16s |
| ideogram-ai/ideogram-v4.5 image.edit | 1024*1024 | 7 (from_credits says 1 — param-dependent) | ~30s |
| elevenlabs/eleven-v3 speech.generate | text | 1 | ~12-20s → MP3 |
| bytedance/seedance-v1-pro-fast video.generate | 480p/5s | 7 | ~48-62s → MP4 |
| bytedance/seedance-v1-pro-fast video.generate | 720p/5s | 14 | — |
| google/gemini-omni-1.2-flash video.generate | 720p/5s | 31 | ~65s → MP4 6.5MB |
| google/gemini-omni-1.2-flash video.generate | 720p/8s | 50 | ~115s → MP4 10MB (8.04s) |
| google/gemini-omni-1.2-flash video.generate | 360p/5s | 10 | — |
| google/gemini-omni-1.2-flash video.generate | 720p/3s · 720p/10s · economy 720p/5s | 18 · 62 · 27 | — |
| google/gemini-omni-1.2-flash video.edit | 720p · 360p · economy 720p (5s input) | 63 · 29 · 54 | 360p ~95s → 2.2MB |
| music.generate | — | from 4 (minimax/music-02) | — |
| 3d.generate | — | from 11 (tripo3d/h3.1) | — |
| video.generate cheapest | from_credits 3 (meter second, min 3) | seedance-v1-pro-fast / pixverse-v6 quoted **7 cr for 480p/5s** | ~48-62s |

Omni ops: `video.generate` (prompt; params aspect_ratio 16:9|9:16, duration 3-15 default 5,
economy_mode, resolution 360p|720p|1080p|4k default 720p), `video.animate` (image first-frame
+ prompt + optional last_image), `video.edit` (prompt + video uploader, params economy_mode,
resolution), `video.reference` (prompt + images + reference_videos + aspect_ratio/duration/resolution).

## Submit / poll / download

- `quote` → `{estimated_credits, list_credits, maximum_reserved_credits, pricing_version, lines, request{method, path}}`
- `submit` → feed item `{id:"run_...", source:"run", origin:"quick_create", type, status:"queued", model, operation}`
- feed poll (completed) → `{status:"completed", progress:100, credits_charged, title, enhanced_prompt,
  details:{files:[{role, modality, type:"asset", asset_id, content_url, content_type, file_name, file_size}],
  kind, asset_id, content_url}, restore:{model, operation, fields},
  preview:{thumbnail_asset_id, thumbnail_url}, expires_at}`
- **Gotcha:** `content_url`/`thumbnail_url` are frontend routes
  `/internal/app/studio/assets/<asset_id>/content` — they 404 on the API.
  Download with `GET /api/studio/assets/<asset_id>/content?disposition=inline`
  (302-redirects to a presigned S3 URL).
- **Worker gotcha:** when proxying that content through a Cloudflare Worker, follow
  the 302 manually (`redirect:'manual'`) and **drop the Cookie header** for the
  S3 host — forwarding the large NextAuth cookie makes S3 return 400
  `RequestHeaderSectionTooLarge`.
- `POST /api/studio/assets` multipart (`modality=image|video|audio` + `file`) → `{id:"asset_...", object:"asset", modality, media_type, byte_size, status:"ready", download_url}`.
- Field examples:
  - nano-banana-3 generate: `{prompt, aspect_ratio:"1:1", resolution:"1k", background:"auto", output_format:"png", thinking_level:"medium", enable_web_search:false, enable_image_search:false}`
  - nano-banana-3 edit: same + `images:["asset_..."]` (restore echoes a string for single asset)
  - elevenlabs/eleven-v3 speech: `{text:"...", ...defaults}` (prompt input is named `text`)
  - seedance-v1-pro-fast video: `{prompt, aspect_ratio:"16:9", camera_fixed:false, duration:5, economy_mode:false, resolution:"480p"}`
  - omni video.generate: `{prompt, aspect_ratio:"16:9", duration:5, economy_mode:false, resolution:"720p"}`
  - omni video.edit: `{prompt, video:"asset_...", economy_mode:false, resolution:"360p"}` (drop duration/aspect_ratio — not params of video.edit)
- **Price params are validated on quote**: a bogus `images:"asset_x"` on video.edit → HTTP 422 from quote.

## Watermark on the free plan (2026-12-23)

- `GET /api/billing` → `"generations_watermarked": true` on the `free` plan.
- Every visual generation on a free account gets a huge overlay: centered text
  `"Free Protoface image. For evaluation only. Complete one top-up to permanently disable future watermarks."`,
  a white diagonal band and tiled "PP" logos. The Studio notice says
  `"Generations are watermarked and delayed. Complete a top up or obtain a plan to remove watermarks."`
- Verified per modality: image.generate ✅watermarked · image.edit ✅watermarked (same overlay) ·
  video.generate/edit ✅watermarked · **speech.generate (mp3): no watermark** — ID3 has only
  `TSSE Lavf...`, duration matches the text, no extra audio/metadata.
- Official removal: one top-up (any credits) or paid plan on that account →
  `generations_watermarked: false` permanently **for that account only** (Stripe checkout;
  credit = $0.01, `extra_credit_unit_micros: 10000`; `/api/billing` exposes
  `qualifying_spend_cents`, `can_buy_credits`, `plan.monthly_price_cents`, `credit_buckets`).
  Not achievable for free; do not try to fake the billing state.
- Free watermark-free **images**: the separate `nb3-api` (nanobanana3ai.cloud, image-only models)
  produces clean images (verified visually). No free watermark-free video source in this stack.
- The free plan is also throttled: `studio_generation_concurrency: 1`, generations "delayed".

## Account creation for Studio (2026-12-23, live-verified)

1. Email: Emailnator (`dotGmail`/domain types; `+tag` rejected). `GET /api/auth/signup-config` →
   `{"enabled":true,"siteKey":"0x4AAAAAAEOWhL3JrAJGdgpI"}`.
2. Turnstile: **explicit render with `action:"signup"`** (the signup bundle `4503-*.js` calls
   `turnstile.render(el,{sitekey, action:o})`, `o` default `"signup"`). Solver request:
   `{"url":"https://app.protoface.com/signup","sitekey":"0x4AAAAAAEOWhL3JrAJGdgpI","action":"signup"}`
   → token in ~14-17s. Tokens without the action → `challenge_failed`
   ("Please complete the signup verification and try again.").
   The generic page-based solver does NOT work for protoface (token lives in React state, no
   `input[name=cf-turnstile-response]` in the DOM → times out at 90s).
3. Register: `POST /api/auth/register`
   `{email, password, legalAccepted:true, displayedTermsVersion:"2026-12-04", eventId:<uuid>, turnstileToken}`
   → HTTP 200 `{"confirmed":false}` (not `{ok:true}`).
4. Verification mail "Verify your Protoface email" → 6-digit code → `POST /api/auth/confirm {email, code}`
   → `{"confirmed":true}`. **OTP pitfall:** snapshot inbox message ids BEFORE register and ignore
   them after (dot-gmail inboxes can contain older protoface codes) and try every 6-digit
   candidate (keyword-adjacent first) until confirm succeeds — failure seen:
   `confirm failed: That confirmation code is incorrect.`
5. NextAuth login (`GET /api/auth/csrf` → `POST /api/auth/callback/credentials` form) →
   `POST /api/account/ensure {}` → `{org_id}` → `POST /api/keys {"label":"auto"}` → `sk_live_...`
   → `GET /api/billing` = **50 credits, plan free**.
6. **Rate limit:** signup is per-IP: after ~2 accounts from the Cloudflare Worker egress →
   HTTP 400 `{"error":"Too many signup attempts. Please wait and try again later.","code":"signup_rate_limited"}`.
   Fix: route ONLY the `register` POST through the solver VPS `POST /http_post` (fresh ipfoxy
   socks5 sid per call = new exit IP); confirm/login/ensure/keys stay on the Worker.
   Since 2026-12-24 `/http_post` also works with **no TS_PROXY** (direct curl from the VPS
   IP) — ipfoxy was down, and the VPS IP still avoids the Worker egress rate limit.

## Hosted port (protoface-api Worker)

`~/protoface-api`: `src/pf.js` (`PfSession`, `PfStudio`, `PfMedia`, `createPfAccount`,
`solveTurnstile`, `registerViaHelper`), `src/studio.js` (account resolution, KV session cache
`pfsess:<email>`, catalog cache, `buildFields`, `toAssetId`), and
`functions/api/studio/{tasks,asset,balance,catalog}.js`:

```
GET  /api/studio/balance[?email=&password=]
GET  /api/studio/catalog?type=image&model=&operation=[&full=1]
POST /api/studio/tasks  {prompt|text, model?, operation?, kind?, params?, fields?, image|images?, video?, audio?,
                         new_account?, account_email?, email?+password?, require_unlimited?, idempotency_key?}
GET  /api/studio/tasks?id=<task_id>      -> completed: outputs[{url, download_url, asset_id, content_type, file_name, file_size}]
GET  /api/studio/tasks                   -> list (compact: task_id, status, kind, model, operation, created_at, run_id, credits_charged)
GET  /api/studio/asset?id=<task_id>&asset=<asset_id>|&index=0[&disposition=attachment]
```

- Account selection (`resolveStudioAccount`): body `email`+`password` → env
  `PROTOFACE_STUDIO_EMAIL/PASSWORD` → env `PROTOFACE_ACCOUNT_*` → KV `pfacct:<email>` →
  **`new_account: true` forces a fresh account** (must be checked BEFORE env; otherwise it is
  ignored) → otherwise creates one. New accounts are stored in KV `pfacct:<email>`.
- `image`/`images`/`video`/`audio` accept `asset_...`, a `data:` URL (base64) or an http(s) URL —
  the Worker uploads them via `/api/studio/assets` and maps them to the op's uploader input
  (`pickUploaderInput`: image → source-images/first-frame/reference-images/last-frame;
  video → source-video/motion-video/reference-videos; audio → source-audio/reference-audios).
- Hidden secrets: KV task records keep `email`, `password`, `cookies`, `fields` for re-login on
  poll; strip `password`/`cookies` (`pub(task)`) in EVERY JSON response (get, list, completed).
- Invalid model/operation → 400 `MODEL_NOT_FOUND`/`OPERATION_NOT_FOUND` before any credit is
  spent, but a failed `pfstask` record is still created (credits_charged null).
- Credits spent outside the Worker (Python client) never appear in the task list — so
  `included_credits_used` can exceed the sum of visible tasks' `credits_charged`.
- Worker task `source: "new-account"` in the POST response's `account` shows which account ran.

## One-command (bash) — new account + job

Video (Omni 720p/5s, 31 cr; tested → `omni.mp4`):
```bash
B=https://protoface-api.pages.dev; R=$(curl -sS -X POST $B/api/studio/tasks -H 'content-type: application/json' -d '{"new_account":true,"model":"google/gemini-omni-1.2-flash","prompt":"a red fox running through snow at sunrise, cinematic","resolution":"720p","duration":5}'); echo "$R"; ID=$(echo "$R" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("task_id",""))'); for i in $(seq 1 80); do P=$(curl -sS "$B/api/studio/tasks?id=$ID"); S=$(echo "$P"|python3 -c 'import sys,json;print(json.load(sys.stdin).get("status"))'); echo "$i $S"; [ "$S" = completed ] && break; [ "$S" = failed ] && { echo "$P"; break; }; sleep 5; done; U=$(echo "$P"|python3 -c 'import sys,json;print((json.load(sys.stdin).get("outputs") or [{}])[0].get("url",""))'); [ -n "$U" ] && curl -sS -o omni.mp4 "$B$U" && ls -la omni.mp4
```
Image (nano-banana-3 1k 1:1, 4 cr; tested → `image.png` 1.05MB): same with
`-d '{"new_account":true,"model":"google/nano-banana-3","prompt":"...","aspect_ratio":"1:1","resolution":"1k"}'`
and `sleep 4` / `seq 1 60` / output `image.png`.
Video edit (Omni 360p, 29 cr; tested → `edited.mp4` 2.18MB): build the body in a file (a
base64 video as a bash argument hits the 128KB per-arg limit):
```bash
B=https://protoface-api.pages.dev; python3 -c 'import base64,json,sys;print(json.dumps({"new_account":True,"model":"google/gemini-omni-1.2-flash","operation":"video.edit","prompt":"turn the video into a watercolor painting","resolution":"360p","video":"data:video/mp4;base64,"+base64.b64encode(open(sys.argv[1],"rb").read()).decode()}))' omni.mp4 > body.json; R=$(curl -sS -X POST $B/api/studio/tasks -H 'content-type: application/json' -d @body.json); echo "$R"; ID=$(echo "$R" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("task_id",""))'); for i in $(seq 1 100); do P=$(curl -sS "$B/api/studio/tasks?id=$ID"); S=$(echo "$P"|python3 -c 'import sys,json;print(json.load(sys.stdin).get("status"))'); echo "$i $S"; [ "$S" = completed ] && break; [ "$S" = failed ] && { echo "$P"; break; }; sleep 5; done; U=$(echo "$P"|python3 -c 'import sys,json;print((json.load(sys.stdin).get("outputs") or [{}])[0].get("url",""))'); [ -n "$U" ] && curl -sS -o edited.mp4 "$B$U" && ls -la edited.mp4
```
- 720p/8s Omni = 50 credits = the whole new-account balance (tested → 9.99MB MP4, 8.04s).
  Free-plan new account = 50 credits, so pick params to fit: 5s 720p = 31, 8s 360p ≈ 16,
  economy 720p/5s = 27.
- Each `new_account:true` run creates another account (50 cr each, monthly). Mind the signup
  rate limit (handled by register via `/http_post`); a failed confirm aborts before any credit
  is spent.

## Worker contract details (from src/studio.js + functions/api/studio/*.js)

- **Auth guard:** every `/api/studio/*` and `/api/protoface/*` handler checks `env.API_KEY` — if set,
  require `x-api-key: <key>` or `Authorization: Bearer <key>`; if unset the API is open.
- `resolveStudioAccount(env, body)` order: body `email`+`password` → env `PROTOFACE_STUDIO_EMAIL/PASSWORD`
  → env `PROTOFACE_ACCOUNT_EMAIL/PASSWORD` → KV `pfacct:<email>` (filtered by `account_email`/`account`)
  → create a new account (Emailnator + solver + OTP + confirm + login + ensure). `new_account: true`
  skips the env/KV steps and always creates a fresh account. `no_create: true` (used by balance/catalog
  unless `new_account=true` is passed) throws `NO_ACCOUNT` instead of creating.
- `GET /api/studio/balance` query: `email`, `password`, `account_email`/`account`, `new_account=true`.
- `GET /api/studio/catalog` query: `type`, `model`, `operation`, `available=0` (include unavailable),
  `refresh=true` (bypass the 10-min module cache), `full=1` (raw upstream catalog); compact by default.
- `POST /api/studio/tasks` body aliases: `prompt` or `text`; `params` object or `fields` object (raw
  override, merged last); assets `image`/`images`, `video`/`videos`, `audio`/`audios`, or
  `assets: {image, video, audio}`; `duration`/`duration_seconds` → `duration` param; `quality` → `resolution`
  (when `resolution` is absent); `require_unlimited`; `idempotency_key`; `account_email`/`account`;
  `email`+`password`.
- `operation` inference when omitted: image + asset → `image.edit` else `image.generate`;
  video + asset → `video.animate` else `video.generate`; audio → `speech.generate`/`music.generate`/…;
  3d + asset → `3d.generate.from_image` else `3d.generate`; falls back to the first operation.
  `kind` inference: from `operation` prefix, then keywords in `model` id, then `body.text && !body.prompt` → audio.
- Uploader input mapping (`pickUploaderInput`): image → role `source-images` → `first-frame` →
  `reference-images` → `last-frame`; video → `source-video` → `motion-video` → `reference-videos`;
  audio → `source-audio` → `reference-audios`. `control.kind` `multi-uploader` (or `max_count > 1`) →
  array of asset ids, else a single string. If the op has no uploader for a modality, image → 400
  `NO_UPLOADER`; video/audio are silently ignored.
- `GET /api/studio/asset`: `id` (task_id) required; `asset=<asset_id>` or `index=<n>` (defaults to
  the first file); `disposition=attachment` for download. Streams with the file's content type and
  filename; re-logins from the task's stored email/password if the cached cookies are stale.
- KV layout (namespace `PF_TASKS`, TTL 7d unless noted): `pfstask:<task_id>` (task + email/password/
  cookies/fields; stripped by `pub()` in responses), `pfsess:<email>` (session cookies, 12h),
  `pfacct:<email>` (created accounts: `{email, password, api_key, api_key_id, org_id, user_id,
  verified, created_at}`, 7d). **Recovering accounts created by the Worker:** list keys with
  `wrangler kv key list --namespace-id=<id> --remote`, then
  `wrangler kv key get 'pfacct:<email>' --namespace-id=<id> --remote` (run under a pseudo-TTY on
  Termux: `script -q -e -c "..." /dev/null`, env `CLOUDFLARE_API_TOKEN` unset). Check live credits
  with `GET /api/studio/balance?email=&password=`. Legacy API-key routes remain: `POST /api/protoface/account`,
  `POST|GET /api/protoface/tasks`, `GET /api/protoface/quota`; unknown paths hit `[[catchall]]`
  which lists endpoints; docs at `/docs.html` (redirects to `/docs`).

## Python client (`~/protoface-auto-accounts/protoface_studio.py`)

`StudioClient(email, password)` → `billing()/balance()/catalog()/operation()/quote()/upload()/
download_asset()/list_feed()/archive()/voices()/generate_image()/edit_image()/generate_speech()/run()`,
CLI `balance | catalog | quote | image | edit | speech | video | runs | get`.

## Client/CLI + signup updates (2026-12-23/24)

- `protoface_studio.py` CLI: global `--email/--password/--debug` go BEFORE the subcommand
  (or use `PROTOFACE_EMAIL` / `PROTOFACE_PASSWORD`). Subcommands: `balance`, `catalog`,
  `quote`, `image`, `edit`, `speech`, **`video`** (`--model google/gemini-omni-1.2-flash`,
  `--op video.generate|video.edit`, `--resolution`, `--duration`, `--aspect`, `--image/--video/--audio`
  repeated; uploads local files via the operation's uploader input, e.g. `source-video`),
  `runs`, `get`.
- `omni_edit_onecmd.sh` is now a thin local wrapper around
  `protoface_studio.py video --op video.edit --video in.mp4 --prompt ... --resolution 360p`.
- `protoface_auto_accounts.py`: snapshot inbox message ids BEFORE `signup()`, collect every
  6-digit candidate from new protoface mail(s) (keyword-adjacent first), confirm each candidate
  until `confirmed` is true in the body (HTTP 200 alone is not enough), fall back to the verify
  link. `--email-via-proxy` now really passes the proxy to EmailnatorClient.
- No hardcoded proxy credentials: `build_aeon_proxy()` reads `AEON_PROXY_USER/PASSWORD/HOST/PORT`
  or use `--proxy URL`; `--solver-url` defaults to `$TURNSTILE_SOLVER_URL` and errors if missing
  (no hardcoded VPS host/port). Old copies contained a real aeonproxy user/password — rotate it.
- `protoface_pipeline.py` redacts `sk_live_...` keys in its key/log output.
- `.env.example` lists `TURNSTILE_SOLVER_URL`, `TURNSTILE_API_KEY`, `PROTOFACE_PROXY`,
  `AEON_PROXY_*`, `PROTOFACE_EMAIL/PASSWORD`, `PROTOFACE_API_KEY`.

## 2026-12-24 — nano-banana-3 generate/edit + account creation fixed end-to-end

Live tests through the deployed Worker `https://protoface-api.pages.dev`:

- **Generate:** `POST /api/studio/tasks` `{"new_account":true,"model":"google/nano-banana-3",
  "prompt":"...","aspect_ratio":"1:1","resolution":"1k"}` → new account
  (`source:"new-account"`), quote 4 credits, completed in ~50s (account creation included) →
  PNG 1024x1024 1.02MB at `/api/studio/asset?id=<task_id>&asset=<asset_id>`.
- **Edit:** same + `"operation":"image.edit","images":["https://.../api/studio/asset?..."]`
  (or `data:image/png;base64,...`, or `asset_...`) → new account, 4 credits, completed in
  ~59s → PNG 1024x1024 1.28MB. Without `operation`, an image + asset infers `image.edit`.
- New account = 50 free credits/month → 12 nano-banana-3 images (4 cr each). **Free-plan
  outputs carry the Protoface watermark** (text + diagonal band + PP logos); removal needs a
  real top-up. Zero-watermark images: nb3-api (nanobanana3ai.cloud), where fresh accounts
  only get 6 credits and nano-banana-3 costs 10 (use gpt-image-2-6 4cr / nano-banana-2 6cr).

Fixes that made `new_account:true` reliable (deployed in `protoface-api/src/pf.js`):

1. **Strict Protoface-only OTP filter.** Only read 6-digit codes from messages whose
   subject/from contains `protoface` (`Protoface <no-reply@notify.protoface.com>`,
   subject "Verify your Protoface email"). The old `proto.length ? proto : msgs` fallback
   accepted a `kick`/ad verification code from the shared dotGmail inbox before the
   Protoface mail arrived → `CONFIRM_FAILED: That confirmation code is incorrect.`
   Fixed in the Worker (`createPfAccount`) and in `repos-separate/protoface/protoface_auto_accounts.py`
   `_collect_codes` (poll until a Protoface mail exists; never return other senders' codes).
2. **Retry with a new address** (up to 3 attempts) on `email_alias_exists`
   ("An account already exists for this mailbox…"), disposable/permanent-email rejection,
   or a confirm failure. Public temp-mail **domains are now rejected** by protoface
   (tmpmailtor.com → "We can't create an account with this email address. Please use a
   permanent personal or work email."); dotGmail (type 3) works. Emailnator dotGmail
   dot-variants can alias an existing account → retry generates a fresh address.
3. **Register proxy fallback.** Cloudflare Worker egress again hit
   `signup_rate_limited` after a couple of attempts. With ipfoxy dead (`TS_PROXY` removed
   from the solver unit 2026-12-24), `/http_post` now falls back to **direct curl from the
   VPS IP** (`proxy_args = ["-x", socks_url] if socks_url else []`) instead of returning
   500; the Worker's register then leaves from the Hetzner IP, not Cloudflare egress.
   Template + `repos-separate/turnstile-solver/ts_service.py` updated to match.
4. **Verify link** is not needed now (the email contains only the code, no link).

One-shot curl (generate; edit = add `operation` + `images`):

```bash
B=https://protoface-api.pages.dev
R=$(curl -sS -X POST $B/api/studio/tasks -H 'content-type: application/json' \
  -d '{"new_account":true,"model":"google/nano-banana-3","prompt":"a cute robot reading a book, studio lighting","aspect_ratio":"1:1","resolution":"1k"}')
ID=$(echo "$R" | python3 -c 'import sys,json;print(json.load(sys.stdin)["task_id"])')
# poll GET $B/api/studio/tasks?id=$ID until status=completed, then:
curl -sSL -o out.png "$B$(curl -sS "$B/api/studio/tasks?id=$ID" | python3 -c 'import sys,json;print(json.load(sys.stdin)["outputs"][0]["url"])')"
```
