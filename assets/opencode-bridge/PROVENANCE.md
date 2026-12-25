# Bundled opencode-bridge files

Copies from `/opt/opencode-bridge/` on the VPS, sanitized (`config.json` is
**not** included; placeholders only). Baseline: 2026-12-22 after the protocol
audit and patch (bridge.mjs 1,287 lines, 52,568 bytes, sha256
`d28091d2b575c6dad303950d7a6d6267bbefdd59232956402e4ad62d2163ed24`).
The copy in this repo was then adjusted for standalone use (config `model`
default, bounded error-body read, `attempts` on network errors; `run.sh` and
the test scripts resolve paths relative to the repo) and hardened 2026-12-25
(omitted-tool history renaming, rotating transport fresh sid, SHA-256
constant-time auth compare, updated header quota/UA notes) — current
sha256/line count: see `sha256sum bridge.mjs` / `wc -l bridge.mjs`.

| File | Notes |
|---|---|
| `bridge.mjs` | Full bridge source, patched 2026-12-22 with per-SID rotation on quota 429 plus protocol/streaming/error/tool/validation fixes (round-2: stream default, mapFinish precedence, malformed/dummy tool filtering, document placeholder, count_tokens validation, constant-time auth). Header quota notes were corrected 2026-12-25 to match the verified per-SID 10 / per-IP 40 wall and SID+IP lock; see `docs/opencode-bridge.md` §13/§17 for full evidence. |
| `run.sh` | Entrypoint; resolves its own directory and uses `${OPENCODE_BIN:-/root/.opencode/bin/opencode}` (Bun runtime bundled in the opencode binary). |
| `config.example.json` | Template with placeholders for auth token and proxy. New optional knobs: `retries`, `proxy_attempts`, `attempt_timeout_ms`, `network_fail_limit`, `stream_idle_timeout_ms`. |
| `opencode-bridge.service` | systemd unit template (assumes `/opt/opencode-bridge`; `Restart=always`). |
| `claude-env.example.sh` | Client env template for Claude Code (1M-token lane; sets `ANTHROPIC_MODEL` because Claude Code discovery filters non-claude IDs). |
| `README.md` | Setup/behavior summary including patched behavior and discovery caveat. |
| `FINDINGS.md` | Raw measurement notes/corrections with a dated superseded note and audit section. |
| `docs/` | Complete manual, protocol audit, full investigation, 429/quota test reports. |
| `scripts/opencode_bridge_*.mjs` | Quota/429 test scripts. |

Authoritative, consolidated documentation: `docs/opencode-bridge.md`.
Audit report: `docs/opencode-bridge-protocol-audit-2026-12-22.md`.
