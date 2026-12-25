# OpenCode Free Gateway Bridge for Claude Code

Anthropic Messages API endpoint on `http://127.0.0.1:5052` backed by
OpenCode's free models (`https://opencode.ai/inference/openai/v1`,
`Authorization: Bearer public`, no account). Claude Code points at it as a
standard `ANTHROPIC_BASE_URL` endpoint.

## Prerequisites

- Linux with `curl` and `xvfb`-free headless operation is fine (the bridge itself needs no browser).
- An **opencode binary** (`/root/.opencode/bin/opencode` on the VPS) — the bridge must run
  under the Bun runtime bundled inside it (`BUN_BE_BUN=1 <opencode> bridge.mjs`), because
  Bun-specific APIs (`Bun.serve`, proxy `fetch` options) are required and the gateway
  fingerprints plain Node/curl clients differently. Override the path with `OPENCODE_BIN`.
- A residential HTTP proxy reachable from the host (e.g. `http://res-any-sid-<ID>:<pass>@proxy.op.wtf:58996`).

## Quick start

```sh
git clone <this-repo> opencode-bridge && cd opencode-bridge
cp config.example.json config.json      # bridge.mjs reads config.json from its own directory
chmod 600 config.json                   # fill in auth_token, proxy, project_id (placeholders in the example)
./run.sh                                # resolves its own directory; uses ${OPENCODE_BIN:-/root/.opencode/bin/opencode}
curl http://127.0.0.1:5052/health
```

- `config.example.json` binds `127.0.0.1:5052`. `GET /health` is **unauthenticated**
  (it reports model list, caps, UA, session count), and all other routes need the
  `auth_token`. Keep the default loopback bind or firewall port 5052 if the host
  has a public IP; an `auth_token` is required, so do not leave it empty.
- Systemd: copy `opencode-bridge.service` to `/etc/systemd/system/`, adjust
  `WorkingDirectory`/`ExecStart` to your checkout (the shipped unit assumes
  `/opt/opencode-bridge`), then `systemctl enable --now opencode-bridge`.

## Configure Claude Code

Use env vars (do not overwrite a `settings.json` that points at another provider):

```sh
export ANTHROPIC_BASE_URL=http://127.0.0.1:5052
export ANTHROPIC_AUTH_TOKEN=<auth_token from config.json>
export ANTHROPIC_API_KEY=<same>
export ANTHROPIC_MODEL=deepseek-v4.1-flash-free
export ANTHROPIC_SMALL_FAST_MODEL=deepseek-v4.1-flash-free
export CLAUDE_CODE_MAX_CONTEXT_TOKENS=2000000
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=1900000
export CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1
export CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
```

Then run `claude` normally. The bridge also exposes `/v1/models`, `/health`
and `/v1/messages/count_tokens`, and accepts `x-api-key`/`Authorization: Bearer`.

**Model discovery caveat (measured with Claude Code v2.1.354):** Claude Code calls
`GET /v1/models?limit=1000` when `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`, but keeps
only claude/anthropic-shaped IDs from the response. With a deepseek-only `/v1/models` it
discovers nothing and falls back to requesting `claude-opus-5-6` (the bridge still routes
that to `model` and echoes it); adding `claude-sonnet-4-5` to `models` makes it cache that
ID while the headless default still requests `claude-opus-5-6`. Set `ANTHROPIC_MODEL`
explicitly (as above) rather than relying on discovery.

**Why 2,000,000 / 1,900,000 instead of 1,048,576?** Claude Code pre-checks the prompt
locally with a rough ~4-bytes/token estimate and exits immediately with "Prompt is too
long" (before any HTTP call) when that estimate exceeds `CLAUDE_CODE_MAX_CONTEXT_TOKENS`.
Realistic English is ~5.32 bytes/token on the gateway's 3.0.0 lane, so a 5.4MB prompt
(≈1.02M real tokens) is estimated locally at ≈1.35M. Setting the client window to 2M lets
the request through; the gateway and the bridge still enforce the true 1,048,576-token /
8,000,000-byte limits. Verified end-to-end: 5.4MB realistic-English prompt through
Claude Code 2.1.353 → HTTP 200, `in=1,026,078 tokens`, reply "PONG", exit 0.

## Service (VPS deployment example)

```sh
systemctl status opencode-bridge
systemctl restart opencode-bridge
tail -f bridge.log
curl http://127.0.0.1:5052/health
```

- Unit template: `opencode-bridge.service` (Restart=always). The shipped copy assumes
  the checkout lives at `/opt/opencode-bridge`; adjust the paths for your host.
- Entrypoint: `run.sh` -> `BUN_BE_BUN=1 ${OPENCODE_BIN:-/root/.opencode/bin/opencode} "$DIR/bridge.mjs"`
  where `$DIR` is the directory containing `run.sh` (so it works from any checkout path).
- Config (chmod 600): `config.json` next to `bridge.mjs` — port, model, proxy, auth token, user_agent.
- On the reference VPS, `/root/opencode-bridge` is a symlink to `/opt/opencode-bridge`.

## Behavior

- **Strict same-model**: never switches models. The requested model string is echoed back
  verbatim (aliases like `deepseek-v4.1-flash:free` route to deepseek and echo the alias).
- **Not unlimited**: OpenCode's free tier enforces 10 requests per upstream session ID
  (#11 → 429 `FreeUsageLimitError`) and 40 requests per exit IP per ~67 min window;
  a quota 429 locks both SID and IP for well over an hour. Rotation can extend throughput
  only while working fresh exit IPs are available. See §Measured gateway rules below.
- **Proxy + SID rotation**: every upstream attempt uses a fresh sticky proxy username
  (`res-any-sid-<random>`) with `keepalive:false` + `Connection: close` to force a new TLS
  connection (and exit IP). Order: 7 fresh sticky exits → rotating proxy → direct. On 429 or
  403-abuse it rotates to the next fresh exit and retries the same model. On a 429
  `FreeUsageLimitError` it also generates a fresh upstream session ID, replaces the
  conversation's cached SID, logs `sid-rotate`, and continues on the next fresh exit IP.
  After 3 network failures it jumps to direct. Per-attempt header timeout scales with body
  size: 8s + 2s per 100KB of body, capped at 180s (a 1M-token request takes 10–90s to return
  headers).
- **Errors** (patched 2026-12-22):
  - Upstream 400 context error or local byte cap → 400 `invalid_request_error`
    `prompt is too long: N tokens > M maximum` (Claude Code triggers compaction).
  - Invalid JSON / body shape → 400 `invalid_request_error` (never a Bun HTML 500).
    `/v1/messages` requires string `model`, non-empty `messages` of objects with role
    `user|assistant|system`, optional `tools` array of objects, `system` string/array,
    boolean `stream` if present, and positive finite `max_tokens`.
  - All transports 429 (quota or overload) → 500 `api_error` with `x-should-retry: true`
    (never `rate_limit_error`). Quota and overload messages are distinguished; only
    `FreeUsageLimitError` rotates the upstream SID.
  - Generic upstream 403 (e.g. `authentication_error`) → 403 `permission_error`, no retry.
    Abuse/free-tier 403 → 500 `api_error` with `x-should-retry: true` (retried).
  - Upstream 401 → 401 `authentication_error`; 400 non-context → 400
    `invalid_request_error`; other 4xx pass through as `api_error`; network errors and
    5xx → `api_error` (5xx status preserved) with `x-should-retry: true` when retryable.
- **Protocol fixes (2026-12-22 audit):**
  - Non-streaming JSON is the default when `stream` is omitted; SSE only when
    `stream: true` (Anthropic spec default; non-boolean `stream` → 400).
  - `tool_result` images are retained as an explicit
    `[image omitted: tool returned <media_type> content; image input is not supported upstream]`
    placeholder in the tool message, `is_error` prefixes `[tool error]`, and sibling user
    blocks are emitted in original order after the tool messages. URL-source user images
    are forwarded as `image_url`. `document` blocks get an explicit
    `[document omitted: document input is not supported upstream]` placeholder.
  - Tool schema renaming is top-level only, collision-safe (e.g. both `file_path` and
    `path`), and applied to assistant history tool arguments. Tool names longer than 64
    chars are deterministically hashed to `t_<32 hex>` and unrenamed on the way back.
  - `tool_choice` maps `none`/`auto`/`any`/`tool` to OpenAI equivalents; empty
    `stop_sequences` is omitted.
  - Streaming flushes the final decoder/trailing buffer, handles a last line without a
    newline, and emits an `event: error` (non-stream: 502 `api_error` +
    `x-should-retry: true`) when upstream ends without `finish_reason`.
  - `finish_reason` precedence: `length` → `max_tokens`; `content_filter`/`refusal` →
    `refusal`; then emitted tool blocks → `tool_use`; else `end_turn`. Tool blocks are
    suppressed on `length`/`content_filter`/`refusal`; malformed or non-object tool
    arguments are logged (tool name only) and the block skipped; dummy `read`/`bash`
    calls not offered by the client are filtered out.
  - `delta.reasoning_content` emits a throttled `event: ping` before text so long reasoning
    does not trip client idle timeouts; reasoning text itself is still not exposed as
    Anthropic `thinking` blocks.
  - `message_start` reports an input estimate (`bodyBytes/5.3`) and `output_tokens: 1`;
    `message_delta` carries exact upstream usage. A `stream_idle_timeout_ms` idle deadline
    (default 120000) now bounds body stalls after headers.
  - Request validation for object/model/messages/roles/tools/system/stream/max_tokens;
    `count_tokens` is POST-only, requires `model` + non-empty `messages`, and rejects
    invalid JSON; `/v1/models` includes Anthropic list/model fields; `/health` also reports
    `stream_idle_timeout_ms`, `user_agent`, `retries`, `network_fail_limit`, and
    `sessions_cached`.
  - Auth comparison uses constant-time `safeEqual`; log file is created/chmod 0600 at
    startup; malformed tool arguments are logged (name only) and skipped.
  - New config knobs (validated/clamped): `retries`, `proxy_attempts`,
    `attempt_timeout_ms`, `network_fail_limit`, `stream_idle_timeout_ms`.
- **Shape gates**: Bun TLS stack (runs inside the opencode binary), `ses_` session id
  (`ses_` + 12 hex + 14 base62), `<env>\n  Working directory: ...\n</env>` system block,
  `read` + `bash` tools, `stream: true`, anti-Claude-Code tool renaming
  (`Read`→`read`, others `t_<hex>`, args mapped back on response).

## Measured gateway rules (updated 2026-12-22)

| Rule | Detail |
|---|---|
| Endpoint | `POST https://opencode.ai/inference/openai/v1/chat/completions` (`Authorization: Bearer public`) |
| User-Agent | **Use `opencode/latest/3.0.0/cli`.** The gateway routes by UA version: 3.0.0 → cl100k-like tokenizer lane that accepts realistic English up to the true 1,048,576-token model max (5.5MB English → 200 at 1,035,946 tokens; 5.6MB → 400). 2.6.4/2.6.5/2.6.7/2.7.0 → DeepSeek-tokenizer lane (punct filler reaches 1,048,243 tokens / 200, but realistic English >~1.4MB is rejected by a gateway "run compaction" 400). 2.6.6 / `latest` / bare `opencode/cli` / no UA → 200,000-byte body cap (429). 1.0.0 → 426 UpgradeRequired. |
| Quota | Two count-based limits: **per upstream session ID 10 requests → #11 429 `FreeUsageLimitError` regardless of exit IP** (timeouts and overload 429s count), and **per exit IP 40 requests per window shared across free models**. A quota 429 locks both the SID and exit IP (>93.6 min quiet observed); Retry-After ~3600–4500s is randomized/advisory, not recovery time. Overload `server_error` 429 does not lock. Fresh sticky sid = fresh exit IP. Oversized rejected requests do not burn quota. |
| deepseek-v4.1-flash-free | **True context limit 1,048,576 tokens** (upstream errors: "maximum context length is 1048576 tokens ... resulted in 1400642 tokens"; "model context limit 1048576 tokens exceeded"; 3.0.0 lane accepted 1,035,946 realistic-English tokens and rejected 1,052,592). Catalog advertises 200,000 (free-tier figure). Bridge cap: `CONTEXT_LIMIT=1048576`, `BYTE_CAP=8_000_000`. Output cap 32,000. |
| Other free models | flint/iceman/nemotron-lightning 262,144 ctx; muse/nemotron-super 1,048,576; subq 4,194,304 (measured 1,001,190 tokens / 5MB body OK). Unmeasured small models keep a conservative 200,000-byte pre-check cap. |
| Lanes | Chat completions work on `/inference/openai/v1/chat/completions`, `/inference/v1/chat/completions` and `/zen/v1/chat/completions` (all 200 at 1M tokens on the 3.0.0 lane, with or without `Authorization: Bearer public`). `/zen/openai/...` and `/zen/anthropic/...` → 405. `/inference/anthropic/v1/messages` accepts a native Anthropic body (tiny body with `x-api-key: public` → 200; an OpenAI-shaped body carrying `stream_options` → 400 "stream_options: requires a native Anthropic Messages target"); a 1M-token Anthropic body was not confirmed (two proxy ECONNRESETs). Non-streaming `stream:false` on chat completions → 429 `FreeUsageLimitError` on fresh exits, so `stream:true` is required. |

## Per-model limits in the bridge

| Model | Output cap | Context limit | Byte pre-check |
|-------|-----------|---------------|----------------|
| deepseek-v4.1-flash-free | 32,000 | 1,048,576 | 8,000,000 |
| big-pickle | 32,000 | 200,000 | 200,000 |
| mimo-v2.6-flash-free | 32,000 | 200,000 | 200,000 |
| hy4-flash-free | 65,536 | 200,000 | 200,000 |
| flint-v1.1-free | 262,144 | 262,144 | 4,000,000 |
| iceman-free | 262,144 | 262,144 | 4,000,000 |
| nemotron-3.5-lightning-free | 262,144 | 262,144 | 4,000,000 |
| muse-ember-1.1-free | 270,000 | 1,048,576 | 200,000 |
| nemotron-3.5-super-vl-free | 131,072 | 1,048,576 | 200,000 |
| subq-savant-1.4-free | 4,194,304 | 4,194,304 | 8,000,000 |

## Files

| File | What it is |
|---|---|
| `bridge.mjs` | Anthropic ↔ OpenAI bridge (Bun) — the whole server |
| `config.example.json` | Config template with placeholders (`auth_token`, `proxy`, `project_id`) |
| `claude-env.example.sh` | Client env template for Claude Code |
| `run.sh` | Entrypoint script (resolves its own directory) |
| `opencode-bridge.service` | systemd unit template (assumes `/opt/opencode-bridge`) |
| `SECURITY.txt` | Secrets handling note |
| `PROVENANCE.md` | Where the bundle came from and what was sanitized |
| `README.md` | This file |
| `FINDINGS.md` | Raw probe notes and corrections |
| `docs/opencode-bridge.md` | Complete manual (protocol, patched behavior, measured gateway rules) |
| `docs/opencode-bridge-full-investigation-2026-12-22.md` | Full measurement log behind the quota/lock rules |
| `docs/opencode-bridge-protocol-audit-2026-12-22.md` | Audit report, before/after probes, remaining gaps |
| `docs/opencode-bridge-test-429.md`, `docs/opencode-bridge-test-quota.md` | 429 / quota test write-ups |
| `scripts/opencode_bridge_ip_burn.mjs`, `scripts/opencode_bridge_probe429.mjs`, `scripts/opencode_bridge_quota_burn.mjs` | Test/burn scripts (`BRIDGE_CONFIG` env var or `../config.json`) |

Runtime-only files (not in the repo, git-ignored): `config.json` (secrets, chmod 600) and
`bridge.log` (request log).
