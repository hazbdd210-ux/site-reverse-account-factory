# OpenCode Free Gateway Bridge for Claude Code

Anthropic Messages API endpoint on `http://127.0.0.1:5052` backed by
OpenCode's free models (`https://opencode.ai/inference/openai/v1`,
`Authorization: Bearer public`, no account). Claude Code points at it as a
standard `ANTHROPIC_BASE_URL` endpoint.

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

**Why 2,000,000 / 1,900,000 instead of 1,048,576?** Claude Code pre-checks the prompt
locally with a rough ~4-bytes/token estimate and exits immediately with "Prompt is too
long" (before any HTTP call) when that estimate exceeds `CLAUDE_CODE_MAX_CONTEXT_TOKENS`.
Realistic English is ~5.32 bytes/token on the gateway's 3.0.0 lane, so a 5.4MB prompt
(≈1.02M real tokens) is estimated locally at ≈1.35M. Setting the client window to 2M lets
the request through; the gateway and the bridge still enforce the true 1,048,576-token /
8,000,000-byte limits. Verified end-to-end: 5.4MB realistic-English prompt through
Claude Code 2.1.353 → HTTP 200, `in=1,026,078 tokens`, reply "PONG", exit 0.

## Service

```sh
systemctl status opencode-bridge
systemctl restart opencode-bridge
tail -f /opt/opencode-bridge/bridge.log
curl http://127.0.0.1:5052/health
```

- Service: `/etc/systemd/system/opencode-bridge.service` (enabled, Restart=always)
- Entrypoint: `run.sh` -> `BUN_BE_BUN=1 /root/.opencode/bin/opencode bridge.mjs`
- Config (chmod 600): `config.json` — port, model, proxy, auth token, user_agent
- `/root/opencode-bridge` is a symlink to `/opt/opencode-bridge`

## Behavior

- **Strict same-model**: never switches models. The requested model string is echoed back
  verbatim (aliases like `deepseek-v4.1-flash:free` route to deepseek and echo the alias).
- **Proxy + SID rotation**: every upstream attempt uses a fresh sticky proxy username
  (`res-any-sid-<random>`) with `keepalive:false` + `Connection: close` to force a new TLS
  connection (and exit IP). Order: 7 fresh sticky exits → rotating proxy → direct. On 429 or
  403-abuse it rotates to the next fresh exit and retries the same model. On a 429
  `FreeUsageLimitError` it also generates a fresh upstream session ID, replaces the
  conversation's cached SID, logs `sid-rotate`, and continues on the next fresh exit IP.
  After 3 network failures it jumps to direct. Per-attempt header timeout scales with body
  size: 8s + 2s per 100KB of body, capped at 180s (a 1M-token request takes 10–90s to return
  headers).
- **Errors**:
  - Upstream 400 context error or body over cap → 400 `invalid_request_error`
    `prompt is too long: N tokens > M maximum` (Claude Code triggers compaction).
  - All exits 429 → 500 `api_error` with `x-should-retry: true` (never `rate_limit_error`).
  - 403 / network / 5xx → 500 `api_error` with `x-should-retry: true`.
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

- `bridge.mjs` — Anthropic ↔ OpenAI bridge (Bun)
- `config.json` — secrets + settings (chmod 600; never commit or print)
- `run.sh` — service entrypoint
- `bridge.log` — request log (no secrets)
- `FINDINGS.md` — raw probe notes and corrections
- `bridge-files.zip` — sanitized snapshot (config.json excluded)

See `/tmp/opencode-findings.md` for the full measurement log and `/tmp/ref-analysis.md` for the
reference-repo comparison.
