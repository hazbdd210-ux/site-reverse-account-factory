# Bundled opencode-bridge files

Copies from `/opt/opencode-bridge/` on the VPS, sanitized (`config.json` is
**not** included; placeholders only). Updated 2026-12-22 after the protocol
audit and patch (bridge.mjs 1,287 lines, 52,568 bytes, sha256
`d28091d2b575c6dad303950d7a6d6267bbefdd59232956402e4ad62d2163ed24`).

| File | Notes |
|---|---|
| `bridge.mjs` | Full bridge source, patched 2026-12-22 with per-SID rotation on quota 429 plus protocol/streaming/error/tool/validation fixes (round-2: stream default, mapFinish precedence, malformed/dummy tool filtering, document placeholder, count_tokens validation, constant-time auth). Top comment still contains historical gateway notes ("per model and per exit IP"); see `references/opencode-bridge.md` §13/§17 for verified quota semantics. |
| `run.sh` | Service entrypoint using the Bun runtime bundled in `/root/.opencode/bin/opencode`. |
| `config.example.json` | Template with placeholders for auth token and proxy. New optional knobs: `retries`, `proxy_attempts`, `attempt_timeout_ms`, `network_fail_limit`, `stream_idle_timeout_ms`. |
| `opencode-bridge.service` | systemd unit (enabled, `Restart=always`). |
| `claude-env.example.sh` | Client env template for Claude Code (1M-token lane; sets `ANTHROPIC_MODEL` because Claude Code discovery filters non-claude IDs). |
| `README.md` | Setup/behavior summary including patched behavior and discovery caveat. |
| `FINDINGS.md` | Raw measurement notes/corrections with a dated superseded note and audit section. |

Authoritative, consolidated documentation: `references/opencode-bridge.md`
(copy at `bridge/opencode-bridge/docs/opencode-bridge.md`).
Audit report: `references/opencode-bridge-protocol-audit-2026-12-22.md`.
Test scripts: `scripts/opencode_bridge_*.mjs`.
