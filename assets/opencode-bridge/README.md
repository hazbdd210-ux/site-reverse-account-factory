# OpenCode Free Gateway Bridge for Claude Code

Anthropic Messages API endpoint on `http://127.0.0.1:5052` backed by
OpenCode's free models (`https://opencode.ai/inference/openai/v1`,
`Authorization: Bearer public`, no account). Claude Code points at it as a
standard `ANTHROPIC_BASE_URL` endpoint.

## Configure Claude Code (tested up to v2.1.358)

Preferred (normal Claude Code profile): put the env block in
`~/.claude/settings.json`. `settings.json` env overrides process environment
variables, so shell exports may be ignored if settings.json already points at
another provider.

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:5052",
    "ANTHROPIC_AUTH_TOKEN": "<auth_token from config.json>",
    "ANTHROPIC_API_KEY": "<auth_token from config.json>",
    "ANTHROPIC_MODEL": "deepseek-v4.1-flash-free",
    "ANTHROPIC_SMALL_FAST_MODEL": "deepseek-v4.1-flash-free",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-v4.1-flash-free",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-v4.1-flash-free",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "deepseek-v4.1-flash-free",
    "ANTHROPIC_DEFAULT_FABLE_MODEL": "deepseek-v4.1-flash-free",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "2000000",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "1900000",
    "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT": "1",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "32000",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  }
}
```

One-command switch (makes opencode-bridge the active Claude provider now; backs up first):

```sh
cp -p ~/.claude/settings.json ~/.claude/settings.json.bak-$(date +%Y%m%d-%H%M%S) && python3 - <<'PY'
import json,os
p=os.path.expanduser('~/.claude/settings.json')
cfg=json.load(open('/opt/opencode-bridge/config.json'))
d=json.load(open(p)); env=d.setdefault('env',{})
tok=cfg['auth_token']; model=cfg.get('model','deepseek-v4.1-flash-free')
env.update({'ANTHROPIC_BASE_URL':'http://127.0.0.1:5052','ANTHROPIC_AUTH_TOKEN':tok,'ANTHROPIC_API_KEY':tok,
'ANTHROPIC_MODEL':model,'ANTHROPIC_SMALL_FAST_MODEL':model,'ANTHROPIC_DEFAULT_HAIKU_MODEL':model,
'ANTHROPIC_DEFAULT_SONNET_MODEL':model,'ANTHROPIC_DEFAULT_OPUS_MODEL':model,'ANTHROPIC_DEFAULT_FABLE_MODEL':model,
'CLAUDE_CODE_MAX_CONTEXT_TOKENS':'2000000','CLAUDE_CODE_AUTO_COMPACT_WINDOW':'1900000',
'CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT':'1','CLAUDE_CODE_MAX_OUTPUT_TOKENS':'32000',
'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC':'1'})
tmp=p+'.tmp'; open(tmp,'w').write(json.dumps(d,indent=2)+'
'); os.chmod(tmp,0o600); os.replace(tmp,p)
print('ok')
PY
```

Rollback: restore the backup `settings.json.bak-*`.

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

- `bridge.mjs` — Anthropic ↔ OpenAI bridge (Bun)
- `config.json` — secrets + settings (chmod 600; never commit or print)
- `run.sh` — service entrypoint
- `bridge.log` — request log (no secrets)
- `FINDINGS.md` — raw probe notes and corrections
- `docs/opencode-bridge.md` — complete manual (reconciled line map and patched behavior)
- `docs/opencode-bridge-protocol-audit-2026-12-22.md` — audit report, before/after probes,
  reviewer reconciliation, and remaining gaps
- `bridge-files.zip` — sanitized snapshot (config.json excluded)

See `/tmp/opencode-findings.md` for the full measurement log and `/tmp/ref-analysis.md` for the
reference-repo comparison.


## Performance / routing notes (2026-12-26)
- Transport order: direct server IP first, then proxy pool, then legacy proxy. This keeps latency low when server IP is healthy and falls back on quota/429.
- Proxy pool scoring: recently successful proxies are preferred; failed/cooling proxies are deprioritized. Cooldown/fail/success state persists to `proxy-state.json` (no secrets).
- Image/video requests are auto-routed to `nemotron-3.5-super-vl-free` when present in `models` (best-effort; depends on upstream/media support).
- Tuning for speed: lower `attempt_timeout_ms`, `pool_attempts`, `proxy_attempts`, `retries`, and set `pool_net_fail_limit=1` to skip dead proxies faster.

## Vision / image / video (Nemotron 3.5 Super VL)

Model: `nemotron-3.5-super-vl-free` (already in `config.json` models).

Use it in 3 ways:
1. **Explicit model** (recommended): set `"model":"nemotron-3.5-super-vl-free"` (or alias `"vision"`/`"vl"`) in the API request.
2. **Auto-route**: if a request contains image/video blocks and the request size is within VL limits, bridge routes it to `nemotron-3.5-super-vl-free` automatically.
3. **Claude Code**: keep default model as-is for normal coding; for vision tasks send explicit model via API/client that supports model override.

Anthropic-style image block example (works through bridge):
```json
{
  "model": "nemotron-3.5-super-vl-free",
  "max_tokens": 256,
  "messages": [{
    "role": "user",
    "content": [
      {"type":"text","text":"صف الصورة بإيجاز"},
      {"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"<BASE64>"}}
    ]
  }]
}
```

Notes:
- Bridge maps image/video blocks to OpenAI `image_url` content for upstream.
- Video is best-effort (depends on upstream/model support and payload size). For reliable results prefer image frames or a small image/video input.
- Large media conversations may exceed VL cap; bridge falls back to default text model to avoid 400 "too long".
- Quick test: `curl -s http://127.0.0.1:5052/v1/models` should list `nemotron-3.5-super-vl-free`.
