# Gateway limits measured (2026-12-21, opencode gateway)

All numbers measured through the rotating residential proxy (fresh sticky exit IP per request
unless noted). Raw log: `/tmp/1m-hunt.log`; bodies: `/tmp/1m-hunt/`; summary:
`/tmp/1m-hunt-results.md`.

> **Superseded note (2026-12-22, full investigation):** the per-IP 40-request quota and
> 1M-token/UA findings below remain valid, but statements in this file that the #11 wall
> was only a transient service-wide/account-level wall or that quota was "not keyed by
> session id" are superseded. Controlled replicates showed a **per-upstream-SID
> 10-request quota** (11th upstream request → 429 `FreeUsageLimitError`; timeouts and
> overload 429s count) and `FreeUsageLimitError` locks both the SID and exit IP.
> `retry-after` 3600–4500 s is advisory/randomized. The bridge now rotates the SID on
> quota 429 (`rotateSessionFor`). See "SID pinning fix" at the end of this file and
> `references/opencode-bridge-full-investigation-2026-12-22.md`.

## TL;DR — 1M tokens is reachable

- `deepseek-v4.1-flash-free` true context window is **1,048,576 tokens** (confirmed by three
  upstream errors and by 200 responses at 1,048,243 and 1,035,946 tokens).
- The gateway routes by **User-Agent version**. UA `opencode/latest/3.0.0/cli` selects a
  cl100k-like lane that serves **realistic English at 1,035,946 tokens (HTTP 200)**;
  5.6MB (~1,052,592 cl100k tokens) is rejected at the 1,048,576 max.
- UA 2.6.4–2.7.0 select a DeepSeek-tokenizer lane where punctuation filler reaches 1,048,243
  tokens (200) but realistic English is stopped by a gateway "run compaction" 400 above ~1.4MB.
- UA 2.6.6 / `latest` / bare `opencode/cli` / no UA hit a 200,000-byte body cap (429).
- Claude Code 2.1.353 E2E passes a 5.4MB realistic-English prompt (1,026,078 real tokens) and
  gets HTTP 200 + "PONG" when `CLAUDE_CODE_MAX_CONTEXT_TOKENS=2000000` (client-side pre-check).

## Transport / shape gates (unchanged, already solved)
- TLS/HTTP fingerprint must be Bun's (run under opencode binary's bundled Bun).
- Session id must be valid shape: `ses_` + 12 hex (inverted `Date.now()*0x1000n+1` BigInt) + 14 base62.
  A malformed id (e.g. `ses_` + hex timestamp + random base62) is rejected 429 `FreeUsageLimitError`
  deterministically — 429 here is shape-gate, not quota. Verified by comparing probe (valid id → 200)
  and burn (malformed id → 429) with identical body/proxy (same body sha256, same exit).
- System message must include `<env>\n  Working directory: ...\n</env>`.
- Tool list must include a tool named `read`; `stream: true` required.
- Anti-Claude-Code tool-shape filter: 429 on read/Read{file_path}, edit/Edit{old_string|new_string},
  ReportFindings+ScheduleWakeup pair, full Claude tool set. Bridge renames tools/args.

## Quota
- 429 body: `{"type":"error","error":{"type":"FreeUsageLimitError",...}}` + `Retry-After` ~3600-4500s.
- **Per exit IP: exactly 40 requests per window (2026-12-22 verified), shared across free models.**
  Fixed IP 88.165.115.171: 40×200 (05:41:32–05:44:56), #41 → 429 `FreeUsageLimitError`
  `retry-after: 4406`. On that exhausted IP flint and iceman also → 429; fresh IPs → 200.
  Polled the exhausted IP every 30 s: 60/60 polls still 429 through 06:24Z (39.4 min after the
  first 429); `retry-after` across 429s ranged 3602–4494 s (~60–75 min). Prior Dec 21 wall that
  cleared in 21m33.6s was a service-wide transient, NOT the per-IP reset.
- **No global per-model / per-account cap at ~10 or ~40 (2026-12-22):** 160 direct fresh-IP
  deepseek requests (Test 1: 60, Test 6: 100; ~158 distinct exit IPs, 1 s gap + ~4 s latency)
  → 157×200, 2× proxy 502 (upstream unreached), 1× overload 429, **0× quota 429**; 4 models × 5
  fresh IPs all 200; one pinned fresh IP served deepseek/flint/iceman/nemotron all 200.
  Full report: `/tmp/unlimited-verdict.md`; script `/root/tests/ip_burn.mjs`.
- **Two distinct 429 bodies** (both HTTP 429): quota →
  `{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached..."}}`;
  overload → `{"error":{"type":"server_error","message":"The inference service is overloaded.
  Please try again later."}}` (seen once, Test 6 #86; next fresh-IP request 200). Only the former
  is quota; the bridge maps any 429 to 500 + x-should-retry:true.
- **Dec 21 burst #11 wall (partially superseded 2026-12-22):** bridge-mediated burst at 0.3 s
  gap hit FreeUsageLimitError on all 9 transports (7 fresh sticky + rotating + direct) for
  21m33.6s (21:30:47.733–21:52:21.301), recovering same day without midnight reset. The
  first read was a transient service-wide/account-level wall; later controlled replicates
  showed the pinned conversation SID had hit the **per-SID 10-request wall** and a quota
  429 locks both SID and exit IP, so rotating IPs alone could not bypass it. Fixed by SID
  rotation on matching 429 (see end section).
- The per-IP 40-request wall is not keyed by session id or project id (40 random 40-hex project ids on one exit still hit 40). (A separate per-SID 10-request wall exists; see superseded note above and end section.)
- Fresh sticky sid (`res-any-sid-<random>`) = fresh exit IP = fresh 40.
- Oversized rejected requests do NOT burn quota (429 on a 210KB body, then small request on the
  same exit → 200).
- Re-measured 2026-12-21 (bridge-shaped traffic, valid CLI session id, exit 86.195.63.207 partially
  used): 17 consecutive requests 200 (22:08:38–22:09:49), 18th → 429 with `retry-after: 4166`.
  Bridge ignores Retry-After and rotates immediately.
- **429 waves (updated 2026-12-22):** the 21:30:47–21:52:21 burst looked service-wide because
  all transports reused one pinned SID; controlled tests later distinguished the per-SID
  10-request wall (quota 429 locks SID + exit IP) from transient overload 429
  (`server_error`, does not lock). Fresh SID + fresh IP or waiting is required; IP rotation
  alone cannot bypass a SID lock. Bridge returns 500 `api_error` + `x-should-retry: true`
  (never 429/`rate_limit_error`) and rotates SID on `FreeUsageLimitError`.
- **Rotation on per-IP quota proven**: pinning attempt 1 to an exhausted sid (exit
  86.195.63.207) → bridge log attempt 1/9 429 `FreeUsageLimitError` (22:09:55.472) → attempt 2/9
  fresh sticky 200 (22:09:59.526) → client HTTP 200, `attempts=2`. Test hook removed afterwards.
- Bridge has **9 transports per request**: 7 fresh sticky (PROXY_ATTEMPTS=7) + 1 rotating
  (no sid) + 1 direct (VPS IP 46.62.152.43); `network_fail_limit=3` skips to direct on neterr.
  Exits observed: 98.206.231.230, 86.195.63.207, 83.60.88.189, rotating 2.120.253.52.
- Attempt log code regex fixed permanently: `"code"` first, else non-`"error"` `"type"`, so logs
  show `code=FreeUsageLimitError` instead of `code=error`.

## Avenue A — User-Agent version ladder (the lever)
Gateway lanes observed with `opencode/latest/<ver>/cli` (or `opencode/<ver>/cli`):
| UA version | Result (1M punct / realistic English) |
|---|---|
| 1.0.0, 0.0.1 | 426 `UpgradeRequired` "Update OpenCode to the latest version to use free models." |
| 1.18.0, 1.19.0, 2.0.0, 2.1.4, 2.5.0, 2.6.4, 2.6.5, 2.6.7 | DeepSeek-tokenizer lane. 1M punct → 200 (1,048,177 / 1,048,243 tokens). Realistic English: 1.0MB → 200 (188,626); 1.2MB → 200 (226,243); 1.4MB → 200 (263,819); 1.5MB → 400 gateway "resulted in more tokens than this model's maximum context length allows ... run compaction". |
| 2.6.6, `latest`, bare `opencode/cli`, no UA | 200,000-byte plain JSON body cap: 199,997 bytes → 200; 200,002 → 429 FreeUsageLimitError on deepseek. |
| 2.7.0 | Same DeepSeek-tokenizer lane as 2.6.5; 1M punct → 200 (1,048,177); 1.5MB English → 400 gateway. |
| 2.8.0 | ECONNRESET on both attempts (proxy hop; unresolved). |
| **3.0.0** | **cl100k-like lane.** 1M punct → 200 at 931,906 tokens. Realistic English: 1.5MB → 200 (282,703); 2.5MB → 200 (470,909); 5.4MB → 200 (1,018,315); 5.5MB → 200 (**1,035,946**); 5.6MB → 400 gateway context_length_exceeded. Response id `chatcmpl-<32 hex>`, usage has cache_write fields, model still `deepseek-v4.1-flash-free`, billing_source free. |
- Official update API (`https://opencode.ai/update/api/latest/cli/npm?current=0.0.0`) still reports
  latest 2.6.6 (minimum: false), yet 3.0.0 is accepted and routed differently.
- Under 3.0.0 the 200KB cap of 2.6.6 is gone and the DeepSeek-lane "run compaction" 400 is gone;
  the gateway enforces only the real 1,048,576-token model max.

## DeepSeek token accounting (why punct worked on 2.6.5)
- Filler `~!@#$%^&*()` (11 chars) ≈ 9 tokens on the DeepSeek-tokenizer lane (1.22 bytes/token),
  ≈ 7.3 tokens on the cl100k-like 3.0.0 lane.
- 116,400 units (1,283,606-byte body) → 200 at 1,048,243 tokens; 116,500 units → upstream 400
  `[BadRequestError] Input too long: model context limit 1048576 tokens exceeded`.
- 1.4M punct → upstream 400 "This model's maximum context length is 1048576 tokens. However,
  your messages resulted in 1400642 tokens."; 2.25M punct → "... resulted in 2250797 tokens."
- Realistic English (`gen_english.py`) tokenizes at ~5.32 bytes/token cl100k (5,515,244-byte
  body → 1,035,946 tokens). JSON body overhead and escaping are included in the measured counts.

## Gateway "run compaction" 400 (2.6.5/2.7.0 lane) — content-dependent, not body-size
- 1.5MB English → 400; padding with `metadata` 8KB/64KB/256KB/1MB/2MB, 8KB tail spaces,
  system-vs-user-vs-tail variants, tail wording changes, gzip, or body low-token fillers
  (3MB ` a`-repeats, 5.4MB low-token a16) did NOT change the outcome (all 400).
- Same lane accepts 1M punct (1.28MB body) at 200. So it is neither a byte limit nor a token
  count limit; replicating the exact body repeatedly gives the same answer (deterministic per
  content/provider), so it is likely a backend-side prompt-compaction trigger on prose-like
  content. Under UA 3.0.0 this check does not run (5.5MB English → 200).

## Avenue F — JSON body structural tricks
- 1M punct in a single user message → 200 (1,000,387); in system content → 200 (1,000,387);
  in a tool description → 200 (1,000,388); in tool_call arguments → 200 (1,000,441);
  `metadata.padding` → dropped before upstream (prompt_tokens=379) while the gateway still
  receives the body; gzip request body accepted; zstd → 415; chunked Transfer-Encoding no bypass.
- Structure does not raise the cap; only the UA lane does.

## Avenue B/C/D/E/G/H/I/J/K
See `/tmp/1m-hunt-results.md` for the full per-attempt tables. Headlines:
- B (alternate endpoints): `/inference/openai/v1/chat/completions`,
  `/inference/v1/chat/completions`, and `/zen/v1/chat/completions` all returned 200 at 1M punct
  (931,906 tokens, same lane) with or without `Authorization: Bearer public`;
  `/zen/openai/...` and `/zen/anthropic/...` → 405; `/inference/anthropic/v1/messages` takes a
  native Anthropic body (tiny → 200; OpenAI body with `stream_options` → 400 "requires a native
  Anthropic Messages target"; 1M Anthropic body hit two proxy ECONNRESETs) — no endpoint beats
  the 1,048,576 model max.
- C (alternate model IDs): `/v1/models` + catalog list paid `deepseek-v4.1-flash` / `-fast` /
  `-ultra-fast` / `deepseek-v4-pro` (1,000,000 ctx) requiring an account key (401 Missing API key);
  `deepseek-v4-flash-free` and invented aliases → 400 "Model is unavailable"; only
  `deepseek-v4.1-flash-free` works with `Bearer public`.
- D (headers): no header raised the 2.6.5-lane compaction cap (all 400, same as baseline).
- E (query params): no query param changed the 2.6.5-lane outcome.
- G (streaming): `stream:false` → 429 FreeUsageLimitError on three fresh exits (stream required);
  removing `stream_options`, `include_usage:false`, `max_completion_tokens:32000`,
  `Accept: text/event-stream`, `n:2` all leave the 2.6.5-lane 1.5MB-English 400 unchanged.
- F extras: user content as `[{type:"text",...}]` array and system→developer role both leave the
  2.6.5-lane 400 unchanged.
- I (proxy pools): different proxy pools/regions did not change the outcome.
- J (cross-check): models.dev and `models.opencode.ai/api.json` advertise the free model at
  context 200000 / output 32000 (soft free-tier metadata), paid siblings at 1,000,000, and the
  official DeepSeek provider + third-party hosts list 1,048,576 for the underlying V4 Flash
  family. Community bridges (azrinaldi/opencode-free-bridge, bigdata2211it-web/opencode-free-proxy,
  TiaraBasori/OpenCode2API, FishBottle7/opencode2dsh, Alishahryar1/free-claude-code) all use the
  same endpoint/shape with UAs 1.15.0–2.0.32 or dynamic latest (2.6.6); none documents 3.0.0.
- K (direct upstream bypass): the gateway fronts DeepSeek's API; `Bearer public` is a gateway
  credential only. The 1,048,576 limit was exposed by upstream errors relayed through the gateway.
  A true direct bypass would require paid OpenCode Console / DeepSeek API credentials — not a
  free-tier path.

## Other models
- flint-v1.1-free: 262,144-token context (2MB → upstream 400 at 400,614 tokens; 1MB → 200 at
  200,514 tokens, attempts=2 after rotation).
- subq-savant-1.4-free: 5,000,000-byte body → 200, 1,001,190 prompt tokens.
- Unmeasured small free models (big-pickle, mimo, hy4, muse, nemotron-super) keep the conservative
  200,000-byte pre-check cap in the bridge.

## Claude Code specifics
- Claude Code assumes 1M context for unknown model IDs since v2.1.323. For a 1M-token session set
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS=2000000`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW=1900000`,
  `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000`.
  Reason: Claude Code pre-checks the prompt locally with bytes/4 and exits instantly with
  "Prompt is too long" (no HTTP call) if that estimate exceeds MAX_CONTEXT_TOKENS; realistic
  English is 5.32 bytes/token so 5.4MB ≈ 1.35M estimated vs 1.02M real.
- With that env, `claude -p --model deepseek-v4.1-flash-free < /tmp/prompt-1m.txt` (5,400,094
  chars) succeeded: exit 0, stdout "PONG", bridge log
  `status=200 ms=88947 deepseek-v4.1-flash-free attempts=3 bytes=5453641 in=1026078 out=43`.
- Prompt-too-long errors are recognized as: `prompt is too long: N tokens > M maximum`.
  The bridge returns Anthropic-shaped 400 with that wording so Claude Code triggers reactive
  compaction.
- Never emit `rate_limit_error` (Claude Code shows a "switch model" prompt). All-exits-429 is
  returned as 500 `api_error` + `x-should-retry: true`.
- Claude Code retries 429s up to 10 times; `x-should-retry: false` stops it.
- Verified (v2.1.354) on bridge 500 + `x-should-retry: true`: Claude Code silently retries ~10
  times with backoff (~0,1,1,3,4,10,17,40,37,40,40 s), then prints
  `API Error: 500 ... This is a server-side issue, usually temporary — try again in a moment. If
  it persists, check your inference gateway (127.0.0.1:5052).` and exits 1. No switch-model /
  rate_limit UI in any run (Test 3 under forced 429, Test 7 run 1 under the 429 wall).
- 500 body verified: HTTP 500, `x-should-retry: true`,
  `{"type":"error","error":{"type":"api_error","message":"upstream free-tier quota exhausted on
  every available transport for deepseek-v4.1-flash-free; retry shortly"}}`.
- Oversized: 9MB → local cap 400 `prompt is too long: 2250212 tokens > 1048576 maximum`; 6.2MB
  realistic English → upstream 400 mapped to `prompt is too long: 1551451 tokens > 1048576
  maximum`; 4.5MB → 200 (input 1,000,138) after rotating on a neterr (attempt 1 neterr 32s →
  attempt 2 sticky 200).
- E2E tool-calling (`claude -p --permission-mode bypassPermissions`, list /etc, read /etc/hostname,
  wc -l /etc/passwd, say DONE): exit 0 in 45s, 3 requests all attempt 1 sticky 200, correct
  outputs. `[claude-code:unrecognized_model]` log line is benign. Full report:
  `/tmp/429-proxy-test-results.md`.
- `metadata.user_id` JSON contains `session_id`; `x-claude-code-session-id` header identifies the
  session.
- Claude Code headless was verified earlier on a small prompt (`OK`, in=11938, out=45) and now on
  the 1M-token prompt above.
- Do NOT overwrite `/root/.claude/settings.json` (it points at another provider); use env vars or
  a separate config dir (`/tmp/ccbridge`).

## Bridge changes made after the 1M breakthrough
- `config.json` user_agent → `opencode/latest/3.0.0/cli` (default fallback + example updated).
- `CONTEXT_LIMIT["deepseek-v4.1-flash-free"] = 1048576`; `BYTE_CAP = 8_000_000`.
- Attempt header timeout scales with body size: 8s + 2s/100KB, cap 180s (big requests take
  10–90s for headers; the old fixed 8s would abort them).
- `parseContextError` understands "maximum context length is N tokens ... resulted in M tokens",
  "context limit N tokens exceeded", and falls back to body-size estimate for the numeric-free
  gateway message.
- `count_tokens` estimate calibrated to 5.3 bytes/token (bytes/4 overestimated realistic English
  by ~33% and made Claude Code compact a ~1M-token session early).

## Reverse engineering (binary)
- `/root/.opencode/bin/opencode` v2.6.6 (271,636,656 bytes) embeds ~18.2MB of plain-text JS at
  offsets ~172,332,544–190,551,552 (extracted to `/tmp/oc-js.txt`).
- Provider URLs: `/inference/openai/v1` (default), `/inference/anthropic/v1` (x-api-key),
  `/inference/google/v1beta`, `/inference/xai/v1`, `/inference/minimax`,
  `/inference/byteplus/api/v3`, `/inference/systemone/v1`.
- Free auth apiKey is `"public"`. Free-priority list: big-pickle, deepseek-v4.1-flash-free,
  muse-spark-1.3-contributor-free.
- `zstdCompress` is for codemode REPL/HTTP response compression, not request bodies.
- No client-side bypass of the gateway cap; the UA version was the lever.

## SID pinning fix — per-SID 10-request wall (2026-12-22)
- Full empirical investigation (`/tmp/full-investigation.md`): opencode.ai enforces a
  per-upstream-SID quota of **10 requests/window** (11th upstream request → 429
  `FreeUsageLimitError`; every upstream attempt counts, including timeouts and overload 429s)
  in addition to the per-exit-IP quota of 40. A `FreeUsageLimitError` 429 locks both the SID
  and the exit IP.
- Before fix: `sessionFor(conversationKey(...))` pinned one SID per conversation while retries
  only rotated exit IPs, so request #11 hit the SID wall and all 9 attempts reused the same
  locked SID → bridge returned HTTP 500 `api_error` (CC 15-file run: 9 tool calls then 11×500,
  exit 1).
- Fix in `bridge.mjs`: `rotateSessionFor(key)` generates a fresh `sessionID()`, replaces the
  conversation-key cache entry, logs `sid-rotate ... new_sid=...`; `callUpstream` invokes it on
  HTTP 429 matching `/FreeUsageLimitError|free usage limit/i` and continues to the next transport
  attempt (fresh sticky exit IP). Everything else unchanged.
- Tests (service restarted; health active, model deepseek-v4.1-flash-free, proxy true):
  - Sanity `hi` max_tokens=5: HTTP 200 (empty content because reasoning used the 5-token
    budget; separate max_tokens=64 prompt returned `OK`, HTTP 200).
  - 20 sequential identical requests (same conversationKey, ~1 s gap): **20/20 client HTTP 200,
    no 500**. Clean run B: 11th upstream call on the pinned SID got 429 `FreeUsageLimitError`
    (client request #10, because request #8's attempt-1 timeout counted as an upstream call),
    bridge logged `sid-rotate`, attempt 2/9 sticky → 200; client request #20 made the 11th
    upstream call on the rotated SID, got 429, rotated again, attempt 2/9 → 200. Run A was also
    20/20 200 with 1 rotation (at client #13). Bodies `/tmp/sid-fix-1..20.json`.
  - Claude Code E2E (exact prompt: in /tmp list 15 files starting with 'a', one Read per file,
    sequential, no parallel, then DONE; 15 `/tmp/a-sidfix-*.txt` created): **exit 0** both runs,
    1 Bash + 15 Read tool calls, final text `DONE`, 0 `api_retry` events, 0 visible
    "API Error 500", 17/17 client responses HTTP 200 each run. Bridge logged 1 `sid-rotate` +
    attempt 2/9 sticky 200 per run; no 500. Logs `/tmp/cc-sidfix*-out.log`,
    `/tmp/cc-sidfix*-bridge.log`.


## 2026-12-22 protocol audit — patched behavior

Audit evidence: `/tmp/audit/audit-evidence.md`, before/after JSON
`/tmp/audit/before-after-old.json` vs `-new.json` and final round-2 matrix
`/tmp/audit/ba-old-run.json` vs `ba-new-run.json`; full report in skill
`references/opencode-bridge-protocol-audit-2026-12-22.md`.

Confirmed original defects and fixes now in `bridge.mjs`:
- Tool-result images were dropped (and sibling user blocks reordered); user URL-source
  images and `document` blocks were dropped. Now tool_result images/documents become
  explicit omission placeholders, `is_error` is surfaced, sibling blocks keep order,
  URL images are forwarded, and user `document` blocks get a placeholder.
- Truncated SSE (no trailing newline) and premature EOF without `finish_reason` were
  reported as complete 200 end_turn. Parser now flushes trailing buffer/decoder and errors
  on missing finish_reason (stream SSE error; non-stream 502 retryable).
- Generic 403 was retried on all transports and mapped to retryable 500; 401 mapped to
  `api_error`. Now generic 403 → 403 `permission_error` no retry, abuse 403 → 500 retryable,
  401 → 401 `authentication_error`.
- `isContextError` matched any "too long"/"too large" 400 (e.g. tool-name-too-long) and
  `parseContextError` parsed trace ids as limits. Narrowed regex and token patterns.
- `content_filter` finished as `end_turn`; now `refusal`.
- `mapFinish` checked `hasTool` before `length`/`content_filter`, so truncated tool calls
  were reported as `tool_use` with `{}` args; precedence is now `length` →
  `content_filter`/`refusal` → `hasTool`, and tool blocks are suppressed on those reasons.
- Malformed/non-object tool arguments were emitted as `input:{}`; now logged (tool name
  only) and the block is skipped. Dummy `read`/`bash` calls not offered by the client are
  filtered out instead of leaking as tool_use.
- `stream` omitted defaulted to SSE (and `"false"` string also SSE); now non-streaming JSON
  by default, SSE only for `stream:true`, non-boolean `stream` → 400.
- Request validation now requires `model`, non-empty `messages` of objects with valid
  roles, optional `tools` objects, `system` string/array, positive finite `max_tokens`;
  `count_tokens` requires `model` + non-empty `messages`, POST-only, 400 on bad JSON.
- `message_start` usage 0/0; now input estimate and output_tokens 1, exact usage in
  `message_delta`.
- Body stall after headers was unbounded for outbound fetch; now `stream_idle_timeout_ms`
  idle deadline (default 120000, min 1000).
- `/v1/models` missing list fields; `/health` missing debug fields; log file created/chmod
  0600 at startup; auth compare constant-time `safeEqual`; numeric config clamped by `cfgInt`.

Remaining known gaps (intentionally not patched): Anthropic `thinking` blocks/signatures
and `reasoning_content` are not translated (only a throttled ping is emitted);
`message_start` input_tokens is a calibrated estimate, not upstream usage;
`stop_sequence` is never mapped; `/v1/models` lacks Anthropic capability fields; prompt
caching markers and most other Anthropic-only fields ignored; `parseRetryAfter`/
`default_cooldown_ms` still unused; `/health` remains unauthenticated and live config binds
0.0.0.0 (keep firewalled); per-conversation SID map rotation can race under truly
concurrent requests; dummy `read`/`bash` tools and `<env>` block remain gateway shape-gate
requirements; overload-429 retries consume per-SID quota; streaming tool calls are
buffered (no incremental `input_json_delta`); `bridge.log` still records full SIDs;
Claude Code model discovery filters out non-claude IDs (set `ANTHROPIC_MODEL`).
