# Bundled opencode-bridge files

Exact copies from `/opt/opencode-bridge/` on the VPS (2026-12-22), sanitized
(`config.json` is **not** included; placeholders only).

| File | Notes |
|---|---|
| `bridge.mjs` | Full bridge source (1,048 lines, patched 2026-12-22 with per-SID rotation on 429 `FreeUsageLimitError` via `rotateSessionFor`). Its top comment has historical wording ("per model and per exit IP"); see `references/opencode-bridge.md` §13/§17 for verified quota semantics. |
| `run.sh` | Service entrypoint using the Bun runtime bundled in `/root/.opencode/bin/opencode`. |
| `config.example.json` | Template with placeholders for auth token and proxy. |
| `opencode-bridge.service` | systemd unit (enabled, `Restart=always`). |
| `claude-env.example.sh` | Client env template for Claude Code (1M-token lane). |
| `README.md` | Original bridge README (short setup/behavior summary). |
| `FINDINGS.md` | Raw measurement notes/corrections (references ephemeral `/tmp` logs from the VPS session). |

Authoritative, consolidated documentation: `references/opencode-bridge.md`.
Test scripts: `scripts/opencode_bridge_*.mjs`.
