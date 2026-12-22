# Porting a Python reverse client to Cloudflare Pages Functions (JS) + deploy from Termux

When the user wants the account/generation flow as a hosted API (e.g.
`https://<project>.pages.dev/api/...`) instead of a local Python CLI.

## What was ported (nanobanana3ai + nano-banana-3 guest)

- `seroval_codec.py` → `src/seroval.js` (encodeTree/dumps/decodeTree/loads,
  node tags 0,1,2,3,4,5,6,7,9,10,11,12,13,14,25; `escapeString` `\x3C`/`\u2028`).
- `nanobanana3ai_images.py`/`_auth.py` → `src/nb3.js` (`Nb3Client`: request,
  `_serverFnGet/Post`, creditTable, quoteCredits, modelTrial, entitlements,
  freeQueueStatus, uploadReferences, generate, status, wait).
- `nano banana 3.py` (guest session) → `src/guest.js` (`GuestClient`:
  `_makeSession` cookie `device_info_first`, GET `/api/auth/session`,
  POST `/api/guest/session`, POST `/api/generate-grsai`,
  GET `/api/task-status-grsai?generation_id=`).
- `emailnator.py` + OTP signup → `src/signup.js` (`createAccount`,
  `solveTurnstile`, `signIn`, `extractOtp`).
- Router `functions/[[catchall]].js` for Pages (fallback for unknown /api).

## JS port pitfalls (Python → Workers JS)

- **`fetch` needs correct `this`**: `this.fetchImpl(url, ...)` in a method
  throws `Illegal invocation: function called with incorrect this reference`
  → `const doFetch = this.fetchImpl; await doFetch(url, ...)` or pass
  `fetch.bind(globalThis)`.
- **Seroval response detection**: response is a bare node `{"t":10,...}`.
  Python's check `not isinstance(raw.get("t"), str)` means: decode only when
  `'t' in raw && typeof raw.t !== 'string'` (root tag is a number). A string
  `s` in nodes is content, not a wrapper.
- **`_serverFnGet` query**: `?payload=` + `encodeURIComponent(JSON.stringify(
  encodeTree({data})))` — same JSON as POST body minus wrapper? No: GET sends
  the full `{"t":...,"f":127,"m":[]}` wrapper URL-encoded.
- **Async is everywhere**: `resolveAccount(env, sel)` became async (KV list) —
  every caller needs `await`; one missed `await` gave GETs with an empty
  cookie → site answers `{"error":"Unauthorized"}` (401) while other endpoints
  worked (hard to spot: `!` only in the balance path).
- **`atob`/`TextEncoder`/`crypto.subtle`/`crypto.randomUUID`** exist in Workers;
  `Buffer` does not. Base64 data URLs → `Uint8Array` via `atob`.
- **Protected image URLs**: site returns relative `/api/storage/file?key=...`
  which 403s externally → add an image proxy endpoint
  `GET /api/nb3/image?url=...&account=N` that re-fetches with the account
  cookie + Referer, and make returned `image_url`s absolute
  (`https://site.tld` + path).

## Pages project shape

```
<project>/
├── functions/api/...js     # Pages Functions (file-based routing; [[catchall]].js)
├── src/*.js                # shared modules (imported with ../../src/x.js)
├── public/_routes.json     # {"version":1,"include":["/api/*"],"exclude":[]}
├── public/index.html       # small docs page
└── wrangler.toml           # name, compatibility_date, pages_build_output_dir, kv_namespaces
```

- `_routes.json` `include:["/api/*"]` → only /api goes to Functions, static
  assets served directly. Root `/` then serves `public/index.html`.
- Secrets: `wrangler pages secret put KEY --project-name P` or
  `wrangler pages secret bulk file.json` (JSON `{"KEY":"value"}`), then
  **redeploy** so the binding shows up in the deployed version.
- KV: `wrangler kv namespace create NAME` → put `[[kv_namespaces]] binding/id`
  in `wrangler.toml`; accounts created via API stored as `acct:<email>`
  (merge with env `NB3_ACCOUNTS` lines `email<TAB>cookie`).
- Local handler test without workerd: import the exported `onRequest` in Node
  and call with a `Request` + fake `env` (`node test/local.mjs`).
- Always `wrangler pages functions build functions --project-directory .
  --outfile build/fn.js` before deploy to catch syntax errors early.
- `wrangler pages deploy --project-name P --branch main --commit-dirty=true`
  (either the folder arg or `pages_build_output_dir` from wrangler.toml).
- Delete the folder arg + build outputs from git if the user shares the repo.

## Deploying from Termux (Android) — wrangler fixes

1. `npm i -g wrangler` → bin shebang `#!/usr/bin/env node` fails on Termux
   (no `/usr/bin/env`): `termux-fix-shebang .../node_modules/wrangler/bin/*.js`.
2. `workerd` has no Android build: `Error: Unsupported platform: android arm64 LE`
   at require-time (crashes every command, even `whoami`). Patch
   `node_modules/workerd/lib/main.js` knownPackages: add
   `"android arm64 LE": "@cloudflare/workerd-linux-arm64"` and create a stub
   `node_modules/@cloudflare/workerd-linux-arm64/{package.json,bin/workerd}`
   (empty main). Real `wrangler dev` won't run; `deploy`, `pages`, `kv`,
   `secret` do (they don't spawn workerd).
3. `wrangler login` localhost callback dies if the user is slow →
   `wrangler login --device --browser false` prints `dash.cloudflare.com/
   oauth2/device/verify` + code (5 min window). Run it in a background task and
   show the user the link/code immediately.
4. `wrangler pages functions build --outfile /tmp/x.js` permission denied on
   Termux → write into the project (e.g. `build/x.js`).
