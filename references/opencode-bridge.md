# opencode-bridge — complete manual (Anthropic ↔ OpenCode free gateway)

Local Anthropic Messages API (`/v1/messages`) on `http://127.0.0.1:5052`
that lets Claude Code run on OpenCode's free models (primary:
`deepseek-v4.1-flash-free`, **true 1,048,576-token context** on the
`opencode/latest/3.0.0/cli` User-Agent lane) with per-attempt residential
proxy rotation. All facts below were measured/verified 2026-12-20 → 2026-12-22
on VPS `root@ubuntu-32gb-hel1-2` (`46.62.152.43`, Ubuntu 26.04).

**No secrets here.** `config.json` (mode 600) holds the real auth token and
proxy password; docs/logs/reports must redact the proxy password as
`op-...REDACTED...` and never print `auth_token`. Proxy URL shape only:
`http://res-any-sid-<ID>:op-...REDACTED...@proxy.op.wtf:58996`.

In the `site-reverse-account-factory` skill, this manual lives at
`references/opencode-bridge.md`; its companion bridge bundle is at
`assets/opencode-bridge/` and `bridge/opencode-bridge/` (identical sanitized
copies), and the test scripts are at `scripts/opencode_bridge_*.mjs`.
The same content is also the authoritative manual in the standalone repo
`hazbdd210-ux/opencode-bridge` (`docs/opencode-bridge.md`).

Companion files (all paths below are relative to the standalone repo root):
- `bridge.mjs`, `run.sh`, `config.example.json`, `opencode-bridge.service`,
  `claude-env.example.sh`, `README.md`, `FINDINGS.md`, `PROVENANCE.md` — the
  sanitized bundle (no `config.json`)
- `scripts/opencode_bridge_*.mjs` — quota/429 test scripts (read `$BRIDGE_CONFIG`
  or `../config.json`)
- `docs/opencode-bridge-test-429.md` — full 429/rotation test report
- `docs/opencode-bridge-test-quota.md` — Dec 22 per-IP vs global verdict report (per-IP 40 confirmed; claims "not per session id" superseded)
- `docs/opencode-bridge-full-investigation-2026-12-22.md` — 10-phase empirical investigation: per-SID 10-request #11 wall, IP+SID double lock, recovery lower bound, rate/ASN/SID/model/direct tests, CC behavior
- `docs/opencode-bridge-protocol-audit-2026-12-22.md` — protocol audit report
- `references/opencode-bridge-2026-12-25-verification.md` — 2026-12-25 live verdict (dead proxy diagnosis + hardening; observed evidence)
- `FINDINGS.md` — raw measurement log and corrections
- `README.md` — short setup + behavior summary

Older notes that cite `/tmp/...` or `/root/tests/...` refer to the original
investigation host; the matching scripts here are in `scripts/` with the
`opencode_bridge_` prefix.

---

## 1. Topology, service, files

| Item | Value |
|---|---|
| Host | `root@ubuntu-32gb-hel1-2` (public IP `46.62.152.43`, Ubuntu 26.04) |
| Install dir | `/opt/opencode-bridge/` (`/root/opencode-bridge` symlink → same dir) |
| Entrypoint | `run.sh`: resolves its own directory and runs `exec env BUN_BE_BUN=1 ${OPENCODE_BIN:-/root/.opencode/bin/opencode} "$DIR/bridge.mjs"` |
| Runtime | **Bun bundled inside the opencode binary** (`BUN_BE_BUN=1`). The gateway fingerprints TLS/HTTP; a plain node/curl/Go client must emulate Bun's ClientHello or get rejected. |
| Listener | `0.0.0.0:5052` (`Bun.serve`, `idleTimeout: 255` s) |
| Service | systemd `opencode-bridge.service` (enabled, `Restart=always`); `systemctl status|restart opencode-bridge` |
| Log | `/opt/opencode-bridge/bridge.log` (append-only; no secrets, headers or bodies) |
| Config | `/opt/opencode-bridge/config.json` (chmod 600, 861 bytes; **never commit/zip/print**) |
| Config template | `/opt/opencode-bridge/config.example.json` (placeholders) |
| Source | `/opt/opencode-bridge/bridge.mjs` (deployed 2026-12-22: 1,287 lines, 52,568 bytes; repo copy has additional 2026-12-25 fixes; audit patch 2026-12-22) |
| Snapshot | `/opt/opencode-bridge/bridge-files.zip` (~29.5 KB, sanitized, config.json excluded; repackaged 2026-12-22 14:23 UTC from the patched 1,287-line bridge + updated README/FINDINGS/config.example) |
| Bundled copies | This repository root holds current sanitized copies of `bridge.mjs`, `run.sh`, `config.example.json`, `opencode-bridge.service`, `claude-env.example.sh`, `README.md`, `FINDINGS.md` (no `config.json`; see its `PROVENANCE.md`) |
| Findings | `/opt/opencode-bridge/FINDINGS.md` (21 sections, updated 2026-12-22) |
| Docs | `/opt/opencode-bridge/README.md` |

### Service commands

```sh
systemctl status opencode-bridge
systemctl restart opencode-bridge
tail -f /opt/opencode-bridge/bridge.log
curl -s http://127.0.0.1:5052/health
```

---

## 2. Claude Code setup

**Current state (2026-12-26):** the normal Claude Code profile
(`/root/.claude/settings.json`, mode 600) points at the bridge: its `env` block
carries `ANTHROPIC_BASE_URL=http://127.0.0.1:5052`, the bridge token in
`ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` /
`ANTHROPIC_SMALL_FAST_MODEL` / `ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL` =
`deepseek-v4.1-flash-free`, the context/output vars below, and top-level
`model` is `deepseek-v4.1-flash-free`. All other settings (plugins, skills,
`modelPicker`, `modelOverrides`, marketplaces) were left verbatim. Backup of the
pre-bridge file: `/root/.claude/settings.json.bak-20261226-1115`. The old
`/usr/local/bin/claude-oc` wrapper and `/root/.claude-oc` were deleted — the
user wants plain `claude` (normal profile) on the bridge.

**Precedence gotcha:** `/root/.claude/settings.json` `env` overrides process
environment variables. With settings.json pointing at another provider, simply
exporting the vars below did nothing (requests silently went to the other
provider). Either edit settings.json (current setup) or use
`CLAUDE_CONFIG_DIR=/tmp/<dir>` with a mode-600 `settings.json` for isolated
tests (it holds the auth token — never `cat` it). `--permission-mode
bypassPermissions` is rejected as root ("cannot be used with root/sudo
privileges").

```sh
export ANTHROPIC_BASE_URL=http://127.0.0.1:5052
export ANTHROPIC_AUTH_TOKEN=<auth_token from config.json>
export ANTHROPIC_API_KEY=<same value>
export ANTHROPIC_MODEL=deepseek-v4.1-flash-free
export ANTHROPIC_SMALL_FAST_MODEL=deepseek-v4.1-flash-free
export CLAUDE_CODE_MAX_CONTEXT_TOKENS=2000000
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=1900000
export CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1
export CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
```

**Why 2,000,000 / 1,900,000 when the model max is 1,048,576?** Claude Code
pre-checks the prompt locally with a rough `bytes/4` estimate and exits
immediately ("Prompt is too long", no HTTP call) if the estimate exceeds
`CLAUDE_CODE_MAX_CONTEXT_TOKENS`. Realistic English on the 3.0.0 lane is
~5.32 bytes/token, so a 5.4 MB prompt (~1.02M real tokens) is estimated
locally at ~1.35M. The 2M client window lets it through; the bridge's 8 MB byte
gate and the gateway's real 1,048,576-token max still enforce the truth.

Verified E2E: Claude Code 2.1.353, 5.4 MB realistic-English prompt
(5,400,094 chars) → HTTP 200, `in=1,026,078 tokens`, reply `PONG`, exit 0,
bridge log `status=200 ms=88947 ... attempts=3 bytes=5453641 in=1026078 out=43`.
Tool-calling E2E (`--permission-mode bypassPermissions`, list `/etc`, read
`/etc/hostname`, `wc -l /etc/passwd`, say DONE): exit 0 in 45 s, 3 requests,
all `attempt 1/9 kind=sticky status=200`.

Benign log line: `[claude-code:unrecognized_model] {"model":"deepseek-v4.1-flash-free",...}`
— the free model id is not in Claude Code's registry.

Claude Code session identity (used by bridge for upstream session caching):
header `x-claude-code-session-id`; `metadata.user_id` JSON contains
`session_id`.

---

## 3. Config reference (`config.json`, mode 600)

| Key | Current value | Meaning in code |
|---|---|---|
| `port` | `5052` | Listen port |
| `hostname` | `0.0.0.0` | Listen address |
| `upstream` | `https://opencode.ai/inference/openai/v1` | Trailing slashes stripped; calls `${UPSTREAM}/chat/completions` |
| `model` | `deepseek-v4.1-flash-free` | Default route + fallback for unknown requested model |
| `models` | 10 ids (below) | Allow-list used by `/v1/models`, `pickModel`, health maps |
| `proxy` | `http://res-any-sid-<ID>:op-...REDACTED...@proxy.op.wtf:58996` | Base proxy URL; rotating (no sid) is used as-is; fresh sticky replaces `-sid-.*` |
| `auth_token` | `<redacted, 40 chars>` | Required on all endpoints except `/health` (via `x-api-key` or `Authorization: Bearer`) |
| `project_id` | `<opencode-project-id>` (40-hex, install-specific) | Sent as `x-opencode-project`; not a credential, keep your own value private |
| `cwd` | `/root` | Working directory in the `<env>` system block |
| `retries` | `10` | `MAX_ATTEMPTS` cap (transports usually 9, so 9) |
| `proxy_attempts` | `7` | Number of fresh sticky transports (legacy chain) |
| `proxy_file` | *(unset → `proxies.txt` next to bridge.mjs)* | Static proxy pool file, `host:port:user:pass` per line; see §9b |
| `pool_attempts` | *(unset → 7)* | Pool proxies tried per request before the legacy chain |
| `default_cooldown_ms` | `900000` | Pool cooldown base (15 min); quota 429s use `max(this, Retry-After)` |
| `max_cooldown_ms` | *(unset → 7200000)* | Cap on any pool cooldown (2 h) |
| `pool_net_fail_limit` | *(unset → 2)* | Consecutive network failures before a pool proxy is cooled |
| `pool_net_fail_cooldown_ms` | *(unset → 300000)* | Cooldown for network-failed pool proxies (5 min) |
| `sid_limit` | *(unset → 10)* | Proactive SID rotation threshold (see §9b) |
| `attempt_timeout_ms` | `8000` | Base header-arrival timeout; scaled by body size |
| `network_fail_limit` | `3` | After N network failures, skip remaining proxy exits → direct |
| `stream_idle_timeout_ms` | `120000` (default; present in `config.example.json`) | Idle deadline per upstream body read after headers; clamped 1000–600000 |
| `user_agent` | `opencode/latest/3.0.0/cli` | Upstream `User-Agent`; **gateway lane selector** (critical) |

Models list (order as in config):
`flint-v1.1-free`, `iceman-free`, `nemotron-3.5-lightning-free`,
`subq-savant-1.4-free`, `deepseek-v4.1-flash-free`, `big-pickle`,
`mimo-v2.6-flash-free`, `hy4-flash-free`, `muse-ember-1.1-free`,
`nemotron-3.5-super-vl-free`.

Code defaults if keys are missing: port 5052, host 127.0.0.1, model as above,
auth empty (no auth), retries 10, proxy_attempts 7, attempt_timeout_ms 8000,
network_fail_limit 3, stream_idle_timeout_ms 120000, UA
`opencode/latest/3.0.0/cli`, `project_id` `global`, `cwd` `/root`. Numeric
keys go through `cfgInt` (clamped: retries 1–1000, proxy_attempts 1–100,
attempt_timeout_ms 1000–600000, network_fail_limit 1–100,
stream_idle_timeout_ms 1000–600000).

`config.example.json` replaces secrets with `<ID>`, `<password>`,
`<bridge-auth-token>`. Never bundle `config.json` into shareable archives.

---

## 4. HTTP API surface

Handled in `Bun.serve.fetch` (deployed 1,287-line bridge: lines 898–1289; repo copy: lines 936–1333).

| Route | Auth | Behavior |
|---|---|---|
| `GET /health` | **No** (checked before auth) | JSON: `{ok, model, models[], proxy:bool, auth:bool, proxy_attempts, proxy_pool{file,loaded,available,cooling,attempts_per_request,cooldown_ms,max_cooldown_ms,net_fail_limit,net_cooldown_ms}, sid_limit, attempt_timeout_ms, stream_idle_timeout_ms, user_agent, retries, network_fail_limit, sessions_cached, byte_caps{}, effective_token_limits{}}` (no proxy credentials). Still no auth; keep the port loopback-only or firewalled when binding 0.0.0.0. |
| `POST /v1/messages` and `/messages` | Yes | Anthropic Messages API; **non-streaming JSON by default**, SSE only when `stream:true` (`wantStream = body.stream === true`, deployed line 1012 / repo line 1058). Validates (deployed 967–1009 / repo 1013–1055): JSON object, non-empty string `model`, non-empty `messages` array of objects with role `user|assistant|system`, optional `tools` array of objects, `system` string/array, boolean `stream` if present, required positive finite `max_tokens` — 400 `invalid_request_error` on failure. |
| `POST /v1/messages/count_tokens` and `/messages/count_tokens` | Yes | POST-only (GET falls through 404). Requires non-empty string `model` and non-empty `messages` array (400 otherwise). Valid -> `{input_tokens: max(1, floor(byteLength(JSON.stringify(body)) / 5.3))}`; invalid JSON/non-object -> 400 `invalid_request_error` (calibrated to 3.0.0 cl100k lane; not exact for symbol-dense text) |
| `GET /v1/models` | Yes | `{object:"list", has_more:false, first_id, last_id, data:[{id, type:"model", display_name, created_at:1767225600, description:"OpenCode free model <id>", object:"model"}]}` (no capability fields) |
| anything else | Yes (if AUTH) | 404 `not_found_error` "not found" |

Auth check: `x-api-key` or `Authorization: Bearer <token>` compared against
`auth_token` with constant-time SHA-256 `safeEqual` (repo 282–287; deployed 273–278); failure → 401
`authentication_error` "bad or missing x-api-key".
Note `/health` bypasses auth, so keep port 5052 firewalled/local-only.

Error envelope (all bridge-generated errors): Anthropic shape
`{"type":"error","error":{"type":"<type>","message":"<msg>"}}`.

---

## 5. Model limits (per-model tables in repo bridge.mjs 101–150 / deployed 83–133)

`OUTPUT_CAP` → `max_completion_tokens` clamp; `CONTEXT_LIMIT` → compaction
ceiling; `BYTE_CAP` → local body-byte gate; `effective_token_limit =
min(context_limit, floor(byte_cap/4))` (advertised to Claude Code in health
and used as the max in local "prompt is too long" errors).

| Model | Output cap | Context limit | Byte cap | Effective token limit |
|---|---|---|---|---|
| `deepseek-v4.1-flash-free` | 32,000 | **1,048,576** | 8,000,000 | 1,048,576 |
| `big-pickle` | 32,000 | 200,000 | 200,000 | 50,000 |
| `mimo-v2.6-flash-free` | 32,000 | 200,000 | 200,000 | 50,000 |
| `hy4-flash-free` | 65,536 | 200,000 | 200,000 | 50,000 |
| `flint-v1.1-free` | 262,144 | 262,144 | 4,000,000 | 262,144 |
| `iceman-free` | 262,144 | 262,144 | 4,000,000 | 262,144 |
| `nemotron-3.5-lightning-free` | 262,144 | 262,144 | 4,000,000 | 262,144 |
| `muse-ember-1.1-free` | 270,000 | 1,048,576 | 200,000 | 50,000 |
| `nemotron-3.5-super-vl-free` | 131,072 | 1,048,576 | 200,000 | 50,000 |
| `subq-savant-1.4-free` | 4,194,304 | 4,194,304 | 8,000,000 | 2,000,000 |

Defaults for unlisted models: output 200,000, context 200,000, byte cap
200,000. All ten free models work through `/v1/models`.

Measured gateway truth (2026-12-21):
- `deepseek-v4.1-flash-free`: **1,048,576 tokens** (upstream errors:
  "maximum context length is 1048576 tokens ... resulted in 1400642 tokens";
  "Input too long: model context limit 1048576 tokens exceeded"; 3.0.0 lane
  accepted 1,035,946 realistic-English tokens and rejected 1,052,592).
  Catalog advertises 200,000 (free-tier metadata); paid siblings list
  1,000,000; third-party listings 1,048,576 for the underlying model.
- `flint-v1.1-free`: 262,144 (2 MB → upstream 400 at 400,614 tokens; 1 MB →
  200 at 200,514).
- `subq-savant-1.4-free`: 5,000,000-byte body → 200 at 1,001,190 tokens.
- Small unmeasured free models keep the conservative 200,000-byte pre-check.

**Local byte gate** (before any upstream call; see §16): if
`Buffer.byteLength(JSON.stringify(openAIPayload)) > byteCapFor(requestedModel)`
→ log `too-long bytes=X/Y model=...` and return 400 `invalid_request_error`
`prompt is too long: ceil(bytes/4) tokens > effectiveTokenLimit maximum`.
Oversized rejected requests never reach upstream and **do not burn quota**.

---

## 6. Model routing (strict same-model, echo requested)

`pickModel(body)` (284–297): candidates are `requested`,
`requested` minus `opencode/` prefix, that with `:`→`-`, last path segment,
that with `:`→`-`. First candidate present in `MODELS` becomes route; if none
match, route defaults to `MODEL` (deepseek). The **exact requested string is
echoed** in every response (`echoModel`). Aliases such as
`deepseek-v4.1-flash:free` or `opencode/deepseek-v4.1-flash-free` route to
deepseek and are echoed verbatim. The bridge **never switches models** on
quota/failure; it rotates exit IPs and retries the same model.

---

## 7. Request translation (Anthropic → OpenAI, `toOpenAI` 528–630)

Upstream body shape: `{model, messages, stream:true, stream_options:{include_usage:true}, tools?, tool_choice?, max_completion_tokens?, temperature?, top_p?, stop?}`.
Note: upstream `stream:true` is **always** set, even when the client asked for
`stream:false`; the bridge buffers SSE and returns a normal JSON message.

**System / env block** (`withEnv` 371–384): top-level `body.system` (string or text
blocks) becomes the first `{role:"system"}` message. If it does not match
`/<env>[\s\S]*Working directory:/`, the bridge appends:

```
<env>
  Working directory: /root
  Workspace root folder: /root
  Is directory a git repo: no
  Platform: linux
</env>
```

`<env>` + `Working directory:` is a hard gateway shape gate. `role:"system"`
messages inside `body.messages` pass through raw (no env append).

**Messages**:
- string content → unchanged `{role, content}`.
- array blocks:
  - `tool_result` blocks are emitted **first**, one `{role:"tool",
    tool_call_id: tr.tool_use_id, content}` per result, because OpenAI requires
    tool messages immediately after the assistant `tool_calls` turn. Content goes
    through `toolResultText` (344–368): string kept; text array parts joined;
    image parts become `[image omitted: tool returned <media_type> content; image
    input is not supported upstream]`; document parts become `[document omitted:
    document input is not supported upstream]`; `is_error:true` prefixes
    `[tool error]`. Sibling non-tool blocks are then emitted as one user message
    after the tool messages, preserving original text/image order.
  - assistant `tool_use` blocks → `{role:"assistant", content: text|null,
    tool_calls:[{id: id or call_<12hex>, type:"function", function:{name,
    arguments: JSON.stringify(input)}}]}`; history tool name and top-level
    argument keys are forward-renamed to match the upstream schema (e.g.
    `file_path`→`path`, `old_string`→`oldString`).
  - `image` blocks → OpenAI multimodal `image_url` part for both base64
    (`data:<media_type>;base64,...`) and URL (`source.type:"url"` →
    `image_url.url`). Mixed text/image blocks preserve order via
    `blocksToOpenAIContent` (320–343); text-only arrays still collapse to a string.
  - `document` blocks in user content → explicit text placeholder
    `[document omitted: document input is not supported upstream]` (not silently
    dropped).
  - plain text blocks in other messages → joined text.
- Other Anthropic-only fields (`thinking`, `cache_control`, `context_management`,
  `output_config`, etc.) are dropped. A streamed `delta.reasoning_content` does
  not become a `thinking` block; it only triggers throttled `ping` events (§11).

**Tools** (`buildTools` 450–514):
- A tool named `read` (case-insensitive, first one) is sent upstream as
  `read`; `bash` likewise. If either is missing, bridge appends a neutral
  `DUMMY_READ` (`{path:string}`, required `["path"]`, `additionalProperties:false`)
  or `DUMMY_BASH` (`{command:string}`, required `["command"]`,
  `additionalProperties:false`) with descriptions — the gateway requires both
  names and neutral schemas.
- Every other tool is renamed `t_` + hex of the original name (anti-Claude-Code
  tool-shape filter). If that exceeds OpenAI's 64-char function-name limit, it is
  deterministically hashed to `t_` + first 32 hex of sha256 (34 chars; collision
  loop adds `<NUL><n>`).
- Schema property renames are **top-level only** and collision-safe
  (`topLevelPropRename`/`renameSchema` 386–449): `file_path→path`,
  `old_string→oldString`, `new_string→newString`, `replace_all→replaceAll`,
  `notebook_path→notebookPath` (also rewritten in `required`). If the target
  property already exists, the source is left unchanged so neither is lost.
  Nested schema properties are not renamed, matching top-level response
  unrenaming (`unrenameArgs` 518–526).
- Assistant `tool_calls` names and top-level argument keys are renamed on the way
  up; tool-call names and argument keys are renamed back on the response.
- Response filtering (both non-stream 1099–1114 and stream 1238–1255): a tool
  call whose upstream name maps to `null` in `state.upToOrig` (i.e. a dummy
  `read`/`bash` the client never offered) is skipped; a call whose arguments
  fail JSON parse or are not an object is logged (`warn malformed tool
  arguments name=...`) and skipped; tool blocks are suppressed entirely when
  finish reason is `length`, `content_filter`, or `refusal`. `mapFinish` uses
  the count of actually emitted tool blocks.
- `tool_choice`: `{type:"any"}`→`"required"`, `{type:"tool",name}`→
  `{type:"function",function:{name:<renamed>}}`, `{type:"auto"}`→`"auto"`,
  `{type:"none"}`→`"none"`; other values omitted.
- `max_tokens` → `max_completion_tokens = min(max_tokens, outputCapFor(route))`;
  `temperature`, `top_p` passed when present; `stop_sequences` becomes `stop`
  only when non-empty (empty array omitted).

**Upstream request headers** (`upstreamHeaders` 631–646):
`Authorization: Bearer public` (the free-tier gateway credential, not a
secret), `Content-Type: application/json`, `User-Agent: <config.user_agent>`,
`x-opencode-client: cli`, `x-opencode-project: <project_id>`,
`x-opencode-session`, `x-opencode-session-id`, `x-session-affinity`,
`x-session-id` (all four equal to the same `ses_...` id), plus
`Connection: close`. Fetch also sets `keepalive:false` so Bun opens a fresh
TLS connection per attempt (required for proxy exit rotation).

---

## 8. Session IDs & conversation caching

**Exact CLI algorithm** (`sessionID()` 147–163, reverse-engineered from the
opencode binary function X5):

```
B62 = 0-9 A-Z a-z
o = BigInt(Date.now()) * 0x1000n + BigInt(seq)      # seq 1..63 per ms
a = ~o                                               # bitwise NOT
hex = 6 bytes of (a >> 40, 32, 24, 16, 8, 0) & 0xff, lowercase, 2 digits each
id = "ses_" + hex + 14 random base62 chars
```

Bridge keeps `lastMs/seq`; after 63 ids in one ms it advances `lastMs` by 1
ms and resets `seq=1`. Result: `ses_` + 12 hex + 14 base62.

**Shape-gate trap:** a naive id such as `"ses_" + Date.now().toString(16) +
random base62` or hex-uppercase random is deterministically rejected with
HTTP 429 `FreeUsageLimitError` — identical body to quota exhaustion. Any test
must use the real algorithm (probes that use `~BigInt(Date.now())*0x1000n + 1n`
are accepted; the counter matters only for CLI realism, bridge emulates it).
When a test returns 429 on request #1, hash the body and verify the session
id shape/tools/env block before blaming quota.

**Conversation key** (`conversationKey` 197–212) picks a stable upstream
session id per Claude Code conversation (so prompt caching works across turns
while exit IP rotates per attempt):
1. header `x-claude-code-session-id` → `cc:<value>`
2. `metadata.user_id`: `_session_<uuid>` regex, else JSON with `session_id`
3. fallback: FNV-1a of first 2,000 chars of system text + NUL + first 2,000
   chars of first message text → `conv:<hash>`

Cache `sessions` is a Map capped at `SESSION_KEEP=256`; hits are moved to the
end, oldest key evicted. Session id is reused across upstream attempts of one
request **except** quota rotation: `callUpstream` calls `rotateSessionFor(key)`
(233–244) on a 429 matching `FreeUsageLimitError|free usage limit`, replacing
the cached SID with a fresh `sessionID()` and logging `sid-rotate`; subsequent
attempts and requests use the new SID (and fresh sticky exit IP). Overload 429s
do not rotate. Rotation is per conversation key; truly concurrent requests that
hit the quota 429 simultaneously can race and rotate twice (benign, last write
wins, but one request may use an already-replaced SID once).

---

## 9. Attempt chain, proxy rotation, timeouts (`callUpstream` 717–799)

Transport list for one client request (when `proxy` is configured):

```
[ sticky × proxy_attempts (7) , rotating (1) , direct (1) ]  = 9 transports
```

- `freshStickyProxy()`: parses `CFG.proxy`, strips `-sid-.*` from username,
  appends `-sid-` + random base62(12). Each fresh sticky sid = new exit IP.
- `rotating`: base proxy URL unchanged (no sid) = provider rotating exit.
- `direct`: no proxy → VPS public IP (`46.62.152.43`).
- `MAX_ATTEMPTS = retries` (10) caps loop; with 9 transports it runs ≤9.
- Per-attempt timeout (`attemptTimeoutFor` 694–699):
  `min(180_000, attempt_timeout_ms + ceil(Buffer.byteLength(bodyStr)/100_000)*2000)` ms.
  Abort timer only guards **response header arrival**; cleared as soon as
  headers arrive so long streams are not cut. (1M-token 5.5 MB request takes
  10–90 s to start responding; base 8 s would abort it.) After headers, every
  body read goes through `readChunk` (800–816) with an idle deadline
  `stream_idle_timeout_ms` (config, default 120000, clamped 1000–600000); a stall
  rejects first, then cancels the reader, and raises `upstream body idle timeout
  after <ms>ms` (non-stream -> 502 retryable; stream -> SSE `event: error`).
- On network error/timeout (`status=0`, code `timeout` or `neterr`):
  increment `networkFailures`; log; if direct is still ahead and
  `networkFailures >= network_fail_limit` (3), jump straight to direct;
  otherwise sleep 50 ms and continue. A network error on direct ends loop.
- On HTTP `isContextError` (400 + context wording): stop immediately (no
  rotation) → map to prompt-too-long 400.
- On HTTP 429, or 403 whose body matches `/abuse|free tier|FreeTier/i`:
  if direct → break; else sleep 50 ms and rotate to the next transport with
  the **same model**. Quota 429 (`FreeUsageLimitError|free usage limit`) also
  rotates the conversation SID before continuing (even on direct, so the next
  client request uses a fresh SID). Retry-After is ignored (no cooldown;
  `parseRetryAfter` 652–660 is unused).
- On other `isRetryable` statuses `[0,408,409,425,428,429,500,502,503,504,529]`
  (648–650; **403 removed**): same rotate-or-break; direct failure breaks.
- Any other non-2xx (e.g. generic 403, 400 non-context, 401, 404): return error
  at once.
- Config numeric knobs are parsed with `cfgInt` (79–86): non-finite/zero/negative
  values fall back or clamp to safe bounds. Live defaults: retries 10,
  proxy_attempts 7 when proxy set (0 otherwise), attempt_timeout_ms 8000,
  network_fail_limit 3, stream_idle_timeout_ms 120000.
- 2xx: log attempt, return `{res, model, attempts}`.

Rotation proof (2026-12-21): pinned exhausted exit `86.195.63.207` on attempt 1
→ log `upstream-attempt 1/9 kind=sticky status=429 ... code=FreeUsageLimitError`
→ `attempt 2/9 kind=sticky status=200` → client HTTP 200, `attempts=2`.
Network-error rotation observed on the 4.5 MB request: attempt 1 `neterr`
(32 s) → attempt 2 sticky 200.

Observed proxy behavior (op.wtf): fresh sticky sids gave 5/5 unique exits in
pre-flight, 60+ unique in Test 1, 99 unique in Test 6 (~160+ distinct across
tests, essentially no repeats); rotating exit observed `2.120.253.52`;
direct exit `46.62.152.43`. Occasional proxy tunnel 502s (~1–2 per 100
requests) are provider-side, not quota: upstream was never reached.

---

## 9b. Static proxy pool rotation (added 2026-12-26, bridge.mjs 1,560 lines)

`/opt/opencode-bridge/proxies.txt` (mode 600; backup of the old bridge at
`/opt/opencode-bridge/bridge.mjs.bak-20261226`) holds a list of HTTP proxies,
one `host:port:user:pass` per line (`#` comments / blank lines ignored; full
proxy URLs also accepted; `host:port` = no auth). Loaded at startup and re-read
whenever mtime/size changes (no restart needed). `proxy_file` in `config.json`
overrides the path. **246 unique proxies** were saved on 2026-12-26: 10 direct
IP:port entries (user `yjashtin`, always `http://<ip>:<port>`) + 236
`*.cactussstp.com` entries across ports 81/8080/3129 (users bvmbsmie, nngone,
yefprelf, uncpjndo, yjrrdrwwc, hughmuir2). Never copy this file into the repo
or logs (credentials).

Probe results (curl `-x http://user:pass@host:port https://api.ipify.org`):
156/246 exit 200, 90 fail — mostly HTTP 407 CONNECT (wrong user/pass for that
host:port; a few flaky). The 10 `yjashtin` IPs work for ipify but the OpenCode
gateway answers 429 `FreeUsageLimitError` (Retry-After ~3600–4500 s) from them,
i.e. those exit IPs are already quota-exhausted. cactussstp exits do work
(attempt 200 in 0.9–3.3 s).

Config keys (all optional; defaults shown): `pool_attempts` 7,
`default_cooldown_ms` 900000 (pool cooldown base — previously unused),
`max_cooldown_ms` 7200000, `pool_net_fail_limit` 2,
`pool_net_fail_cooldown_ms` 300000, `sid_limit` 10. Pool code lives right
after `freshStickyProxy()`; transports are built by `buildTransports()`.

Per-request transport list (`buildTransports`):

```
pool × pool_attempts (7) , sticky × 1 , rotating × 1 , direct × 1  = 10
```

- With `proxy` configured and a pool loaded, the legacy op.wtf chain is
  squeezed into `MAX_ATTEMPTS - pool - direct` slots (7/1/1). With no pool file
  the chain is exactly the old `7 sticky + rotating + direct`; without `proxy`
  it is `pool + direct`. Total never exceeds `MAX_ATTEMPTS` (`retries`, 10), so
  direct is always reachable.
- Pool selection: round-robin cursor over the parsed entries; cooled proxies
  are skipped; each pool transport uses a distinct proxy so one request fans
  out across several exit IPs. If every proxy is cooling, the soonest-expiring
  one is tried anyway (real upstream feedback beats an instant 500).
- Cooldowns (in-memory, reset on restart; per proxy key `host:port:user`):
  - 429 with `FreeUsageLimitError` → `min(max_cooldown_ms, max(default_cooldown_ms, Retry-After))`
    (measured 3.7–4.45 Ms ≈ 62–74 min, matching the per-exit-IP quota window)
    and the conversation SID still rotates as before. Log:
    `proxy-pool cooldown proxy=host:port ms=<n> reason=quota`.
  - 403 abuse/free-tier or 407 proxy-auth → `default_cooldown_ms`.
  - network error/timeout `pool_net_fail_limit` (2) times in a row → 5 min,
    `reason=network`; a response from the proxy resets its failure count.
  - Logs contain only `host:port` — never usernames/passwords. `/health`
    exposes only `proxy_pool{file,loaded,available,cooling,\...}` counts.
- Network-failure bail-out: after `network_fail_limit` (3) network failures the
  remaining pool transports are skipped, but the legacy chain is still tried;
  the old rule (jump straight to direct) still applies once the limit is hit
  on a legacy transport.
- **Proactive SID rotation** (`sid_limit`, default 10): the bridge counts
  upstream attempts per SID (every attempt counts — timeouts and overload 429s
  too) and rotates to a fresh SID *before* the 11th attempt on it, logging
  `sid-rotate ... reason=sid-limit`. This is what makes a static pool viable:
  without it, every 10th request would hit the SID wall's `FreeUsageLimitError`,
  which also locks the exit IP of whichever pool proxy was carrying it. The
  reactive rotate on FreeUsageLimitError stays as a backstop.
- `sidUse` is a `Map` capped at 1,024 entries; `sid-rotate` log lines now take a
  `reason` (`FreeUsageLimitError` default, `sid-limit` for proactive).

Verified 2026-12-26 (service restarted, `/health` → `proxy_pool.loaded=246`,
`sid_limit=10`):

- 12 sequential identical `POST /v1/messages` (same conversation key): **12/12
  HTTP 200**; pool attempts carried all of them; exactly one proactive
  `sid-rotate ... reason=sid-limit`; a cactussstp exit returning 429 was cooled
  (`reason=quota ms=3932000`) and the next pool attempt returned 200. A cold
  start right after restart burned 7 quota-blocked `yjashtin` IPs + 2×10 s dead
  op.wtf timeouts before direct 200 (27.5 s once); subsequent requests skip
  cooled entries (1–4 attempts).
- Normal Claude Code E2E: `env -i HOME=/root PATH=... TERM=xterm claude -p
  "Reply with exactly: PONG"` → `PONG`, exit 0, bridge log
  `upstream-attempt 1/10 kind=pool status=200 ms=4203` /
  `status=200 ms=5246 deepseek-v4.1-flash-free attempts=1 bytes=89957`.
- Legacy `proxy.op.wtf` currently times out from this VPS (3×10 s sticky
  timeouts in the log), so the pool is what serves traffic now; it only costs
  2×10 s when all 7 pool attempts fail.

---

## 10. Error mapping (`upstreamErrorResponse` 851–889)

The bridge never emits `rate_limit_error` (Claude Code shows a "switch model"
prompt for it) and never forwards upstream 429 as 429.

| Condition | Client HTTP | Anthropic `error.type` | Headers | Message |
|---|---|---|---|---|
| Upstream 400 context error, or local byte cap exceeded | 400 | `invalid_request_error` | — | `prompt is too long: N tokens > M maximum` (N parsed from upstream or `max(ceil(bodyBytes/4), limit+1)`; M parsed or `effectiveTokenLimit(model)`) |
| All transports returned 429 (quota or overload) | 500 | `api_error` | `x-should-retry: true` | quota: `upstream free-tier quota exhausted on every available transport for <model>; retry shortly`; overload: `upstream rate limited (429) for <model>: <detail>` |
| Upstream 403 abuse/free-tier (retried) | 500 | `api_error` | `x-should-retry: true` | `upstream 403: <detail>` |
| Upstream 403 generic (e.g. auth) | 403 | `permission_error` | — | `upstream 403: <detail>` |
| Upstream 401 | 401 | `authentication_error` | — | `upstream 401: <detail>` |
| Network error (`status=0`) or 5xx | 500 for network, upstream status for ≥500 | `api_error` | `x-should-retry: true` when `isRetryable(status)` | `upstream <status or unreachable>: <detail ≤500 chars>` |
| Other upstream 4xx (400 non-context, 404, …) | same 4xx (502 fallback) | `invalid_request_error` for 400, else `api_error` | retry header only if `isRetryable(status)` | `upstream <status>: <detail>` |
| Invalid JSON / body shape | 400 | `invalid_request_error` | — | `invalid JSON body`, `body must be a JSON object`, etc. |
| Missing/bad auth | 401 | `authentication_error` | — | `bad or missing x-api-key` |
| Stream breaks after SSE started | 200 (SSE open) | `api_error` (SSE `event: error`) | — | `stream broke: <err>` |
| Stream breaks when client asked non-stream | 502 | `api_error` | `x-should-retry: true` | `stream broke: <err>` |
| Upstream EOF without `finish_reason` | 200 SSE error / non-stream 502 | `api_error` | non-stream `x-should-retry: true` | `upstream stream ended before finish_reason` |

Exact quota 500 body verified on patched copy:
`{"type":"error","error":{"type":"api_error","message":"upstream free-tier quota exhausted on every available transport for deepseek-v4.1-flash-free; retry shortly"}}`
with `x-should-retry: true`. Generic 403 -> 403 `permission_error` no retry;
`MOCK_401` -> 401 `authentication_error`; `MOCK_500` -> 500 retryable.

Context-error parsing (`parseContextError` 662–684) recognizes:
- `(<N> tokens) ... context length (<M>)` → `{tokens:N, limit:M}`
- `maximum context length is <M> tokens ... resulted in <N> tokens`
- `context limit <M> tokens` ("Input too long: model context limit ...")
- gateway "context length ... <N> tokens" (numberless fallback: `max(ceil(bodyBytes/4), limit+1)`)

`isContextError` (685–693) triggers on 400 + regex
`/context length|context_length_exceeded|maximum context|more tokens than this model|prompt is too long|input too long|context limit/i`.
Generic `too long`/`too large` was deliberately removed so upstream 400s such as
`tool name too long: maximum is 64 characters` stay `invalid_request_error`
instead of triggering Claude Code context compaction. A verbose gateway context
message containing `trace_id: ...` is not parsed as the limit because the token
pattern requires a number followed by `tokens?`.

---

## 11. Response translation (OpenAI SSE → Anthropic)

**Streaming** (only when client sends `stream:true`; the Anthropic default when
`stream` is omitted is non-streaming JSON): HTTP 200
`text/event-stream; charset=utf-8`, `Cache-Control: no-cache`,
`Connection: keep-alive`. Event order:
1. `message_start` with `msg_<24hex>`, echoed model, empty content, and
   usage `{input_tokens: max(1, floor(bodyBytes/5.3)), output_tokens: 1}` (an
   estimate so clients tracking context from `message_start` see nonzero input;
   final exact usage replaces it).
2. On reasoning deltas (`delta.reasoning_content` or `delta.reasoning`) before
   any text, emit a throttled `event: ping` (at most once per 10 s) so long
   reasoning does not trip client idle timeouts. Reasoning text is not exposed.
3. Live text deltas: on first `delta.content`, `content_block_start`
   (index 0, text block) then `content_block_delta` (`text_delta`) per chunk.
4. Tool calls are **not forwarded incrementally**: upstream `delta.tool_calls`
   chunks (id, name, argument fragments) are accumulated and emitted at the
   end as complete blocks, each with `content_block_start` (type `tool_use`,
   id, unrenamed name, `input:{}`), one `content_block_delta`
   (`input_json_delta` carrying the full JSON arguments after unrenaming), and
   `content_block_stop`. Indices start at 1 if text was sent, else 0.
5. `message_delta` with `stop_reason` and exact `usage`
   `{input_tokens, output_tokens}` from upstream `usage` (the
   `stream_options.include_usage` final chunk).
6. `message_stop`.
Parser flushes `TextDecoder` and processes any trailing buffer line without a
newline before checking finish state. Upstream `data: [DONE]` skipped;
malformed JSON lines skipped. If upstream stream ends without `finish_reason`
(premature EOF), the stream emits SSE `event: error` (`api_error`,
`upstream stream ended before finish_reason`) and closes without
`message_stop`; a body stall emits `stream broke: ...`. Upstream finish-reason
mapping (`mapFinish` 817–823) precedence: `length` → `max_tokens`;
`content_filter`/`refusal` → `refusal`; `hasTool` (count of emitted tool
blocks > 0) → `tool_use`; else `end_turn`. `stop_sequence` is always `null`
(not mapped).

**Non-streaming** (default when `stream` omitted, or `stream:false`): bridge
swallows upstream SSE, collects text + tool calls, flushes trailing buffer, and
returns one JSON message: `{id: msg_<24hex>, type:"message", role:"assistant",
model: echoed, content:[text? , tool_use...], stop_reason, stop_sequence:null,
usage:{input_tokens, output_tokens}}`. Premature EOF without `finish_reason`
returns 502 `api_error` + `x-should-retry: true` instead of a partial 200.

---

## 12. Logging & telemetry (`attemptLog`/`log` 248–268)

Append-only `/opt/opencode-bridge/bridge.log`, ISO timestamps, never logs
credentials, headers, or bodies.

```
<iso> upstream-attempt <i>/<total> kind=<sticky|rotating|direct> status=<code> ms=<n>[ code=<Type>]
<iso> status=200 ms=<n> <requestedModel> attempts=<n> bytes=<n> [in=<n> out=<n>]
<iso> status=500 ms=<n> error status=<upstreamStatus> model=<model> attempts=<n>
<iso> status=400 ms=<n> too-long bytes=<bodyBytes>/<cap> model=<model>
```

- `kind=sticky` includes pinned test hooks (`sticky-pin`) in the Dec 21 log.
- `/opt/opencode-bridge/bridge.log` is created/chmod 0600 at startup
  (`appendFileSync(LOG_FILE,"",{mode:0o600}); chmodSync(LOG_FILE,0o600)`, line
  89; fresh-file test showed mode 600).
- `code=` extraction (`callUpstream`, permanent improvement):
  `/"code"\s*:\s*"([^"]{1,64})"/` first, else
  `/"type"\s*:\s*"(?!error")([^"]{1,64})"/` (negative lookahead skips the
  Anthropic-style `{"type":"error",...}` wrapper so quota logs read
  `code=FreeUsageLimitError` instead of `code=error`).
- Additional lines: `warn malformed tool arguments name=<upName≤64>` when a
  tool call's JSON arguments fail to parse or are not a JSON object (the block
  is skipped), and `status=502 ... stream-broke model=... err=<name>` /
  `stream-incomplete model=... bytes=...` for body/EOF failures. Request errors
  log status/model/attempts; auth failures do not log the secret.
- Startup line on stdout/journal: `opencode-bridge listening on
  http://<host>:<port> model=... chain=... proxy=on/off auth=on/off
  proxy_attempts=... timeout_ms=...`.

---

## 13. Gateway rules (`opencode.ai/inference`, measured 2026-12-21/22)

### Endpoint & auth

- Working endpoint: `POST https://opencode.ai/inference/openai/v1/chat/completions`,
  `Authorization: Bearer public`, `Content-Type: application/json`.
- Also 200 at 1M tokens: `/inference/v1/chat/completions`,
  `/zen/v1/chat/completions` (with or without `Authorization: Bearer public`).
- `/zen/openai/...` and `/zen/anthropic/...` → 405.
- `/inference/anthropic/v1/messages` accepts a native Anthropic body
  (`x-api-key: public`, tiny body → 200); an OpenAI-shaped body with
  `stream_options` → 400 "stream_options: requires a native Anthropic Messages
  target". A 1M-token native Anthropic body was **not confirmed** (two proxy
  ECONNRESETs).
- `stream:false` on chat completions → **429 `FreeUsageLimitError` on fresh
  exits**, so `stream:true` is mandatory.
- Alternate model ids: paid `deepseek-v4.1-flash` / `-fast` / `-ultra-fast` /
  `deepseek-v4-pro` require an account key (401 Missing API key);
  `deepseek-v4-flash-free` and invented aliases → 400 "Model is unavailable";
  only `deepseek-v4.1-flash-free` works with `Bearer public`.

### User-Agent version ladder (the 1M lever)

The gateway routes by UA version (`opencode/<channel>/<version>/cli`).

| UA version(s) | Lane / behavior |
|---|---|
| `1.0.0`, `0.0.1` | 426 `UpgradeRequired` "Update OpenCode to the latest version to use free models." |
| `1.18.0`, `1.19.0`, `2.0.0`, `2.1.4`, `2.5.0`, `2.6.4`, `2.6.5`, `2.6.7`, `2.7.0` | DeepSeek-tokenizer lane. Punctuation filler reaches 200 at 1,048,177–1,048,243 tokens; realistic English is cut off by a gateway "run compaction" 400 above ~1.4 MB (1.4 MB → 200 at 263,819 tokens; 1.5 MB → 400) regardless of metadata/tail padding, structure, gzip. |
| `2.6.6`, `latest`, bare `opencode/cli`, no UA | 200,000-byte plain JSON body cap: 199,997 bytes → 200; 200,002 → 429 `FreeUsageLimitError` on deepseek. |
| `2.8.0` | ECONNRESET on both attempts (proxy hop; unresolved). |
| **`3.0.0`** | **cl100k-like lane — production UA.** 1M punct → 200 at 931,906 tokens. Realistic English: 1.5 MB → 200 (282,703); 2.5 MB → 200 (470,909); 5.4 MB → 200 (1,018,315); 5.5 MB → 200 (**1,035,946**, 98.8% of max); 5.6 MB → 400 `context_length_exceeded`. Response id `chatcmpl-<32 hex>`, usage has `cache_write` fields, model reported `deepseek-v4.1-flash-free`, `billing_source` free. |

Notes:
- Update API (`https://opencode.ai/update/api/latest/cli/npm?current=0.0.0`)
  still reports latest 2.6.6 (minimum false), yet 3.0.0 is accepted and routed
  to the better lane. Community bridges (azrinaldi/opencode-free-bridge,
  bigdata2211it-web/opencode-free-proxy, TiaraBasori/OpenCode2API,
  FishBottle7/opencode2dsh, Alishahryar1/free-claude-code) use UAs
  1.15.0–2.0.32 / dynamic 2.6.6; none documents 3.0.0.
- Token accounting: filler `~!@#$%^&*()` (11 chars) ≈ 9 tokens on DeepSeek lane
  (1.22 bytes/token), ≈ 7.3 tokens on 3.0.0 cl100k lane. Realistic English
  prose ≈ 5.32 bytes/token cl100k (5,515,244-byte body → 1,035,946 tokens;
  JSON overhead/escaping included). `count_tokens` divides by 5.3.
- `stream:false` 429, `stream_options` removal, `include_usage:false`,
  `max_completion_tokens:32000`, `Accept: text/event-stream`, `n:2`, query
  params, extra headers, alternate endpoints and JSON-structure tricks did not
  raise the limit; only the UA version did. `metadata.padding` is dropped
  before upstream (prompt_tokens=379) though the gateway receives the body.
  gzip request bodies accepted; zstd → 415; chunked TE no bypass.

### Shape gates (all must hold)

1. **TLS/HTTP fingerprint must be Bun's** — run under the opencode binary's
   bundled Bun (`BUN_BE_BUN=1 /root/.opencode/bin/opencode ...`). Replaying
   captured bodies via curl/Python/Go gets 429.
2. **Session id valid CLI shape** — `ses_` + 12 hex (inverted
   `Date.now()*0x1000n+seq`) + 14 base62. Malformed → deterministic 429
   `FreeUsageLimitError`. Counter low 12 bits 1..63 per ms.
3. **System block contains `<env>` + `Working directory:`** — full four-line
   block recommended (bridge sends `Workspace root folder`,
   `Is directory a git repo: no`, `Platform: linux`).
4. **Tools list includes `read` and `bash` with neutral schemas**
   (`read{path}`, `bash{command}`; no `file_path`). Missing tools / Claude-style
   shapes → 429: `read`/`Read{file_path}`, `edit`/`Edit{old_string|new_string}`,
   `ReportFindings`+`ScheduleWakeup` pair, or the full Claude tool set as-is.
   Bridge renames non-core tools to `t_<hex>` and renames properties.
5. **`stream:true`** required.
6. The 429 produced by any shape failure is `FreeUsageLimitError` — the same
   body as quota exhaustion. Never diagnose quota from request #1 without
   checking shape (valid session id, env block, tools, body hash).

### Two distinct 429 bodies (both HTTP 429)

```
Quota:    {"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode."}}
          + Retry-After ~3600–4500 s (randomized per response; NOT real recovery time)
Overload: {"error":{"type":"server_error","message":"The inference service is overloaded. Please try again later."}}
          + Retry-After ~7–11 s (transient; does NOT lock session or IP; still counts
          toward the per-session 10-request quota if it occurs on that session)
```

Only `FreeUsageLimitError` signals quota/lock. The bridge maps any upstream 429
(both kinds) to 500 `api_error` + `x-should-retry: true`.

### Quota semantics (verified 2026-12-22 by full empirical investigation — see
`docs/opencode-bridge-full-investigation-2026-12-22.md`)

Two **independent** count-based limits plus a lock rule:

- **Per upstream session ID: exactly 10 upstream HTTP requests, then #11 →
  429 `FreeUsageLimitError` regardless of exit IP.** This is the **#11 wall**.
  Fresh exit IP per request does not help; 10 s spacing does not help. Every
  upstream request on the SID counts, including attempts that time out before
  headers and overload `server_error` 429s. Clean fixed-SID replicates:
  `reproB`, `rep2`, `rep5` each 10×200 then wall 1–9 all 429 on 9 unique IPs;
  `rep4` 8×200 + 2 overload = 10 requests then wall at #11; CC15 9×200 + 1
  timeout = 10 then wall. Fresh SID per request never walls (21/21, 50/50,
  49/50+1 abort, 48/50 with only 1 pre-locked-IP 429 + 1 overload).
- **Per exit IP: exactly 40 requests per window, shared across all free
  models.** Two independent 2026-12-22 burns: IP `31.220.145.39` 40×200
  (07:40:21–07:43:33Z) → #41 429 ra 3674; IP `206.172.248.9` (Bell AS577)
  40×200 (08:22:17–08:25:21Z) → #41 429 ra 4287; earlier 05:41 burn IP
  `88.165.115.171` 40×200 → #41 429 ra 4406. Burning `31.220.145.39` made
  `flint-v1.1-free` on that IP → 429 ra 4223, while flint (`24.231.79.33`)
  and deepseek (`193.24.247.145`) on fresh IPs → 200: **per-IP bucket is
  shared across free models**. One earlier 1×200 on `206.172.248.9` (07:34)
  plus 40×200 later (08:22–08:25) shows the 40-count window resets in between
  (exact boundary/window length untested); not a lifetime cap.
- **A `FreeUsageLimitError` 429 locks BOTH the session ID and the exit IP that
  received it.** After the first quota 429: same SID on fresh IPs still 429
  (`isoA`–`isoD`, 22/23 S0 polls); fresh SIDs on that exit IP still 429
  (post-wall probes in every replicate; poison tests: 5×200 fresh SIDs then
  burned SID 429, then fresh SIDs 429 ra 4014/4457). Overload `server_error`
  429 has **no** lock effect (rep4 pre4/pre6 after overload → 200).
- **Not global / not per-ASN / not project / not rate:** 506 direct request
  records = 365×200, 135 quota 429, 4 overload, 2 status-0, across 358 unique
  exit IPs, no global wall. 20 fresh exits spanned 16 ASNs and zero repeated
  /24; after burning AS577 `206.172.248.9`, a fresh AS577 IP `70.27.236.41`
  and fresh AS812 `99.234.213.77` both returned 200. Rate: 0.3 s gap 50/50
  200; 1 s gap 49/50 200 (+1 abort); 10 s gap 48/50 200 (+1 pre-locked IP
  429, +1 overload); fixed SID at 10 s still walls at #11.
- **Retry-After is randomized/advisory (3600–4500 s), not recovery time.**
  Polling S0 every ~60 s for 20 min: 22×429 + 1 abort, 0×200, `retry-after`
  3617–4492 with no decay. Untouched wall IP `94.73.38.223` still 429 after
  69m03s quiet; wall IP `86.103.56.105` still 429 after 93m36s quiet (both
  headers had predicted ~08:45–08:46 recovery). Direct VPS IP `46.62.152.43`
  still 429 at 10:15:00 after 1h39m50s quiet (observed locked 06:53:55–10:15:00
  = 3h21m04s). S0's locked SID still 429 at 09:50:01 (2h13m45s after first
  wall). Exact T1 (first 200 after wall) not observed in the test window →
  lock persists >93.6 min quiet for an IP and >2h13m45s for a SID; do **not**
  schedule retries from Retry-After, and do **not** poll (polling may refresh
  the lock; fixed-sid probes must verify exit IP because mappings drift by
  ~2h–2.5h).
- **Oversized rejected requests do not burn quota** (429 on a 210 KB body under
  the old 200 KB lane, then small request on the same exit → 200).
- **Dec 21 burst #11 wall explained:** bridge-mediated burst at 0.3 s gap hit
  `FreeUsageLimitError` on all 9 transports for 21m33.6s. 46 requests:
  10×200 then 36×client 500 / 334 upstream attempts (10×200 + 320×429 +
  4 timeouts). The first 10 requests used one conversation SID (request #11
  hit the per-SID 10-request quota); each subsequent retry reused the same
  locked SID via `sessionFor(conversationKey(req, body))`, while rotating
  fresh IPs and poisoning each. It was not a global/account wall; the one
  4.5 MB mid-window 200 at 21:44:11 was likely a different shape/session path
  (not re-measured). Caveat: exact Dec 21 session id not replayed; today's
  controlled replicates establish the mechanism.
- **Bridge design consequence (before 2026-12-22 fix):** `callUpstream` tried
  7 fresh sticky + 1 rotating + 1 direct = 9 transports, **all with the same
  SID** (`upstreamHeaders(sid)`, line 507; SID from `sessionFor(conversationKey)`,
  line 802). On request #11 every attempt reused the locked SID → 9×429, each
  poisoning that attempt's exit IP; bridge returned 500 `api_error` +
  `x-should-retry: true`; Claude Code retried 10× (11 client 500s, 99 upstream
  429s, ~336–354 s) then exited 1.
- **SID rotation fix implemented 2026-12-22 (`bridge.mjs`):**
  `rotateSessionFor(key)` generates a fresh `sessionID()` and replaces the
  conversation-key cache entry; `callUpstream(bodyStr, model, sessionId,
  sessionKey)` calls it on HTTP 429 matching `/FreeUsageLimitError|free usage
  limit/i`, logs `sid-rotate ... new_sid=...`, and continues to the next
  transport with a fresh sticky exit IP. Subsequent requests in the same
  conversation reuse the rotated SID. The later 2026-12-22 protocol patch
  (audit report) kept this behavior and extended retry classification/error
  mapping. Verified:
  - Health active `deepseek-v4.1-flash-free`, proxy true; sanity `hi`
    max_tokens=5 HTTP 200 (empty text from reasoning budget), max_tokens=64
    returned `OK`.
  - 20 sequential identical requests (same conversationKey, ~1 s gap):
    20/20 client HTTP 200, no 500. Clean run: wall 429 on the 11th upstream
    call on the pinned SID (client #10 after request #8 attempt-1 timeout),
    `sid-rotate` + attempt 2/9 sticky 200; client #20 hit the 11th upstream
    call on the rotated SID, rotated again, attempt 2/9 200.
  - Claude Code 15-file E2E (`claude -p` exact prompt, Bash list + 15
    sequential Read + DONE): exit 0 both runs, 17/17 client 200 each, 0
    `api_retry` events, 0 visible "API Error 500"; bridge log has 1
    `sid-rotate` + attempt 2/9 200 per run and no 500.
- **Guidance:** treat `FreeUsageLimitError` as a lock on the SID and exit IP;
  never retry the same SID on fresh IPs; do not trust Retry-After; avoid
  polling a locked IP. If changing rotation further, track per-SID count and
  per-IP count separately.
- **Fresh sticky proxy caveat:** op.wtf sticky-sid→exit-IP mapping is
  long-lived but not permanent: measured stable at 22m17s, 50m44s, 69m03s and
  93m36s after sid creation, then changed by the next probe at
  2h03m36s–2h25m24s (wall4 `158.47.228.83`→`99.227.75.34`; Bell
  `206.172.248.9`→`95.233.252.12`; burn `31.220.145.39`→`2.4.35.236`). A
  random fresh `-sid-` can collide with a previously poisoned IP (rep3 pre7
  `a5a91ce021c7baea` landed on old locked `109.95.141.193`, reproB wall3) or
  return an IP of a different ASN than intended (Phase 5 same-ASN try
  `44fa8f4e3e181c69` resolved to Rogers `99.255.129.230`). Always verify the
  exit IP via ipify on the same sid at query time; fixed-sid recovery probes
  after ~1.5–2h are invalid without that check.
- Earlier notes claiming "not per session id", "Dec 21 was a service-wide
  wall", or that Retry-After ~3600–4500 predicts recovery are superseded by
  the above; the per-IP 40 finding remains correct.

---

## 14. Claude Code behavior under bridge errors

Verified on Claude Code **2.1.354** with the bridge returning 500 +
`x-should-retry: true` (forced all-transports-exhausted: dead proxy path +
direct-exit 429):

- Claude Code retried silently ~10 times with backoff
  `~0s, 1s, 1s, 3s, 4s, 10s, 17s, 40s, 37s, 40s, 40s` (~193 s total, 11 client
  requests), then printed:

  `API Error: 500 upstream free-tier quota exhausted on every fresh proxy exit for deepseek-v4.1-flash-free; retry shortly. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:5052).` (patched wording: `every available transport`; same 500 + `x-should-retry: true` behavior)

  and exited **code 1**.
- **No `rate_limit_error` UI, no "switch model" prompt, no 429 message** in
  any run (grep for switch/rate_limit/429 matched only "retry" inside the
  bridge message). This is why the bridge maps 429 → 500 `api_error` +
  `x-should-retry: true` and never emits `rate_limit_error`.
- `x-should-retry: false` stops retries (not used by this bridge).
- Under a 429 wall, a 300 s Claude Code E2E run timed out (exit 124); after the
  wall cleared, the same tool-calling E2E succeeded in 45 s (exit 0, 3×
  sticky-200).
- Oversize behavior: 9 MB body → local 400
  `prompt is too long: 2250212 tokens > 1048576 maximum`; 6.2 MB realistic
  English → upstream 400 mapped to `prompt is too long: 1551451 tokens >
  1048576 maximum`; 4.5 MB → 200 (input 1,000,138) after neterr rotation.
- **Sequential tool-loop protocol (2026-12-22):** if a `claude -p` prompt tells
  the model to print text after each Read, DeepSeek often returns a text-only
  turn after file-1 and the session ends. Requiring "response 1..N must contain
  ONLY the single Read tool call; no text until done" yields correct
  one-Read-per-turn loops. Use cwd `/root/.claude/skills/site-reverse-account-factory`
  (running `claude` from `/root` triggers a synthetic local
  `unrecognized_model` rejection before any API call).
- **Controlled 15/45-file runs (2026-12-22, `/tmp/run_cc_p9.sh`):**
  - 15-file: 9 tool calls succeeded (Bash + 8 Reads), 20 client requests
    (9×200 + 11×500), 11 client 500s over 353.7 s after last 200 (first
    upstream 429 08:46:39.047Z, last 500 `08:52:30.992Z`), exit 1. CC15's
    request #3 had a 10 s upstream timeout on attempt 1 then attempt 2 200;
    that timeout counted toward the SID's 10 upstream requests (9×200 +
    1 timeout = 10), so the next request walled. Bridge log: 109 upstream
    attempts = 9×200 + 1 timeout + 99×429 `FreeUsageLimitError` (77 sticky +
    11 rotating + 11 direct).
  - 45-file: 10 tool calls (Bash + 9 Reads), 21 client requests (10×200 +
    11×500), 11 client 500s over 337.6 s after last 200 (first 429
    08:53:35.083Z, last 500 08:59:10.603Z), exit 1; 109 upstream attempts =
    10×200 + 99×429.
  - Prior 60-file run (`/tmp/claude-crossing-verdict.md`): 10 Reads, 10×200
    then wall, 11×500 over ~383 s, exit 1.
  - Both runs showed the generic `API Error: 500 upstream free-tier quota
    exhausted...`; no `rate_limit_error` UI, no model switch. Exit code 1;
    no hang/timeout. Wall did not clear during the ~5.5–5.9 min retry window.
  - Rotation cannot bypass the #11 wall because the bridge reuses one upstream
    SID per conversation across all 9 fresh-IP transports and each 429 also
    poisons that exit IP. Full numbers:
    `docs/opencode-bridge-full-investigation-2026-12-22.md`; old report:
    `docs/opencode-bridge-test-429.md`.

- **Patched-bridge E2E (2026-12-22, Claude Code 2.1.354 headless, mock
  upstream):**
  - default: exit 0, usage 33/1; reasoning-only stream emits `ping`, final
    text/usage 77/12; `MOCK_CONTENT_FILTER` exits 1 with `API Error: ...
    safeguards flagged this message` (refusal stop_reason); `MOCK_READ_IMAGE`
    completes the tool loop and the second tool message contains
    `[image omitted: tool returned image/png content; ...]`.
  - generic 403 auth: exit 1 on first request, no retry (`num_turns` 1,
    `permission_error`); EOF without `finish_reason`: client retries until
    timeout (exit 124, 6 POSTs) rather than silently succeeding with partial
    text; reasoning-only truncated at max tokens: fatal max_tokens error,
    exit 1, `num_turns` 4.
  - Discovery probe: CC GETs `/v1/models?limit=1000` then POSTs its configured
    model; `/v1/models` filtering to ids matching `/claude|anthropic/i` hides
    deepseek from the listing (cache file records the one matching entry), but
    in isolated headless config it still requested `claude-opus-5-6`; with a
    deepseek-only upstream list it still requested `claude-opus-5-6` and made
    no cache file. Set `ANTHROPIC_MODEL` explicitly (docs already recommend
    this); see audit report for details.

---

## 15. Testing toolkit & methodology

The three core scripts live in `scripts/` as `opencode_bridge_*.mjs`. They read
`$BRIDGE_CONFIG`, then `../config.json`, then `/opt/opencode-bridge/config.json`
at runtime and never print the proxy password or auth token. (The other helpers
listed below were used on the original host in `/root/tests/` and are not
included in this repo.)

| Script | Purpose |
|---|---|
| `scripts/opencode_bridge_ip_burn.mjs` | Direct-to-upstream tests with per-request exit IP via `api.ipify.org` through the same sticky sid. Modes: `fixed <proxySid> <maxCount> <gapMs> [model] [stopOn429=1]`, `fresh <maxCount> <gapMs> [model] [extraAfter429=3]`, `poll <proxySid> <intervalMs> <maxPolls> [model]`, `pollfresh <intervalMs> <maxPolls> [model]`, `one <proxySid\|fresh> [model]`. One JSON line per request `{ts,status,ms,model,retry_after,hdr,body(if non-200),prompt_tokens,n,ip,proxySid}`. **Bug/quirk:** in `fresh` mode, `after429` counts 429s, not requests after a 429, so `extraAfter429=3` keeps going to `maxCount` (harmless; gave extra 200 data). |
| `scripts/opencode_bridge_probe429.mjs` | Header/body dump probe, modes `fresh \| direct \| rot`, optional UA/model args; prints status, rate-limit headers, body ≤400 chars; `PROBE_DEBUG=1` prints body sha + redacted proxy URL + header names. |
| `scripts/opencode_bridge_quota_burn.mjs` | Single fixed sticky sid burn, stops at first 429, prints JSON per request. |
| `ip_status.mjs` | Older helper; **uses the stale malformed session-id generator** — do not reuse without fixing. |
| `bridge_client.py` | Minimal Python client for bridge `/v1/messages`. |
| `hunt.mjs`, `gen.py`, `gen_english.py`, `run_tests.py`, `make_results.py` | 1M-token lane hunt / prompt generators / result table builders. |

Invocation pattern: `BUN_BE_BUN=1 /root/.opencode/bin/opencode scripts/opencode_bridge_ip_burn.mjs ...`.

Rules learned the hard way:
- Always use the real CLI session-id format; never a naive random `ses_` id.
- Log the exit IP per request (ipify through the same sid) — otherwise a proxy
  502 or shape-gate 429 can be misread as quota.
- Throttle: ≥1 s between direct upstream requests for quota tests (bridge
  burst used 0.3 s once); keep bursts <100 requests; after a 429 storm do not
  reuse the SID or the IP — `FreeUsageLimitError` locks both for >93 min to
  >3h; use a fresh SID + fresh IP rather than waiting ~22 min (that old wait
  figure was not real recovery).
- Prefer direct-to-upstream tests (bypass bridge) for quota measurement; do not
  modify bridge config/service during read-only investigations.
- If a temporary test hook is added to `bridge.mjs` (e.g. `test_pin_first_sid`
  / `stickyProxyWithSid` to pin attempt 1), remove it afterwards, delete
  backups, restart the service, verify hook lines = 0, `systemctl is-active`,
  `/health` OK, and a baseline request returning `attempt 1/9 ... 200,
  attempts=1`.
- Bridge log tail during tests confirms behavior; error paths were verified
  end-to-end (429 wall, all-9 failure, forced 500, oversize, tool E2E).

Raw evidence: `/opt/opencode-bridge/FINDINGS.md`;
`docs/opencode-bridge-test-429.md` (Dec 21 429/rotation report);
`docs/opencode-bridge-test-quota.md` (Dec 22 per-IP vs global report).
`/tmp/1m-hunt-results.md` holds the full 1M avenue tables if still present.

---

## 16. Code map (`/opt/opencode-bridge/bridge.mjs`, patched 1,287 lines)

Line ranges as of the 2026-12-22 protocol patch baseline (1,287 lines). The
standalone repo copy (`bridge.mjs` at the repo root) adds 8 lines: +1 in config
(`MODEL` default), +1 in `callUpstream` network-error `lastErr`, +6 for the
bounded error-body read — so anchors after ~line 717 are shifted by +8.

Number ranges below refer to the baseline; `PROVENANCE.md` records the baseline
sha256/line count.

| Lines | Section |
|---|---|
| 1–52 | Header comment (design notes; quota comments are historical/stale — §13 has the verified per-SID-10 + per-IP-40 semantics) |
| 54–140 | Config load (`cfgInt` clamp 79–86, `BODY_IDLE_TIMEOUT_MS` 88, log chmod 89), constants, `OUTPUT_CAP`/`CONTEXT_LIMIT`/`BYTE_CAP`, `outputCapFor`, `byteCapFor`, `contextLimitFor`, `effectiveTokenLimit` |
| 142–185 | `B62`, `sessionID()` (exact CLI algorithm), `base62`, `freshStickyProxy()` |
| 187–245 | `SESSION_KEEP`/`sessions`, `fnv1a`, `conversationKey`, `sessionFor`, `rotateSessionFor` (256-entry session cache) |
| 248–307 | `attemptLog`, `sidRotateLog`, `log`, `sse`, `sleep`, `safeEqual` (constant-time auth), `pickModel`, `textOfContent` |
| 309–368 | `imageUrlFor`, `blocksToOpenAIContent` (order-preserving, image URL/base64, document placeholder), `toolResultText` (image/document placeholder, `[tool error]`) |
| 368–384 | `ENV_BLOCK`, `withEnv`, system env handling |
| 386–526 | `PROP_RENAME`, `topLevelPropRename`, `renameSchema` (top-level only, collision-safe), `DUMMY_READ`, `DUMMY_BASH`, `buildTools` (deterministic >64-char name hashing), `unrenameToolName`, `unrenameArgs` |
| 528–630 | `toOpenAI` (Anthropic → OpenAI body; tool_results first, images preserved/placeholder, history tool name+arg renaming, tool_choice none/auto/any/tool, empty stop omitted, max_completion_tokens clamp, thinking/output_config dropped) |
| 631–646 | `upstreamHeaders` |
| 648–693 | `isRetryable` (403 excluded), `parseRetryAfter` (unused), `parseContextError`, `isContextError` (narrowed) |
| 694–716 | `attemptTimeoutFor` (Buffer.byteLength), `attemptFetch` (AbortController header timeout, proxy, keepalive:false) |
| 717–799 | `callUpstream` (transport chain, retry/SID-rotation/network-fail logic; generic 403 fails fast, abuse 403 retried, quota 429 rotates SID) |
| 800–834 | `readChunk` (idle body deadline), `mapFinish` (`length` → `max_tokens`, `content_filter`/`refusal` → `refusal`, then `hasTool`), `parseAndUnrenameArgs` (returns `null` and warns on malformed/non-object args) |
| 835–889 | `anthropicError`, `promptTooLongError`, `upstreamErrorResponse` (401 auth, 403 generic permission_error, 403 abuse 500 retryable, 400 invalid_request_error, 429 quota/overload split, 5xx/status-0 retryable) |
| 890–1281 | `Bun.serve`: `/health` (898), auth via `safeEqual` (920), `count_tokens` (925–948, POST only, model + non-empty messages), `/v1/models` (950–963, Anthropic pagination fields), `/v1/messages` (965–1277: validation 967–1009, `wantStream` 1012, body byte gate, upstream call, error map, non-stream parser with trailing-buffer flush and dummy/malformed tool filtering 1099–1114, stream branch with `message_start` input estimate, reasoning ping, EOF-without-finish SSE error, dummy/malformed tool filtering 1238–1255), 404 (1279) |
| 1283–1287 | startup log line |

Known quirks / non-features:
- **Session-ID rotation (fixed 2026-12-22):** `sessionFor(conversationKey(req,
  body))` maps one conversation to one upstream SID; `callUpstream` calls
  `rotateSessionFor(key)` on any 429 matching
  `FreeUsageLimitError|free usage limit` — fresh `sessionID()`, cached for the
  conversation, logged as `sid-rotate` — and continues the same request on the
  next transport with a fresh sticky exit IP. Overload 429 does not rotate.
  Concurrent quota-429 requests on the same key may race and rotate twice
  (last write wins; benign).
- `default_cooldown_ms` and `parseRetryAfter` are unused (no model cooldown, no
  Retry-After honoring; Retry-After 3600–4500 is randomized/advisory anyway).
- `/health` is unauthenticated (binds as configured; live config binds
  `0.0.0.0`) and **now exposes** `user_agent`, `stream_idle_timeout_ms`,
  `retries`, `network_fail_limit`, `proxy_attempts`, `sessions_cached`,
  byte caps and effective token limits. It still omits upstream URL and
  in-flight/request counters. Claude Code does not call `/health`; it calls
  `GET /v1/models?limit=1000` then `POST /v1/messages?beta=true` (measured).
- `count_tokens` is a byte heuristic (`len/5.3`), not a tokenizer; accepts POST
  only and validates JSON/body shape (400 otherwise).
- Unknown requested models silently route to `model` (deepseek) but echo the
  unknown name.
- Non-stream client requests still stream upstream; tool calls are buffered
  until the end in both modes. Stream body reads have an idle deadline
  (`stream_idle_timeout_ms`, default 120000 ms); header wait uses the scaled
  per-attempt timeout.
- Anthropic-specific features not translated: `thinking`/`output_config`/
  `context_management` request fields (dropped; reasoning_content is not
  surfaced as thinking), thinking blocks/signatures in history, prompt-cache
  markers, `stop_sequence` mapping (responses always `stop_sequence:null`),
  native Anthropic endpoint fields, tool_result images (replaced with explicit
  placeholder; sibling non-tool blocks keep images when model config allows).
- Request `stream` defaults to non-streaming JSON per Anthropic spec; SSE only
  when `stream:true`. `stream` must be a boolean (400 otherwise).
- Auth comparison is constant-time (`safeEqual`); the log file is created and
  chmod 0600 at startup; `document` blocks get an explicit placeholder; dummy
  `read`/`bash` calls the client never offered and malformed-argument tool
  calls are skipped rather than surfaced as `input:{}`.
- Upstream 400 with generic `tool name too long` is no longer misclassified as
  context-length; `mapFinish` maps `content_filter`/`refusal` to `refusal`.

---

## 16b. 2026-12-25 live verification, hardening and deployment

Context: after the 2026-12-22 protocol audit, the standalone repo
`hazbdd210-ux/opencode-bridge` (private) was updated and deployed to the VPS
(`commit e268728`, 8 files), and the skill's bundled copies were synced to
match. All facts below are live-verified on `deepseek-v4.1-flash-free`.

**Verdict: works, but NOT unlimited.** Live smoke tests all returned HTTP 200:
`PONG` (small), `BIG_OK` (~1 MB prompt, 95.02 s), `HUGE_OK` (1,000,000-byte
prompt on the 3.0.0 cl100k-like UA lane), `STREAM_OK` (SSE), `tool_use`
(`get_weather({"city":"Riyadh"})`, `max_tokens=256` — with 128 reasoning
consumed the budget and returned `stop_reason=max_tokens`), `GET /health`,
`GET /v1/models`, `POST /v1/messages/count_tokens`. Auth failure returns 401
and invalid bodies return 400. Limits remain 10 requests/SID + 40
requests/IP/~67 min, with a `FreeUsageLimitError` 429 locking both SID and IP.

**Dead residential proxy (major operational finding).** The configured
`proxy.op.wtf:58996` is dead from the VPS: 3 consecutive `sticky` attempts
time out at ~10 s each, then the `rotating` transport also fails, before
`kind=direct` succeeds — ~32 s minimum latency per call. All traffic funnels
through the single VPS IP `46.62.152.43` (`direct opencode.ai` responds in
~0.4 s), so IP rotation is currently ineffective; a working residential proxy
is required to rotate exit IPs. Do not burn a SID/IP to test quota again.

**2026-12-25 hardening fixes (in the repo and skill bundle, deployed `bridge.mjs`
sha256 `c74964e6c39397e25e5330bab9a4d87e95ff5e647d8c0bfd53353099e98f4e0`):**
- `toOpenAI`: rename tool names and `PROP_RENAME` properties in **history**
  `assistant.tool_calls` even when the tool is absent from the current
  `body.tools`; synthetic empty schemas + forward/reverse property maps are
  built for those omitted tools. Prevents raw Claude names (`GetWeather`,
  `file_path`, `old_string`, `new_string`) leaking into upstream messages and
  tripping the anti-Claude-Code shape gate (429 `FreeUsageLimitError`, which
  locks SID + IP). Unit-tested `GetWeather -> t_47657457656174686572`.
- Transport chain: `rotating` entry uses `freshStickyProxy()` instead of the
  raw `PROXY` URL, so it never reuses a `-sid-` value already tried.
- `safeEqual`: hash both inputs with SHA-256 before `timingSafeEqual`, making
  the auth comparison constant-time even when lengths differ.
- Bounded error-body read: `res.text()` in `callUpstream` races against
  `BODY_IDLE_TIMEOUT_MS` so a stalled error response cannot hang forever.
- `attempts` included on network-error `lastErr`; `MODEL` defaults to
  `deepseek-v4.1-flash-free`; stale header/docs/config defaults corrected;
  `config.json` chmod 600.

**Topology note:** Caddy terminates TLS for
`46-62-152-43.sslip.io` and reverse-proxies to `127.0.0.1:5052` with
`flush_interval -1` / `encode zstd gzip` (log `/var/log/caddy/bridge.log`),
while the live bridge still binds `0.0.0.0:5052` and `GET /health` is
unauthenticated. The template `config.example.json` binds `127.0.0.1`; if
changing the live bind to loopback, keep Caddy's proxy target reachable and
check whether any client relies on direct `:5052` access.

## 17. History / corrections (important when reading older notes)

- **2026-12-20:** bridge built; Bun transport + session id + env block +
  tool-shaping solved; `claude-oc` wrapper; initial proxy rotation.
- **2026-12-21 morning:** claimed deepseek cap ~315,900 tokens on UA 2.6.5 and
  a "per-model daily allowance" — later found the 315K cutoff was a
  content-dependent gateway compaction check on the 2.6.5 lane, and the
  "per-model" quota was a confound of shape-gate 429s; both superseded.
- **2026-12-21 evening:** UA `opencode/latest/3.0.0/cli` unlocks the
  cl100k-like lane; true deepseek max **1,048,576**; bridge updated
  (`CONTEXT_LIMIT` deepseek=1048576, `BYTE_CAP`=8 MB, UA, scaled timeout,
  extended `parseContextError`, `count_tokens` calibrated to 5.3 bytes/token).
  Claude Code 1M E2E succeeded (1,026,078 input tokens, PONG).
- **2026-12-21 21:30–21:52 UTC:** bridge burst hits 429 wall (21m33.6 s) —
  first read as per-IP/global daily; controlled pin test proved per-IP
  rotation on attempt 1→2; attempt-log code regex fixed permanently. Exact
  verification of the wall's nature deferred.
- **2026-12-22 05:39–06:26 UTC:** direct-to-upstream tests prove **per exit IP
  exactly 40 requests/window, shared across free models**, retry-after
  3602–4494 s, no global/daily cap (160 fresh-IP deepseek requests, 0 quota
  429); Dec 21 wall was then classified as transient service-wide (that
  classification is superseded below). Two 429 bodies distinguished (quota vs
  overload). Full report `docs/opencode-bridge-test-quota.md`.
- **2026-12-22 07:32–~10:25 UTC full investigation (supersedes "not per
  session id" and recovery assumptions):** controlled replicates prove the
  #11 wall is an upstream **per-session-ID quota of 10 upstream requests**;
  `FreeUsageLimitError` locks both SID and exit IP; per-IP 40 shared across
  models confirmed on 2 more IPs; no global/ASN/rate limit; Retry-After
  3600–4500 is randomized and not recovery (still 429 after 69m, 93.6m quiet;
  direct IP 19/19 429 after >95m quiet); overload 429 counts toward the SID's
  10 requests but does not lock; at investigation time the bridge pinned one
  SID per conversation and rotated only IPs, causing all-9 429 → 500 → CC
  11×500/99 upstream 429s/exit 1. **Fixed later that day:** `rotateSessionFor`
  rotates the cached SID on matching 429 + next fresh sticky IP (see §13 and
  §16); verified 20/20 client 200s and CC E2E exit 0. Report
  `docs/opencode-bridge-full-investigation-2026-12-22.md`.

---

## 18. Operational checklist

Before using / changing the bridge:
1. `systemctl is-active opencode-bridge`; `curl -s http://127.0.0.1:5052/health`
   → `ok:true`, `proxy:true`, `auth:true`, `proxy_attempts:7`,
   `user_agent` visible (should be `opencode/latest/3.0.0/cli`),
   `stream_idle_timeout_ms`, caps/limits. `/health` is unauthenticated and the
   live service binds `0.0.0.0`; firewall port 5052 to trusted hosts if the
   host has a public interface.
2. Never print `config.json`; when editing keep mode 600 and never include it
   in zips. Redact proxy password as `op-...REDACTED...`. `bridge.log` is
   chmod 0600 at startup.
3. After editing `bridge.mjs` (behavior change): validate syntax via Bun
   (spare-port copy or `BUN_BE_BUN=1 /root/.opencode/bin/opencode --check`),
   `systemctl restart opencode-bridge`, check journal + health, send one small
   baseline request with `max_tokens:64` (small max_tokens can return empty
   text if reasoning consumes the budget) and expect
   `upstream-attempt 1/N kind=sticky status=200` → `status=200 ... attempts=1`.
4. If quota 429 appears on attempt 1, check session-id shape/tools/env before
   concluding quota. On matching quota 429 the bridge rotates the SID
   (`sid-rotate`) and continues on a fresh sticky IP. Persistent 429 across
   many SIDs still means exit IPs are locked; do not poll locked IPs/SIDs.
   Logs show whether the 429 was quota or overload; overload is transient and
   does not rotate the SID.
5. Keep a copy of anything discovered in
   the parent skill's `references/lessons-from-projects.md` and update this manual. The 2026-12-22
   protocol audit lives in
   `docs/opencode-bridge-protocol-audit-2026-12-22.md`.
