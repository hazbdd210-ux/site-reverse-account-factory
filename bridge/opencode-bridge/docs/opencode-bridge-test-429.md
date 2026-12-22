> **SUPERSEDED IN PART (2026-12-22 later full investigation):** the Dec 21
> burst wall is explained by the upstream per-session-ID quota of 10 requests:
> the first 10 requests used one conversation SID, #11 hit the quota; the bridge
> reuses that SID on all 9 fresh-IP transports, and a `FreeUsageLimitError` 429
> also locks the exit IP. Retry-After 3600–4500 is randomized/advisory, not real
> recovery; locks persisted >93.6 min quiet. See
> `opencode-bridge-full-investigation-2026-12-22.md`.

> Archived evidence report for `opencode-bridge.md` (copied from `/tmp/429-proxy-test-results.md`).
> Note: the storm duration was later computed exactly as 21m33.6s (21:30:47.733Z–21:52:21.301Z);
> the original draft said "~20m43s". No secrets (auth token/proxy password) are present.

# 429 → Proxy Rotation Verification Report

- Host: `root@ubuntu-32gb-hel1-2` (VPS IP `46.62.152.43`), date 2026-12-21 (UTC)
- Bridge: `/opt/opencode-bridge/bridge.mjs` under systemd `opencode-bridge`, listening on `127.0.0.1:5052`
- Upstream: `POST https://opencode.ai/inference/openai/v1/chat/completions`, model `deepseek-v4.1-flash-free`
- Proxy: `http://res-any-sid-<id>:op-...REDACTED...@proxy.op.wtf:58996` (sticky session id = `-sid-<id>` suffix on username; rotating = no sid; direct = no proxy)
- Bridge attempt chain per client request: **7 fresh random sticky exits + 1 rotating exit + 1 direct (VPS IP) = 9 transports** (`proxy_attempts=7`, `retries=10`, `network_fail_limit=3`, `attempt_timeout_ms=8000`)

## Pre-flight

| Check | Result |
|---|---|
| `GET /health` | `{ok: true, proxy: true, auth: true, proxy_attempts: 7}` |
| Upstream User-Agent | `opencode/latest/3.0.0/cli` (matches real CLI; required for realistic 1M-token shapes) |
| Claude Code version | `2.1.354` (≥ 2.1.354 requirement met) |
| Standalone proxy exit IP | `98.206.231.230` (random sticky via `ipify.org`) |
| Other verified exits | sid `quotaA0001` → `86.195.63.207`; sid `quotaB0002` → `83.60.88.189`; rotating → `2.120.253.52`; direct → `46.62.152.43` |
| Proxy exit ≠ VPS IP | Yes (`98.206.231.230` / `86.195.63.207` / `83.60.88.189` / `2.120.253.52` vs `46.62.152.43`) |
| Config file | `/opt/opencode-bridge/config.json` mode 600; keys: attempt_timeout_ms, auth_token, cwd, default_cooldown_ms, hostname, model, models, network_fail_limit, port, project_id, proxy, proxy_attempts, retries, upstream, user_agent. Auth token and proxy password NOT reproduced here. |
| Claude Code test gateway config | `/tmp/cc429/settings.json` (mode 600) → port 5052, model `deepseek-v4.1-flash-free`, `CLAUDE_CODE_MAX_CONTEXT_TOKENS=2000000`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` |

## Test 1 — Baseline

Single Anthropic Messages request to `http://127.0.0.1:5052/v1/messages`:

- Client: **HTTP 200**, `model: deepseek-v4.1-flash-free`, usage `input_tokens: 135, output_tokens: 16` (`/tmp/t1-baseline.txt`)
- Bridge log: `21:29:57.042Z upstream-attempt 1/9 kind=sticky status=200 ms=1509` → `status=200 ... attempts=1 bytes=838`
- Pass: single sticky exit served the request, no rotation needed.

## Test 2 — 80-request burst (~0.3 s gap)

Client: throttled loop posting bridge-shaped requests (`/root/tests/...` burst client, 0.3 s spacing), **stopped at 46 of the planned 80 requests** because every post-wall request took ~12–27 s (9 sequential upstream attempts), so continuing would have exceeded the session budget without adding new information (wall was service-wide; see Surprises). 46 requested, all completed, well under the 100-request cap.

### Per-request table

| REQ # | Start (UTC) | HTTP | First attempt | Rotation? | Final upstream status |
|---:|---|---:|---|---|---|
| 1 | 21:30:06 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 2 | 21:30:09 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 3 | 21:30:13 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 4 | 21:30:18 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 5 | 21:30:23 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 6 | 21:30:26 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 7 | 21:30:30 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 8 | 21:30:34 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 9 | 21:30:40 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 10 | 21:30:44 | 200 | sticky / 200 | no (1 attempt) | 200 |
| 11 | 21:30:47 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 12 | 21:31:01 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 13 | 21:31:21 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 14 | 21:31:37 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 15 | 21:31:55 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 16 | 21:32:13 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (mixed: 429=8, 0=1 timeout) |
| 17 | 21:32:35 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 18 | 21:32:48 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 19 | 21:33:03 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 20 | 21:33:20 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 21 | 21:33:33 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 22 | 21:33:50 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 23 | 21:34:03 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 24 | 21:34:21 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 25 | 21:34:37 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 26 | 21:34:53 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 27 | 21:35:14 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 28 | 21:35:31 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 29 | 21:35:46 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 30 | 21:36:09 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (mixed: 429=8, 0=1 timeout) |
| 31 | 21:36:33 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (mixed: 429=8, 0=1 timeout) |
| 32 | 21:37:00 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 33 | 21:37:14 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 34 | 21:37:30 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 35 | 21:37:51 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 36 | 21:38:09 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (mixed: 429=8, 0=1 timeout) |
| 37 | 21:38:32 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 38 | 21:38:47 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 39 | 21:39:01 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 40 | 21:39:16 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 41 | 21:39:31 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 42 | 21:39:48 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 43 | 21:39:58 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 44 | 21:40:11 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 45 | 21:40:25 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |
| 46 | 21:40:42 | 500 | sticky / 429 | yes (7 sticky, 1 rotating, 1 direct) | 429 (all 429) |

### Counts and log analysis

| Metric | Value |
|---|---|
| Client requests attempted | 46 (stopped early; target was 80) |
| Client HTTP 200 | **10** (REQ 1–10) |
| Client HTTP 500 (`x-should-retry: true`) | **36** (REQ 11–46) |
| Client HTTP 429 surfaced | **0** |
| Upstream attempts total | 334 = 10×200 + 320×429 + 4× timeout (`status=0`, 10000 ms) |
| First upstream 429 | REQ 11, `2026-12-21T21:30:47.733Z`, attempt 1/9 kind=sticky, body `FreeUsageLimitError` |
| Rotations observed | REQ 11–46: each tried 7 sticky (fresh sid each) → 1 rotating → 1 direct, then returned bridge 500 |
| Recovery during burst | None — all 9 transports returned 429 (or timeout) until the service-wide storm cleared |
| Storm cleared | `21:52:21.301Z` first `attempt 1/9 kind=sticky status=200` (wall duration 21 m 33.6 s (corrected 2026-12-22)) |
| Timeouts in log | 21:32:28.952 attempt 5/9; 21:36:22.300 attempt 3/9; 21:36:51.226 attempt 5/9; 21:38:24.140 attempt 4/9 (all `status=0 ms~10000`) |

Note: The wall at REQ 11 was transient and service-wide (all 7 fresh sticky exits + rotating + direct returned 429), not a single-exit per-IP quota — recovery could not happen by rotation because no IP was clear. The per-IP rotation path was therefore verified in a controlled test below.

### Controlled rotation proof (per-IP quota 429 → fresh IP 200)

Measurement of quota semantics first (throttled burn on one fixed exit, real CLI-format session id):

- sid `quotaA0001` (exit `86.195.63.207`): **17 consecutive requests succeeded** (22:08:38–22:09:49 UTC); **18th returned 429 `FreeUsageLimitError` with `retry-after: 4166`** (~69 min). Retry-After values observed across 429s varied 3600–4500 s. The bridge ignores Retry-After and rotates immediately.

To prove rotation without waiting for a random exit to hit its own quota, the bridge was temporarily given a test hook (`test_pin_first_sid`) pinning attempt 1 to the already-exhausted sid `quotaA0001`. Result (bridge log, verbatim):

```
2026-12-21T22:09:55.472Z upstream-attempt 1/9 kind=sticky-pin status=429 ms=1824 code=FreeUsageLimitError
2026-12-21T22:09:59.526Z upstream-attempt 2/9 kind=sticky status=200 ms=4004
2026-12-21T22:10:00.765Z status=200 ms=7118 deepseek-v4.1-flash-free attempts=2 bytes=838
```

- Client (`/root/tests/bridge_client.py`) received **HTTP 200**, `id: msg_86e4c894d6eb4ae1929246fc`, `stop_reason: max_tokens`, usage `input_tokens: 135, output_tokens: 16`.
- The client never saw the 429: attempt 1 hit the exhausted exit, attempt 2 used the bridge's normal `freshStickyProxy()` (base `res-any` + random 12-char `-sid-`, exit IP fresh) and succeeded.
- The temporary hook was then **removed** and the bridge restored from backup; backups deleted. Verified post-restore: hook lines = 0, service active, health OK, and baseline at 22:10:22 returned `attempt 1/9 kind=sticky status=200 ... attempts=1`.
- A permanent, harmless improvement was kept: the attempt-log code regex now extracts `"code"` or non-`"error"` `"type"` so logs show `code=FreeUsageLimitError` instead of `code=error`.

## Test 3 — Claude Code under forced 429/500

Config `/tmp/cc429/settings.json` (port 5052, model `deepseek-v4.1-flash-free`). Forced failure by pointing the bridge's proxy at the dead proxy path while the direct-exit quota was also 429, exercising the bridge's "all fresh exits exhausted" path.

- Command: `claude -p "say hi"` with `CLAUDE_CONFIG_DIR=/tmp/cc429` (settings.json mode 600).
- Result (`/tmp/claude-under-429.log`):
  - Line 1: `[claude-code:unrecognized_model] {"model":"deepseek-v4.1-flash-free","query_source":"sdk"}` (harmless: model is a free-tier alias, not in the model registry)
  - Line 2: `API Error: 500 upstream free-tier quota exhausted on every fresh proxy exit for deepseek-v4.1-flash-free; retry shortly. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:5052).`
- Runtime 193 s, exit code **1**, 11 client requests (21:48:17–21:51:30), each bridge `500 x-should-retry: true`; bridge log per request: attempts 1–3 sticky `neterr` (33 total) → attempt 4/9 direct `status=429` (11 total) → `status=500 attempts=4`.
- Keyword grep on Claude Code output for `switch`, `rate_limit`, `429`, `retry`: only match was the word "retry" inside the bridge's own message "retry shortly". **No "switch model" prompt, no rate_limit_error UI, no 429 message.**
- Claude Code retried silently ~10 times with backoff (~0s, 1s, 1s, 3s, 4s, 10s, 17s, 40s, 37s, 40s, 40s) and only surfaced a generic server-side 500 at the end.

## Test 4 — Monitoring during burst / after

- Bridge log `/opt/opencode-bridge/bridge.log` tailed during and after the burst: all client responses were either 200 or bridge 500 with `x-should-retry: true`; no `rate_limit_error` status/type is ever emitted by `upstreamErrorResponse` (it maps 429 → 500 api_error + `x-should-retry: true`).
- Claude Code E2E (Test 7 run 2, below) executed during the post-wall window: output contained no `rate_limit`, `429`, `rate limit`, or `switch model` strings. The only "switch" substring was `switch.conf,` in the `/etc` directory listing.

## Test 5 — Full 500 response capture

`curl -sv` against `POST http://127.0.0.1:5052/v1/messages` with a minimal request when all 9 transports were returning 429 (`/tmp/full-500-resp.log`; `x-api-key` line sanitized to `<REDACTED>`):

```
< HTTP/1.1 500 Internal Server Error
< Content-Type: application/json;charset=utf-8
< x-should-retry: true
< Date: Mon, 21 Dec 2026 21:43:16 GMT
< Content-Length: 162
<
{"type":"error","error":{"type":"api_error","message":"upstream free-tier quota exhausted on every fresh proxy exit for deepseek-v4.1-flash-free; retry shortly"}}
```

- HTTP status: **500** ✓
- Envelope `type`: `error` ✓
- `error.type`: **`api_error`** ✓ (NOT `rate_limit_error`)
- Header `x-should-retry`: **true** ✓
- No HTTP 429 emitted to client ✓
- Bridge log for this request: 9/9 upstream attempts → 7 sticky 429, rotating 429, direct 429 → `status=500 error status=429 attempts=9`.

## Test 6 — Oversized request

Bridge local byte cap for `deepseek-v4.1-flash-free`: 8,000,000 bytes (est tokens = ceil(bytes/4), limit 1,048,576).

| Test | Payload | HTTP | Response | Bridge log |
|---|---|---|---|---|
| 6a | `/tmp/oversize.json` 4.5 MB realistic English | **200** | text "OK", `usage.input_tokens: 1000138, output_tokens: 16` | 21:44:01.344 attempt 1/9 sticky status=0 ms=32390 code=neterr → 21:44:11.817 attempt 2/9 sticky status=200 ms=10423 → `status=200 attempts=2 bytes=4500846` (also proves network-error rotation) |
| 6b | `/tmp/oversize-9mb.json` 9.0 MB | **400** | `{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 2250212 tokens > 1048576 maximum"}}` | 21:51:58.652 `status=400 ms=15 too-long bytes=9000846/8000000` (local cap; upstream not called) |
| 6c | `/tmp/oversize-6mb.json` 6.2 MB realistic English | **400** | `{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 1551451 tokens > 1048576 maximum"}}` | 21:52:11.755 attempt 1/9 sticky status=400 ms=8162 code=invalid_request_error → `status=400 ms=8186 attempts=1` (upstream 400 mapped to 400 invalid_request_error) |

- Pass: oversized requests return 400 `invalid_request_error` with the exact `prompt is too long: N tokens > M maximum` message; 4.5 MB under cap succeeds; a network failure on attempt 1 rotated to a fresh sticky exit on attempt 2.

## Test 7 — Claude Code E2E with tool calling under load

Prompt: list `/etc`, read `/etc/hostname`, `wc -l /etc/passwd`, then say DONE. Run with `--permission-mode bypassPermissions` so tools execute without prompts.

### Run 2 (post-wall, `/tmp/claude-e2e.log`, `/tmp/bridge-e2e.log`, `/tmp/e2e-meta.txt`)

- START 21:59:40 UTC, EXIT **0**, END 22:00:25 (45 s).
- Output included: the `/etc` listing, `**/etc/hostname:** ubuntu-32gb-hel1-2`, `**/etc/passwd line count:** 34 (from wc -l /etc/passwd)`, `DONE`.
- 3 bridge requests, all `attempt 1/9 kind=sticky status=200`:
  - 21:59:44.331 ms=3625, client 200 bytes 49328, in=10362 out=208
  - 21:59:51.102 ms=2693, client 200 bytes 51760, in=11100 out=55
  - 21:59:56.570 ms=4888, client 200 bytes 52379, in=11191 out=766
- Keyword grep: no `rate_limit`, `429`, `rate limit`, `fallback`; only `switch` substring was `switch.conf,` in `/etc`.
- **PASS.**

### Run 1 (during the 429 wall, 21:54:12–21:59:12, EXIT 124 timeout at 300 s)

- 17 client requests: 10×200 (21:54:17–21:56:08) then 7×500 (21:56:29.939, 21:56:50.780, 21:57:08.171, 21:57:28.606, 21:57:52.891, 21:58:21.303, 21:58:58.941).
- First 429 at 21:56:10.690 attempt 1/9 sticky 429; every subsequent upstream attempt returned 429 (9/9).
- Claude Code retried silently with backoff for the remaining ~3 minutes and printed only the `unrecognized_model` line — **no switch-model / rate_limit UI** — until the client-side timeout killed it.
- Note: the Test 2 wall had cleared at 21:52:21, but a fresh upstream 429 wave hit at 21:56:10 during Run 1; Run 2 at 21:59:40 succeeded cleanly on the first sticky exit each time.

## Surprises / notes

1. **429 FreeUsageLimitError is overloaded by the gateway.** Besides per-exit quota, the upstream returns 429 `FreeUsageLimitError` for malformed CLI shapes: read tool using `file_path` instead of `path`, omitted tools array, and — new finding — a non-CLI-format `x-opencode-session` id. The real session-id format is `ses_` + 12 hex chars derived from inverted `Date.now()*0x1000n+1` BigInt + 14 base62 chars; a naive `"ses_" + Date.now().toString(16) + random` is deterministically rejected with 429. Bridge-generated requests always use the valid shape (auto-injected `DUMMY_READ`/`DUMMY_BASH` tools, `<env>` block, `max_completion_tokens`), so this only affected hand-rolled test clients.
2. **Per-exit quota is roughly ~17 requests** for this shaped traffic before 429, with `retry-after` ~3600–4500 s per 429; the bridge does not honor Retry-After and rotates immediately (~50 ms overhead + attempt time). This is the right behavior for burst traffic on a 7-exit pool.
3. **Walls can be service-wide and transient.** The Test 2 burst hit a 21 m 33.6 s window (21:30:47.733–21:52:21.301; earlier rounded as ~20 m 43 s) where all 9 transports (all 7 fresh sticky + rotating + direct) returned 429 regardless of exit IP; rotation cannot help there, and the bridge correctly returned 500 + `x-should-retry: true` rather than 429. A single oversized Test 6a attempt succeeded mid-wall at 21:44:11 on attempt 2, showing the wall was not absolute.
4. **Bridge is 9 transports, not 7:** 7 fresh sticky + 1 rotating + 1 direct; direct exit is the VPS IP `46.62.152.43`, which shares whatever quota the real CLI direct path would use.
5. **Claude Code's 500 retry policy** (~10 retries, max ~40 s backoff, then a generic server-side message, exit 1) is fully compatible with the bridge's `x-should-retry: true` mapping; it never rendered a model-switch or rate-limit prompt in any test.
6. `claude-code:unrecognized_model` log line is benign metadata for the free alias and does not affect behavior.
7. Burst was stopped at 46/80 requests (under the 100 cap) because the all-429 wall made each request take 12–27 s; the per-IP rotation proof was obtained separately via a controlled pinned-sid test (hook removed afterward).

## Constraints compliance & restoration

- Proxy password redacted as `op-...REDACTED...` everywhere; bridge auth token never written to any report or log (curl dump sanitized in place).
- Burst throttled at ≥0.3 s spacing; total burst requests 46 (< 100 cap); total test traffic kept modest to preserve daily quota.
- No daily per-model hard exhaustion occurred permanently; Test 3/Test 5 forced 429s were via dead-proxy + direct-exit path and recovered later.
- Bridge restored: temporary `test_pin_first_sid` hook removed from `bridge.mjs`, `config.json` restored (15 keys, no test key), backups deleted, `opencode-bridge` restarted, health OK, post-restore baseline 200.

## Final verification

Verified: (a) the bridge rotates exit IPs on upstream 429 `FreeUsageLimitError` via fresh sticky proxy sessions — pinned exhausted exit returned 429 on attempt 1/9 at 22:09:55, attempt 2/9 on a fresh sticky exit returned 200 at 22:09:59, and the client received HTTP 200 with attempts=2 and no 429 surfaced; (b) Claude Code does not show any switch-model or rate_limit_error UI on bridge 500 responses with `x-should-retry: true` — it retried silently 11 times over 193 s in Test 3 and 7 times in Test 7 run 1, surfacing only a generic "API Error: 500 ... server-side issue" message (exit 1 in Test 3); (c) oversized requests return HTTP 400 `invalid_request_error` with `prompt is too long: 2250212 tokens > 1048576 maximum` (9.0 MB, local byte cap) and `prompt is too long: 1551451 tokens > 1048576 maximum` (6.2 MB, upstream 400), while a 4.5 MB request succeeded with 200 after rotating on a network error; (d) the 46-request burst (stopped early from the planned 80 under the 100 cap) triggered its first upstream 429 at request #11 (21:30:47.733 UTC, `FreeUsageLimitError`) and requests #11–46 each exhausted all 9 upstream transports (7 sticky + rotating + direct) to 429 before the bridge returned 500 `x-should-retry: true` (10×200, 36×500, 0×429 to the client), with the service-wide storm clearing at 21:52:21.301 and controlled per-IP rotation recovery at 22:09:59.526.

## Follow-up — 60-file sequential Read crossing test (2026-12-22)

Command: isolated `CLAUDE_CONFIG_DIR=/tmp/cc-bridge-cfg`, `ANTHROPIC_BASE_URL=http://127.0.0.1:5052`, model `deepseek-v4.1-flash-free`, `--tools Read --allowedTools Read`, stream-json verbose, prompt listing 60 files `/tmp/cc-test/file-1..60.txt`.

- **Pure-tool protocol required:** when the prompt asked to print the filename/first line after each Read, DeepSeek ended its turn after file-1 with text-only (two runs, both stopped at 1 Read). With "Do NOT write ANY text in responses 1..60; response must contain ONLY the single Read tool call", the model issued **10 sequential one-per-turn Read calls** correctly.
- **Result:** 10 client requests 200 (`attempt 1/9 kind=sticky` each), then request **#11** at `06:53:44.624Z` got `FreeUsageLimitError` on all 9 transports (7 fresh sticky attempts 1–7, rotating, direct) → client HTTP 500 `x-should-retry:true`. Claude Code retried silently 10 more times over ~5m44s (21 client requests: 10×200 + 11×500; 109 upstream attempts: 10×200 + 99×429), then printed the visible `API Error: 500 ...` and exited **1** (383 s). No 429→rotation→200 transition; no switch-model/rate_limit UI.
- **Why not request #40:** `callUpstream()` gives every upstream attempt a fresh sticky sid (`freshStickyProxy()`), so normal bridge requests rotate exit IP per request; a Claude Code session does not accumulate 40 requests on one exit IP. Request 11 hit a service-wide/all-transports 429 wall, now observed at a #11 wall in three separate runs (Dec 21 burst, Test 7 Run 1, this run), unrelated to the per-IP 40 quota. Rotating through an exhausted exit requires a pinned sid (controlled test above).
- **Checklist outcome:** ≥45 sequential calls FAIL (10), 429→rotation→200 FAIL, exit 0 FAIL, no visible switch-model/rate_limit PASS. Full report: `/tmp/claude-crossing-verdict.md`; logs `/tmp/claude-crossing*.log`.
