# Complete bridge bundle — reference archive

Merged reference bundle containing both bridge packages:

- `opencode-bridge/` — complete sanitized opencode-bridge: source (`bridge.mjs`),
  `run.sh`, `config.example.json`, systemd unit, Claude Code env template,
  docs/evidence (`docs/`), test scripts (`scripts/`) and security note.
  Real `config.json` is intentionally excluded (contains auth token + proxy password).
- `bridge-anything/` — vendored MIT Bridge Anything skill: workflow,
  blueprint, find-the-data, legal/data protection, publish-to-opencoupler and
  its LICENSE.
- `bridge-complete.zip` — downloadable archive of this directory (same sanitized files).

The same two packages are integrated into the `site-reverse-account-factory`
skill (bridge-anything lives under `references/bridge-anything/` as a
reference). Added 2026-12-22.
