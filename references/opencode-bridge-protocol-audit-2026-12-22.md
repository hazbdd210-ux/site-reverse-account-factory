# opencode-bridge protocol audit — 2026-12-22

Target: `/opt/opencode-bridge/bridge.mjs` (original 1,048 lines, 40,977 bytes,
sha256 `767f9e91…`; patched candidate 1,287 lines, 52,568 bytes, sha256
`d28091d2…` — copied to live + skill bundle after all probes passed).
Reference client: Claude Code **v2.1.354** (`/root/.local/bin/claude`, headless
and isolated `CLAUDE_CONFIG_DIR`, local bridge copies only).
Upstream contract audited: Anthropic Messages API as used by Claude Code
v2.1.354 and as documented by Anthropic SDK semantics.

**Secret handling:** all tests used mock upstream + local bridge copies with a
test auth token (`audit-token`) and a test proxy. No value from live
`config.json` (auth token, proxy credentials, project id) is reproduced in this
report or in the refreshed bundles/zips.

Evidence artifacts:
- `/tmp/phase0-verified.md` — Phase 0 install/verify (A–D PASS)
- `/tmp/audit/audit-evidence.md` — raw probe notes + corrections
- `/tmp/audit/before-after-old.json` / `before-after-new.json` — initial
  before/after matrix; `/tmp/audit/ba-old-run.json` / `ba-new-run.json` —
  final round-2 full matrix re-run (old 5053 vs patched 5057)
- `/tmp/audit/mock_server.py`, `proxy_server.py`, `probe_lib.py`,
  `probe_patched.py`, `before_after.py`, `cc_case.sh`, `cc_case2.sh`
- Mock upstream `127.0.0.1:9099`, proxy `127.0.0.1:9098`;
  copies: 5053 (old), 5055 (old proxy), 5056 (old usage), 5057 (patched),
  5058 (patched proxy), 5059 (instrumented patched discovery). Live 5052 was
  never used for destructive tests; no live config was modified.

---

## 1. Executive summary

Confirmed and fixed by the patch (before → after measured):

| ID | Severity | Defect in original | Status |
|---|---|---|---|
| D1 | High | `tool_result` images dropped silently; sibling user blocks reordered before tool messages; `is_error` ignored; URL-source images dropped; assistant history tool args not renamed | Fixed |
| D2 | High | Truncated SSE / EOF without `finish_reason` returned HTTP 200 complete `end_turn`; final buffer without newline lost | Fixed |
| D3 | High | Generic 403 (auth) retried on every transport → retryable 500; 401 → `api_error`; 400 → `api_error` | Fixed |
| D4 | Medium | `parseContextError` parsed `trace_id` as context limit; broad `too long|too large` misclassified tool-name errors as prompt-too-long | Fixed |
| D5 | Medium | `tool_choice:none` omitted; `stop_sequences:[]` sent; thinking/reasoning not mapped | Partly fixed (none/empty stop; reasoning ping; thinking remains intentionally unexposed) |
| D6 | Medium | >64-char MCP tool names sent (102 chars); schema rename collision lost `file_path`; nested schema renamed without nested unrename; history args raw; dummy `read`/`bash` tool calls leaked to clients that offered no tools | Fixed (round-2 dummy filter) |
| D7 | Low-Med | `message_start` usage `0/0`; no body idle timeout after headers; JSON `null` body → Bun HTML 500; `count_tokens` GET/bad JSON → 200; `/v1/models` missing Anthropic fields; `/health` sparse; log mode 0644; numeric config NaN/0 risk; unset `stream` defaulted to SSE; missing/invalid `model`/`messages`/`max_tokens`/roles accepted; malformed or truncated tool args emitted as `{}` `tool_use`; `document` blocks silently dropped | Fixed (except health auth/bind and `/v1/models` capability fields documented) |
| D8 | Medium | Documentation drift vs real bridge + invalid SKILL.md YAML | Fixed (docs reconciled, SKILL.md validated, bundles refreshed) |

Refuted suspicions: alias body-cap bypass, "Claude Code calls /health",
"stop_reason dishonest on length", `max_tokens` clamp fatal-but-silent
(stop_reason itself is honest; v2.1.354 handles empty `max_tokens` turn as
fatal client error, which is expected Anthropic behavior).

Remaining gaps (intentional or not fixed): Anthropic `thinking` output blocks /
request thinking params, real tokenizer for `count_tokens`, model discovery
filter hiding non-claude IDs (workaround `ANTHROPIC_MODEL`), `/health`
unauthenticated + live bind `0.0.0.0`, tool_result images replaced by explicit
placeholder rather than vision passthrough, overload-429 retry consumes
per-SID quota, streaming tool calls buffered, `stop_sequence` mapping, model
capability fields in `/v1/models`. See §6.

---

## 2. Method

1. Read original bridge line-by-line; mapped every request/response code path.
2. Ran an isolated copy on 5053 with mock upstream on 9099 that emits the two
   real gateway 429 bodies, representative 400/401/403/500 errors, truncated
   SSE, EOF-without-finish, reasoning-only, tool calls, images, hooks.
3. Ran isolated Claude Code v2.1.354 against copies (`cc_case.sh`/`cc_case2.sh`)
   with a temporary config dir; captured exact headers/body, exit codes, result
   JSON. Never touched `/root/.claude/settings.json`.
4. Built `/tmp/audit/bridge.patched.mjs`; ran copies 5057/5058; produced
   before/after JSON sequentially (shared mock cannot run concurrently).
5. Three fresh-context read-only subagent reviewers (Agent tool, Explore type;
   separate from the Phase 0 EGM Goldfish pilot) reviewed with different
   focuses; findings reconciled against measurements (see §7).
6. Docs reconciled against real code; skill copies/bundles refreshed; live bridge
   backed up and swapped only after all local probes passed.

Reproduce matrix:

```sh
python3 -I /tmp/audit/before_after.py http://127.0.0.1:5053 --hang  # old
python3 -I /tmp/audit/before_after.py http://127.0.0.1:5057 --hang  # patched
```

---

## 3. Confirmed defects and fixes

### D1 — Tool-result images / order / `is_error` / URL images / history args (High)

Original code: `textOfContent` (284–292) only concatenated `type:"text"`;
`toOpenAI` (456–465) flattened `tool_result` then `continue` skipped sibling
blocks; user images required `source.data` (480–492); assistant history
`tool_use` args serialized raw (473).

Measured before (`before-after-old.json`):
- tool_result `[text "caption: a red square", image/png]` → upstream tool
  message content `"caption: a red square"` (image gone, no indication).
- Image-only `tool_result` → content `""` (empty tool output).
- Mixed user `[tool_result, image, text]` → upstream order
  `["system","user","assistant","user","tool"]`; image dropped.
- URL-source user image dropped (`upstream_has_image:false`).
- Assistant history args `{"file_path":"/tmp/x","old_string":"a","new_string":"b"}`
  while schema advertised `path`, `oldString`, `newString`.

Fixed (`bridge.patched.mjs` `imageUrlFor` 309–319, `blocksToOpenAIContent`
320–343, `toolResultText` 344–368, `toOpenAI` 528–630):
- tool_result images become explicit placeholder
  `[image omitted: tool returned <media_type> content; image input is not supported upstream]`;
  documents get `[document omitted: ...]`; empty/error results get `[tool error]`.
- tool messages are emitted first, sibling non-tool blocks after them
  (`["system","user","assistant","tool","user"]`), sibling image preserved as
  `image_url`.
- URL-source images become `image_url.url`; base64 unchanged.
- Assistant history tool names and top-level args are forward-renamed.
- After: tool message `"caption: a red square\n[image omitted: ...]"`,
  order above, sibling image true, history args `{"path":...,"oldString":...}`;
  image-only error tool content `"[tool error]\n[image omitted: ...]"`.

### D2 — Truncated SSE / EOF reported as success (High)

Original non-stream 861–888 and stream 944–994 processed only `\n` lines;
no decoder flush, no trailing buffer; `mapFinish` 697–701 defaulted `end_turn`.

Measured before:
- `MOCK_TRUNCATED_SSE` (final no-newline delta containing `"after"` + finish):
  non-stream body only `"before"`; stream one delta `"before"`, `stop_reason`
  `end_turn`, usage 0/0, `message_stop`.
- `MOCK_EOF_NO_FINISH`: HTTP 200 with partial text `"partial-"`, `end_turn`,
  complete SSE sequence ending `message_stop`; Claude Code accepted exit 0.

Fixed (`readChunk` 800–816, flush/trailing-buffer in both branches, EOF check):
- non-stream flushes decoder + trailing buffer; returns 502 `api_error`
  `"upstream stream ended before finish_reason"` + `x-should-retry:true` when
  no finish_reason.
- stream flushes; on premature EOF sends SSE `event: error` (`api_error`) and
  closes without `message_stop`; truncated-with-stop now includes `"after"`.
- Claude Code E2E against EOF no-finish: retries then timeout/exit 124 (6 POSTs)
  rather than silent partial success.

### D3 — 403/401/400 error classification and retry (High)

Original `isRetryable` 547–549 included 403 unconditionally; `callUpstream`
670–690 retried; `upstreamErrorResponse` 725–749 mapped 403→500 retryable,
401/400→`api_error`.

Measured before (old 5055, 4 transports):
- `MOCK_403_AUTH` (`authentication_error`): 4 attempts / 3 proxy hits / same
  SID → HTTP 500 `api_error` retryable.
- `MOCK_403_ABUSE`: 4 attempts → 500 retryable.
- `MOCK_401`: 1 attempt → HTTP 401 `api_error`.
- `MOCK_400_OTHER`: 400 `api_error`; `MOCK_400_CONTEXT2` limit 123456 from
  trace id; `MOCK_400_TOOLNAME` context misclassification (see D4).

Fixed (`isRetryable` 648–650, `callUpstream` 717–799, `upstreamErrorResponse`
851–889):
- 403 excluded from generic retry; abuse/free-tier 403 still rotates/retries
  (fresh IP makes sense) and ends 500 retryable if exhausted; generic 403
  returns 403 `permission_error` immediately.
- 401 → 401 `authentication_error`; 400 non-context → 400
  `invalid_request_error`; 5xx/network retryable with status preserved.
- Proxy matrix patched 5058: 403 auth 1 attempt/1 proxy; abuse 4/3/1 SID;
  429 quota 4/3/**4 SIDs**; 429 overload 4/3/1 SID; 401 1; 500 4/3; 400 1.
- Claude Code E2E MOCK_403_AUTH: exit 1, `permission_error`, `num_turns:1`, no
  retry (old hung/retried until timeout).

### D4 — Context error parsing / narrow classification (Medium)

Original `parseContextError` 579–580 `/context length[^\d]*(\d+)/i` took
`123456` from `trace_id`; `isContextError` matched `too long|too large`.

Before: `MOCK_400_CONTEXT2` → `prompt is too long: 215 tokens > 123456 maximum`
(trace id as limit). `MOCK_400_TOOLNAME` ("tool name too long: maximum is 64
characters") → `prompt is too long: 215 tokens > 1048576 maximum`.

Fixed (`parseContextError` 662–684, `isContextError` 685–693): token-bound
regex `context length[^\d]{0,80}?(\d+)\s*tokens?`;
`isContextError` narrowed to context-specific phrases. After:
`MOCK_400_CONTEXT2` → `prompt is too long: 1048577 tokens > 1048576 maximum`;
`MOCK_400_TOOLNAME` → 400 `invalid_request_error` with upstream text (no
compaction trigger).

### D5 — Request parameter translation (Medium; partly fixed)

Before measured: `tool_choice:{"type":"none"}` omitted; `stop_sequences:[]` sent
as `"stop":[]`; `max_tokens:100000` clamped to `max_completion_tokens:32000`
(intended per-model cap); `thinking`, `output_config`, `context_management`
dropped; upstream `reasoning_content`/`reasoning_details` ignored; reasoning-only
finish `length` produced empty content with `max_tokens` (Claude Code retries 4×
then fatal error, measured `cc-out*.json`).

After: `tool_choice` handles all Anthropic forms (`none`, `auto`, `any`,
`tool` → OpenAI equivalents); empty stop omitted; reasoning deltas emit
throttled `event: ping` (≤1/10 s before text) with final usage/stop intact;
`content_filter`/`refusal` map to stop_reason `refusal` (v2.1.354
content-filter fix). Still intentionally dropped: `thinking` blocks/signatures,
`output_config`, `context_management`; reasoning text not surfaced as thinking.
Round-2: `mapFinish` precedence is `length` → `content_filter`/`refusal` →
`hasTool` (so truncated or filtered tool calls are not reported as `tool_use`);
tool_use blocks are suppressed on those finish reasons; malformed/non-object
tool arguments are logged (tool name only) and the block skipped instead of
emitting `input:{}`; `stop_sequence` still not mapped (`null`).

### D6 — Tool schema/name translation (Medium)

Before: long MCP name → `t_<178 hex>` = 102 chars (OpenAI limit 64); schema with
both `file_path` and `path` lost `file_path` and produced
`required:["path","path"]`; nested `file_path` renamed though response unrename
was top-level; history args raw.

After: top-level-only collision-safe rename (`file_path`+`path` preserved,
required intact, nested schema untouched); >64-char names deterministic
`t_<32 hex>` (34 chars, verified `t_76d95a119f1f70da1bb32c1a15380b7b`) and
reversed on response; history args renamed. Dummy `read`/`bash` tools remain in
the upstream tool list (required by gateway shape gate), but round-2 filters
them out of responses: any tool call whose upstream name maps to `null` in
`state.upToOrig` (not offered by the client) is skipped in both non-stream
(1099–1114) and stream (1238–1255) paths; `mapFinish` receives the count of
actually emitted tools. Measured `MOCK_TOOL` with `tools:[]`: old 200 `tool_use`
name `read`; new 200 `content:[], stop_reason:end_turn` (stream: `message_start`,
`message_delta`, `message_stop`, zero `content_block_start`).

### D7 — Protocol/ops hardening (Low–Medium)

- `message_start` usage was `{0,0}`; now
  `{input_tokens: max(1, floor(bodyBytes/5.3)), output_tokens: 1}` (estimate;
  final exact usage in `message_delta`). Anthropic spec wants nonzero
  output_tokens in message_start. Note: this is an estimator, not upstream
  usage (mock test showed 160 vs upstream 77); it is calibrated to the real
  lane's bytes/token ratio (5.3 measured for English prose), but clients that
  track context purely from `message_start` can still drift on dense content.
- Body read after headers had no timeout (original relied on Bun idleTimeout,
  which does not bound outbound fetch body). Added `stream_idle_timeout_ms`
  (default 120000, clamped 1000–600000) via `readChunk` 800–816 Promise.race
  rejecting before cancel. Measured `MOCK_HANG_BODY`: old 10.0 s HTTP 200
  partial `"start"` `end_turn`; new 1.5 s (test config) HTTP 502
  `stream broke: upstream body idle timeout after 1500ms`, retryable; stream
  path emits SSE `error`.
- `cfgInt` (79–86) clamps numeric config (`retries`, `proxy_attempts`,
  `attempt_timeout_ms`, `network_fail_limit`, `stream_idle_timeout_ms`) so
  `"abc"`/0/negative cannot produce NaN/zero tries; `attemptTimeoutFor`
  (694–699) uses `Buffer.byteLength` not UTF-16 `.length`.
- Request validation (967–1009): invalid JSON / `null` / array / missing or
  non-string `model` / missing/empty/non-object `messages` / role outside
  `user|assistant|system` / non-array or non-object `tools` / non-string or
  non-array `system` / non-boolean `stream` / missing or non-positive or
  non-finite `max_tokens` → 400 JSON `invalid_request_error` (old JSON `null`
  produced Bun HTML 500; old bridge accepted all of these and called upstream).
  `count_tokens` (925–948) POST-only, validates JSON object, requires non-empty
  string `model` and non-empty `messages` array; GET → 404; bad JSON → 400.
- `stream` default corrected (1012): `wantStream = body.stream === true`
  (Anthropic default is non-streaming; old `body.stream !== false` returned SSE
  when `stream` was omitted, and also for `"false"`). Measured: omitted stream
  old 200 `text/event-stream`, new 200 `application/json`; `stream:"false"` old
  200 SSE, new 400 `stream must be a boolean`.
- `document` blocks in user content now get explicit placeholder
  `[document omitted: document input is not supported upstream]` (old silently
  dropped, leaving e.g. `"see"`); tool_result documents likewise. Measured
  `[text "see", document pdf]`: old upstream `"see"`, new
  `"see[document omitted: ...]"`.
- `/v1/models` (950–963) adds `type`, `created_at`, `has_more`, `first_id`,
  `last_id` while keeping `object:"model"` entries (old clients tolerated old
  shape; new fields improve Anthropic SDK compatibility). Capability fields
  (`max_input_tokens`, `max_tokens`, `capabilities`) deliberately not added
  (schema not confirmed).
- `/health` (898) now includes `user_agent`, `stream_idle_timeout_ms`, `retries`,
  `network_fail_limit`, `sessions_cached`, byte caps, effective token limits.
  It remains unauthenticated; live config binds `0.0.0.0` (not changed —
  operational decision, firewall/reverse-proxy recommended).
- `bridge.log` created/chmod 0600 at startup (line 89; fresh-file test showed
  mode 600); auth comparison uses constant-time `safeEqual` (273–282, called
  920) with length guard; malformed tool args logged with tool name only and
  the tool block skipped (824–834).

### D8 — Documentation drift / skill packaging (Medium)

- SKILL.md front matter unquoted `description:` broke YAML (mapping value at
  line 2 col 557); fixed with double quotes, validated by Python yaml on both
  installed skill and repo clone.
- Skill manual had stale line anchors throughout; sections 4–18 reconciled to
  real code (original and patched line numbers), errors/streaming/limits
  corrected, patched behavior and discovery caveat documented.
- README/FINDINGS/PROVENANCE updated; `/opt/opencode-bridge` docs synced;
  `config.example.json` includes `stream_idle_timeout_ms`; `bridge-complete.zip`
  and `bridge-files.zip` refreshed and re-sanitized (no config.json, auth token,
  or proxy password; verified by listing + content scan).

---

## 4. Suspicions explicitly confirmed or refuted

| Suspicion | Verdict | Evidence |
|---|---|---|
| tool_result images reduced to text-only before upstream (deepseek no vision) | **Confirmed, worse than suspected** — images were silently dropped; empty output for image-only results; sibling order changed | D1 code + `before-after-old.json`; patched replaces with explicit placeholder |
| Output truncation at `max_completion_tokens`; is stop_reason honest? | **Honest mapping**: `length → max_tokens` (`mapFinish`). Clamp to OUTPUT_CAP confirmed (100000→32000). Reasoning-only `length` yields empty content and CC treats `max_tokens` as fatal (4 retries, exit 1) — expected client behavior, not misreported. Round-2 bug found by reviewer: `hasTool` was checked before `length`/`content_filter`, so a *truncated* tool call reported `tool_use` with partial JSON args as `{}`; fixed precedence `length → content_filter/refusal → hasTool` and tool blocks suppressed. | `MOCK_REASONING_ONLY`, `MOCK_TOOL_LENGTH` (old `tool_use`/`{}` → new `max_tokens`/`[]`), `MOCK_TOOL_BAD_ARGS` (old `tool_use`/`{}` → new `end_turn`/`[]`), `MOCK_TOOL_FILTER` (old `tool_use`/`{}` → new `refusal`/`[]`); `cc-out*.json` |
| 403 retry classification may over-retry | **Confirmed**: generic 403 retried on every transport, mapped 500 retryable; now auth 403 fails fast with 403 `permission_error`, abuse 403 retries | D3 proxy matrix old 5055 vs new 5058 |
| `/health` omits debugging fields; does Claude Code read `/health`? | Omission confirmed (now adds fields); CC v2.1.354 **does not call `/health`** (measured first calls: `GET /v1/models?limit=1000`, `POST /v1/messages?beta=true`) | instrumented 5059 `inbound.log` |
| `message_start` usage (0,0); some clients track context from it | **Confirmed**; CC final usage still correct via `message_delta`, but standard SDK clients see 0 input. Patched sends estimate + `output_tokens:1`. | old 5056 test vs patched 5057 stream events |
| thinking/reasoning params + reasoning_content not mapped | **Confirmed**: request thinking/output_config/context_management dropped, response reasoning_content ignored. Patch adds ping + honest refusal handling; full thinking block synthesis remains unsupported. | inbound request capture; `MOCK_REASONING` events |
| `/v1/models` discovery keeps only claude/anthropic IDs — interaction with deepseek-only `/v1/models`? | **Confirmed filter, refined behavior**: with `models=["deepseek-v4.1-flash-free","claude-sonnet-4-5"]`, CC cached only claude-sonnet-4-5; deepseek filtered. In isolated headless config, despite cache, it still POSTed `claude-opus-5-6` (v2.1.354's new default Opus 5.6); deepseek-only list also POSTed claude-opus-5-6, no cache file, exit 0. Bridge `pickModel` silently routed/echoed claude-opus-5-6. `/v1/models` items remain minimal (no capability fields). | `gateway-models.json`, `inbound.log`, `disc-deepseek-run.txt` |

Additional refuted items:
- **Alias bypasses byte cap** — refuted. `deepseek-v4.1-flash-free`,
  `deepseek-v4.1-flash:free`, `opencode/deepseek-v4.1-flash-free` all routed to
  deepseek and passed 210 KB; `big-pickle` 210 KB → 400 prompt-too-long, 0
  upstream calls.
- **`max_tokens` clamp misreported as success** — refuted; `max_tokens` is
  honest; empty turn is a reasoning-budget artifact.
- **`/health` read by Claude Code** — refuted.
- **Post-header body stall bounded by Bun `idleTimeout:255`** — refuted by
  measurement (10 s hang at idling config), fixed with idle body timeout.

---

## 5. Claude Code v2.1.354 compatibility

Release notes (`https://github.com/anthropics/claude-code/releases/tag/v2.1.354`)
relevant items and audit outcome:

- **New defaults `claude-opus-5-6` (Opus 5.6, 1M) / `claude-sonnet-5-6`,
  effort starts at medium**: CC v2.1.354 sends `model:"claude-opus-5-6"` when
  no `ANTHROPIC_MODEL` is configured; request body measured
  `thinking:{"type":"adaptive","display":"omitted"}`,
  `output_config:{"effort":"medium"}`,
  `context_management:{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]}`,
  `max_tokens:32000`. Bridge drops thinking/output_config/context_management,
  routes unknown model to default deepseek and echoes `claude-opus-5-6`.
  Keep `ANTHROPIC_MODEL`/`ANTHROPIC_DEFAULT_*_MODEL` set in client env.
- **Model discovery / gateway fixes (provider-ID names, `enforceAvailableModels`,
  fallback models, hook fallback)**: bridge `/v1/models` returns plain model
  IDs including `deepseek-...`, which v2.1.354 filters to claude/anthropic
  shape; adding a claude-shaped alias entry is a possible feature, but
  `ANTHROPIC_MODEL` remains required in this environment.
- **Fixed `claude -p --json-schema` / workflow agents reporting success when
  content filter stopped the reply**: bridge previously returned `end_turn` on
  `content_filter`; now `mapFinish` returns Anthropic `refusal`. E2E
  MOCK_CONTENT_FILTER: exit 1, API error "safeguards flagged this message",
  `num_turns:2`. (Client now detects refusal instead of silent success.)
- **Text-only image handling ("does not support image input" after image
  reached text-only model; it now answers without images)**: bridge emits
  explicit image-omitted placeholder for `tool_result` images and forwards
  user `image_url`; upstream text-only model behavior for user images untested
  live (no quota); placeholder avoids empty/garbled tool results.
- **Streaming/retry: long replies/pings, `CLAUDE_STREAM_IDLE_TIMEOUT_MS`,
  retry watchdog**: bridge sends throttled `ping` during reasoning, flushes
  trailing bytes, ends premature EOF with SSE error (CC retries), and has
  configurable body idle timeout. Recommendation: keep `stream_idle_timeout_ms`
  (default 120 s) below CC's stream idle timeout or align to deployment
  `CLAUDE_STREAM_IDLE_TIMEOUT_MS` (v2.1.354 mentions 300000 ms).
- **Auto-mode fixed for gateways sending `END_TURN` in capitals**: bridge
  sends lowercase `end_turn`/`tool_use`/`max_tokens`/`refusal` as Anthropic
  expects.
- **NUL bytes from command output fixed client-side (e.g. `find -print0`)**:
  bridge forwards tool text as JSON strings; no bridge-side regression observed.
- **Opus/Sonnet 5.6 1M context / saved auto-compact windows**: with
  `ANTHROPIC_MODEL` set to deepseek (1,048,576 true context), docs' 2M/1.9M
  env workaround still applies so CC's local precheck does not reject valid
  ~1M-token prompts; bridge `effectiveTokenLimit` and byte cap enforce true
  limits.

Measured CC request/headers (isolated config):
`UA claude-cli/2.1.354 (external, sdk-cli)`; `anthropic-beta` list includes
`claude-code-20250219, interleaved-thinking-2025-05-14,
context-management-2025-06-27, per-turn-control-2026-07-01,
mid-conversation-tool-changes-2026-07-01, thinking-token-count-2026-05-13,
advanced-tool-use-2025-11-20, effort-2025-11-24`; `x-claude-code-session-id`,
`x-app: cli`, `x-stainless-package-version: 0.128.0`, timeout 600. Bridge
accepts both `x-api-key` and Bearer token. System prompt array/messages role
system handled by existing `textOfContent`; tools include `Read`, `Bash`,
`Edit`, `DeferredToolPlaceholder` etc.; bridge maps Read→read, Bash→bash,
others hex `t_*`; `DeferredToolPlaceholder` 48 chars legal.

---

## 6. Remaining gaps and feature ideas (beyond the known list)

Not fixed/deliberately limited:
1. **Anthropic thinking blocks** — request `thinking`, `output_config.effort`,
   `context_management` dropped; upstream `reasoning_content` not surfaced as
   `thinking` blocks (signatures/encrypted thinking absent). UI shows final
   answer only; ping keeps long reasoning streams alive.
2. **Vision / documents** — tool_result images replaced with placeholder;
   user `document` blocks now replaced with explicit placeholder (round-2);
   `image_url` forwarded to all models regardless of vision capability. A
   capability map per model (vision text-only) could either pass images or
   placeholder uniformly.
3. **Model discovery** — `/v1/models` returns real upstream IDs; CC filters to
   claude/anthropic shape and defaults to claude-opus-5-6 (v2.1.354). Possible
   feature: configurable advertised alias (e.g. claude-sonnet-4-5) + docs; not
   proven to change CC default in headless config. Keep `ANTHROPIC_MODEL`.
   `/v1/models` items still lack Anthropic capability fields
   (`max_input_tokens`, `max_tokens`, `capabilities`); not added because the
   exact schema CC/gateway expects was not confirmed.
4. **Overload 429 retry burns per-SID quota** — overload `server_error` 429
   does not lock SID/IP but counts toward the per-SID 10-request wall; each
   client request can spend up to 9 upstream attempts across transports.
   Consider honoring short Retry-After (7–11 s) / retry once for overload, or
   tracking per-SID request budget before fan-out.
5. **`count_tokens`** remains a `bytes/5.3` heuristic; no real tokenizer.
   Options: bundled tokenizer estimate or explicit conservative mode.
6. **Streaming tool calls** buffered until end (required for argument
   unrename); long MCP argument generation has no incremental
   `input_json_delta` progress. Could stream raw args when no rename is needed.
7. **`/health`** remains unauthenticated and live config binds `0.0.0.0`;
   optional auth/loopback-by-default or proxy notes. No request/in-flight/
   version/build counters; useful ops additions: version/git sha, uptime,
   upstream latency histogram, last upstream status (without secrets).
8. **Unused `parseRetryAfter` / `default_cooldown_ms`** — dead config; remove
   or implement intentionally (quota Retry-After ~3600–4500 is randomized/
   advisory; overload Retry-After ~7–11 s is meaningful).
9. **`stop_sequence`** — upstream `stop`/`stop_sequences` is not translated;
   responses always send `stop_sequence:null` (and request `stop_sequences` is
   dropped). Low impact for Claude Code (does not use stop sequences), relevant
   for generic SDK clients.
10. **`message_start` input_tokens is an estimate** — calibrated `bytes/5.3`
    rather than upstream usage (which arrives only at the end in
    `message_delta`); clients tracking context from `message_start` may drift
    on dense content. Upstream streaming chat/completions has no usage until
    the final chunk unless `stream_options.include_usage` is used and even then
    only at end.
11. **`tool_result` OpenAI shape** — OpenAI chat `tool` messages accept only
    string content here; images cannot be attached directly; if vision models
    are used later, append a follow-up user message with image parts after the
    tool messages instead of a placeholder.
12. **Request memory guard** — auth is checked before `req.json()`, but body
    size cap is enforced after full JSON parse; a Content-Length precheck
    could avoid parsing huge bodies (memory DoS on exposed port).
13. **Untranslated Anthropic fields** — `metadata` (used by bridge only for
    session key), `top_k`, `service_tier`, `disable_parallel_tool_use`,
    `mcp_servers`, `container` are ignored; unknown model IDs are routed to the
    default model and echoed back unchanged (by design for CC compatibility).
14. **`max_tokens` clamp is silent** — requests above the per-model
    `OUTPUT_CAP` are clamped without a warning field/header; stop_reason stays
    honest (`max_tokens`).

---

## 7. Independent reviewer reconciliation

Reviewers were fresh-context read-only subagents (Agent tool, Explore type;
EGM Goldfish review loop pilot also run in Phase 0 with structural and
design-critic reviewers on a target doc). Focuses:

1. **Security / limits / retries** (`af468ea09540b633b`): reported F1
   FINDINGS contradiction (superseded note added), F2 stale skill SID docs
   (manual updated), F3 body validation (fixed: JSON/shape validation,
   max_tokens/tools/system checks), F4 post-header body timeout (fixed
   `readChunk` idle deadline), F5 429 overload assumption (patched distinction
   + SID rotation only on quota; remaining quota-burn feature noted), F6
   concurrent SID map race (documented benign; map operations sync),
   F7 config NaN/0 (fixed `cfgInt`), F8 stale evidence artifacts (README/report
   paths fixed; corrected addendum), F9 direct-attempt rotation log (logs
   rotate even direct; accepted/informative), F10 UTF-16 timeout body length
   (fixed `Buffer.byteLength`), F11 retry header vs retryable (fixed header
   only when retryable), F12 malformed tool args `{}` (round-2: logged warning
   + tool block skipped), F13 log mode (chmod 0600 + fresh-file `appendFileSync`
   with mode 0600 verified), F14 stale line anchors (manual updated to final
   patched lines).
2. **Claude Code v2.1.354 compatibility** (`a3df00fffec00f751`): reported
   403/401 classification, truncated SSE, max_tokens clamp/CC fatal behavior,
   broad context regex/trace_id, tool rename collision/64-char, tool_result
   flatten, content_filter→end_turn, reasoning ignored/no ping, `/v1/models`
   minimal/echo, thinking/output_config ignored, body timeout, 429 overload,
   count_tokens, tool_choice none/stop, `/health` auth/bind/plain auth, docs
   drift. All fixed or documented as gaps above. Reviewer correction:
   `output_config.effort` is `medium` in the isolated v2.1.354 headless body
   (not `high`; `high` appeared in local session transcripts only); beta list
   and discovery cache behavior re-measured accordingly.
3. **Protocol / streaming** (`a6c0a3a019ac4006b`, retried after initial
   reviewer `a1e26f34934a6927d` failed with provider 429 before returning
   findings): completed; its findings were reconciled and the applicable ones
   fixed in round-2 — full table in the addendum below.

Reviewer verification notes:
- All reviewer claims were treated as hypotheses until reproduced; the
  `output_config` effort discrepancy was resolved by re-measuring raw inbound
  JSON on instrumented copy 5059 (`/tmp/audit/patchdisc/inbound.log`).
- A protocol/streaming reviewer was explicitly rebuilt after provider 429; no
  duplicate agents were spawned while it ran.

### Protocol/streaming reviewer addendum

Reviewer `a6c0a3a019ac4006b` (fresh-context read-only Explore agent, focused on
protocol/streaming) returned findings on the round-1 candidate. Each was
reconciled against code and measured before/after round-2:

| Finding | Severity | Verdict / action |
|---|---|---|
| `mapFinish` checked `hasTool`/`tool_calls` before `length`/`content_filter`; truncated tool call reported `tool_use` with `input:{}` | High | **Confirmed & fixed**: precedence `length → content_filter/refusal → hasTool`; tool blocks suppressed on those finish reasons (`MOCK_TOOL_LENGTH` old `tool_use`/`{}` → new `max_tokens`/`[]`; `MOCK_TOOL_FILTER` → `refusal`/`[]`) |
| Malformed/non-object tool arguments silently became `{}` | High | **Confirmed & fixed**: `parseAndUnrenameArgs` returns `null` on JSON error or non-object/array; logged (tool name only) and block skipped (`MOCK_TOOL_BAD_ARGS` old `tool_use`/`{}` → new `end_turn`/`[]`, CC E2E exit 0 empty result) |
| Unset `stream` defaulted to SSE (`body.stream !== false`); `"false"` string also SSE | High (protocol default) | **Confirmed & fixed**: `wantStream = body.stream === true`; non-boolean `stream` → 400 (measured omitted stream old SSE → new JSON; `"false"` old SSE → new 400) |
| Request validation incomplete (`messages:[]`, missing `max_tokens`/`model`, bogus roles, string `stream`) accepted; `count_tokens {}` → 200 | Medium | **Confirmed & fixed**: all return 400 `invalid_request_error`; `count_tokens` requires `model` + non-empty `messages` (valid `{model,messages}` still 200 `input_tokens:11`) |
| Dummy `read`/`bash` injected and leaked as tool_use when client offered no tools | Medium | **Confirmed & fixed**: skip calls whose upstream name maps to `null`; `mapFinish` uses emitted-tool count (`MOCK_TOOL` with `tools:[]`: old `tool_use` `read` → new `end_turn`, `[]`, stream emits no `content_block_start`) |
| User `document` blocks silently dropped (round-1 missed) | Medium | **Confirmed & fixed**: explicit `[document omitted: ...]` placeholder in user content and tool_result |
| Reasoning/thinking controls dropped; reasoning_content ignored | Medium-High (known gap) | **Confirmed, deferred/documented**: thinking/output_config/context_management dropped; ping keep-alive emitted; reasoning-only `max_tokens` remains fatal in CC (expected) |
| `message_start` usage is estimate (160 vs mock 77); if upstream omits usage `message_delta` can be 0/0 | Low-Med | **Confirmed nuance, deferred/documented**: mock fabricates usage; estimator calibrated 5.3 B/tok; final usage exact when upstream provides it |
| `/v1/models` lacks capability fields | Low | **Confirmed, deferred/documented** (pagination fields added in round-1; capability schema unconfirmed) |
| `stop_sequence` never mapped | Low | **Confirmed, deferred/documented** |
| Residual 403 abuse / 429 quota/overload → 500 `api_error` retryable | Low/policy | **Confirmed, intentional** to keep CC retrying rather than prompting model switch; overload retries burn per-SID quota (gap) |
| Tool_result images placeholder; no vision passthrough | Medium | **Confirmed, documented remaining gap** |
| Streaming tool calls buffered until end (no incremental `input_json_delta`) | Low | **Confirmed, documented gap** |

Reviewer claims it checked and **refuted** (not defects): long-name `null`
before/after was a probe criterion artifact (probe fixed; hash length 34);
`ping` ordering valid; CC accepts usage in both `message_start` and
`message_delta`; `max_tokens` reasoning-only mapping honest; mock tool args
passthrough; streaming tool event ordering (`content_block_start` → deltas →
`content_block_stop` → `message_delta`) valid; `/health` not called by CC;
alias byte cap; `content_filter` → CC error path valid; sibling image
forwarding improved.

Round-2 re-measurement after all fixes: full matrix `ba-old-run.json` /
`ba-new-run.json`, proxy matrix on 5058 unchanged except expected (403 auth
1/1/1; 403 abuse 4/3/1; 429 quota 4/3/4 SIDs; 429 overload 4/3/1; 401 1; 500
4/3; 400 1; OK 200 1/1/1), and CC v2.1.354 E2E on 5057 (default OK exit0;
MOCK_REASONING hello 77/12 exit0; MOCK_READ_IMAGE saw it num_turns2 100/6;
MOCK_CONTENT_FILTER exit1 safeguards num_turns2 66/4; MOCK_403_AUTH exit1 403
num_turns1 0/0; MOCK_TOOL_LENGTH exit1 max 32000 fatal num_turns4 132/16;
MOCK_TOOL_BAD_ARGS exit0 empty result num_turns2 66/8; MOCK_REASONING_ONLY
exit1 max 32000 fatal num_turns4 308/36).

---

## 8. Patch verification (before/after highlights)

- `MOCK_403_AUTH`: 500 `api_error` retryable (1 attempt direct; 4 proxy) →
  403 `permission_error` no retry header (1 attempt).
- `MOCK_429_QUOTA`: message wording `every fresh proxy exit` → `every available
  transport`; proxy matrix rotates 4 SIDs / 4 attempts.
- `MOCK_429_OVERLOAD`: old quota message → `upstream rate limited (429) ...`
  500 retryable; SID not rotated (proxy matrix 1 SID).
- `MOCK_401`: 401 `api_error` → 401 `authentication_error`.
- `MOCK_400_OTHER`: 400 `api_error` → 400 `invalid_request_error`.
- `MOCK_400_CONTEXT2`: trace-id limit 123456 → 1048577 > 1048576 (trace id
  ignored).
- `MOCK_400_TOOLNAME`: prompt-too-long → upstream 400 `invalid_request_error`.
- `MOCK_TRUNCATED_SSE`: `"before"` → `"beforeafter"` trailing chunk included.
- `MOCK_EOF_NO_FINISH`: 200 partial `end_turn` → 502 `api_error`
  `upstream stream ended before finish_reason` + retry header; stream SSE
  `error` event.
- `MOCK_CONTENT_FILTER`: `end_turn` → `refusal`.
- `MOCK_REASONING`: events no ping → `message_start`, `ping`, content blocks,
  `message_delta`, `message_stop`; E2E "hello" usage 77/12 exit 0.
- `MOCK_LENGTH`: `max_tokens` (unchanged; honest).
- `MOCK_HANG_BODY`: 10.0 s 200 partial → 1.5 s (test idle timeout) 502
  `upstream body idle timeout after 1500ms` retryable; stream SSE error.
- `count_tokens`: GET 200 `{"input_tokens":1}` → 404; bad JSON 200 → 400.
- `/v1/models`: keys gain `has_more`, `first_id`, `last_id`; item gains
  `type`, `created_at`.
- JSON `null`: Bun HTML 500 → 400 JSON `invalid_request_error`.
- Tool schema focused probe: old long name 102 chars, collision props `["path"]`,
  required `["path","path"]`, nested `file_path` renamed, history args raw;
  new long name 34 chars `t_<32hex>`, props `["file_path","path","nested"]`,
  required `["file_path","path"]`, nested `file_path` preserved, history args
  `{"path":...,"oldString":...,"newString":...}`.
- Claude Code E2E patched: default exit 0 usage 33/1; MOCK_REASONING exit0
  hello 77/12; MOCK_CONTENT_FILTER exit1 `safeguards flagged this message`;
  MOCK_READ_IMAGE exit0 "saw it" with placeholder in 2nd tool message;
  MOCK_403_AUTH exit1 403 num_turns1; EOF no-finish exit124 (6 retries);
  reasoning-only length fatal 32000 exit1 num_turns4.
- Round-2 highlights (old 5053 → new 5057): stream omitted 200 SSE → 200
  `application/json`; `stream:"false"` 200 SSE → 400 `stream must be a
  boolean`; empty messages / missing max_tokens / missing model / bogus role
  old 200 → new 400; `count_tokens {}` old 200 `{input_tokens:1}` → 400
  `model is required`; `count_tokens {model:"x"}` old 200 `2` → 400
  `messages must be a non-empty array`; `MOCK_TOOL` tools=[] old `tool_use`
  `read` → new `end_turn` `[]`; `MOCK_TOOL_LENGTH` old `tool_use`/`{}` → new
  `max_tokens`/`[]`; `MOCK_TOOL_BAD_ARGS` old `tool_use`/`{}` → new
  `end_turn`/`[]`; `MOCK_TOOL_FILTER` old `tool_use`/`{}` → new `refusal`/`[]`;
  valid Edit tool call unchanged (`tool_use`, proper args/events); user document
  old `"see"` → new `"see[document omitted: ...]"`; fresh log file mode 600;
  bad auth 401, x-api-key 200, Bearer 200; full schema/rename matrix in
  `ba-old-run.json` / `ba-new-run.json` (long name 102 → 34 chars, collision
  props `["file_path","path"]`, required intact, history args renamed).

---

## 9. What changed / verified / deliberately not changed

**Changed**
- `/opt/opencode-bridge/bridge.mjs` — backup taken before swap
  (`/root/opencode-bridge-backup-20261222T142311Z.mjs`); patched 1,287-line /
  52,568-byte version (sha256 `d28091d2…`) deployed 2026-12-22 14:23:11 UTC
  via `systemctl restart opencode-bridge` with rollback command documented.
- Skill/repo docs: `SKILL.md` YAML fix; `references/opencode-bridge.md`
  (reconciled to final 1,287-line code); `assets/opencode-bridge/{README,FINDINGS,PROVENANCE,config.example}`;
  copies under `bridge/opencode-bridge/` and live `/opt/opencode-bridge/`;
  refreshed sanitized `bridge-complete.zip` and `bridge-files.zip`.
- New audit report copied to skill/repo references.

**Verified**
- Phase 0 A–D PASS (`/tmp/phase0-verified.md`): clones present HEADs
  `4b5f2247...` (skill) and `636786c9...` (EGM); skill discovered; EGM
  `egm@egm` installed, pilot reviewers returned findings; bridge baseline
  health ok + `/v1/messages` 200.
- All before/after probes (round-1 + round-2), proxy retry matrix, CC
  v2.1.354 E2E on copies; live swap: `systemctl is-active` = active,
  `MainPID=250183`, `NRestarts=0`, `/health` `ok:true` with all new fields
  (`stream_idle_timeout_ms:120000`, `user_agent:opencode/latest/3.0.0/cli`,
  `sessions_cached`, 10 byte caps/effective limits), `bridge.log` mode 600,
  local no-upstream validation probes (missing max_tokens → 400, stream string
  → 400, `count_tokens {}` → 400, valid `count_tokens` → 200 15, bad auth →
  401, `/v1/models` → 200). Phase 0 baseline `/v1/messages` against the live
  bridge had already returned 200 before the swap; no further live upstream
  call was made after the swap to avoid burning free quota (live quota was
  already in 429 wall during Phase 0).
- Bundles sanitized: no config.json/auth token/proxy credentials; SKILL.md
  YAML validates with Python yaml.

**Deliberately not changed**
- Live `config.json` (mode 600, bind `0.0.0.0`, model/proxy/token untouched).
- `/root/.claude/settings.json` (points tokenharbor.ai; untouched).
- Strict same-model routing and echo semantics; proxy/SID rotation ratio;
  gateway shape gates (dummy read/bash kept in upstream tool list, env block,
  UA); 429→500 retryable policy (never `rate_limit_error`, to avoid CC
  "switch model" prompt); overload-429 retry behavior (documented gap).
- Thinking/reasoning synthesis, vision passthrough, real tokenizer, streaming
  tool argument deltas (documented gaps; not implemented).
- No git commits/pushes made.
- Health endpoint remains unauthenticated / live bind unchanged (documented
  operational recommendation).

---

## 10. Rollback plan

```sh
# backup made before swap (2026-12-22 14:23:11 UTC):
cp /opt/opencode-bridge/bridge.mjs /root/opencode-bridge-backup-20261222T142311Z.mjs
# rollback:
cp /root/opencode-bridge-backup-20261222T142311Z.mjs /opt/opencode-bridge/bridge.mjs
systemctl restart opencode-bridge
systemctl is-active opencode-bridge
curl -s http://127.0.0.1:5052/health
```

Original backup sha256: `767f9e9168844a3a924377b04fea635287fd78a0c3b9c7fe2c54da5df2194e88`
(40,977 bytes); patched sha256:
`d28091d2b575c6dad303950d7a6d6267bbefdd59232956402e4ad62d2163ed24`
(52,568 bytes).
