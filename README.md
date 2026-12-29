# site-reverse-account-factory (Claude Code skill)

Skill for reversing website signup/login flows into Python account-creation
automation, post-signup API clients, and hosting patterns — plus a complete
manual for the local **opencode-bridge** (Anthropic ↔ OpenCode free-gateway
bridge for Claude Code with `deepseek-v4.1-flash-free`, 1M-token lane) and a
vendored **Bridge Anything** workflow (MIT) for building evidence-first
REST/MCP/CLI bridges next to legacy/on-prem software without an API.

## Contents

- [`SKILL.md`](SKILL.md) — skill entrypoint, pipeline, decision tree, bridge summary
- [`references/opencode-bridge.md`](references/opencode-bridge.md) — canonical opencode-bridge manual (topology, config, API, limits, translation, session ids, pool+proxy/SID rotation, error mapping, gateway UA lanes/shape gates, quota semantics, Claude Code setup, code map, ops checklist). Treat dates/limits as observed evidence and re-verify live.
- [`references/opencode-bridge-2026-12-25-verification.md`](references/opencode-bridge-2026-12-25-verification.md) — 2026-12-25 live verdict (not unlimited), dead proxy diagnosis, hardening fixes and deployment
- [`references/opencode-bridge-test-429.md`](references/opencode-bridge-test-429.md) — 429 → proxy rotation verification report (redacted)
- [`references/opencode-bridge-test-quota.md`](references/opencode-bridge-test-quota.md) — per-IP vs global quota verdict report (history; per-SID 10-request wall established in the full investigation)
- [`references/opencode-bridge-full-investigation-2026-12-22.md`](references/opencode-bridge-full-investigation-2026-12-22.md) — 10-phase empirical investigation: per-SID 10-request #11 wall, SID+IP quota lock, recovery lower bound, rate/ASN/model/direct tests, Claude Code behavior
- [`references/opencode-bridge-protocol-audit-2026-12-22.md`](references/opencode-bridge-protocol-audit-2026-12-22.md) — protocol audit of the bridge (20+ defects fixed, 1,048 → 1,287 lines, streaming/finish-reason/error-mapping/security hardening)
- [`references/bridge-anything/`](references/bridge-anything/) — vendored “Bridge Anything” skill (MIT, Artesiana): 7-step evidence-first workflow + blueprint for building REST/MCP/CLI bridges next to legacy/on-prem software without an API (REA tools, `BRIDGE.md`/`UNKNOWNS.md`/`DATA-PROTECTION.md`, read-only DB, guarded writes, OpenCoupler publishing); integration summary in [`references/bridge-anything-integration.md`](references/bridge-anything-integration.md)
- [`references/tokenharbor-account-factory.md`](references/tokenharbor-account-factory.md) — Token Harbor (tokenharbor.ai): Next.js server-action signup, free-model consent, email verify, `thk_live_` API keys, free-tier/network rules
- [`references/vidlark-account-factory.md`](references/vidlark-account-factory.md) — Vidlark (vidlark.ai): better-auth email+password + Turnstile human-check cookie, dotGmail requirement, 103 credits (100 signup gift + 3 check-in), image generation on gift credits, plan-gated video models
- [`references/veo3-account-factory.md`](references/veo3-account-factory.md) — Veo3AI (veo3ai.io): signup + verify link, Auth.js session via `callback/email`, 0 credits on signup, video-generation submit/status API notes
- [`references/vercel-challenge-v2.md`](references/vercel-challenge-v2.md) — Vercel challenge v2 (2026-12-25): token format, Go WASM + proof body, why the legacy Python solver fails (400/705/708), real-browser `_vcrcs` clearance
- [`references/clerk-auth-flow.md`](references/clerk-auth-flow.md) — Clerk auth: sign_ins status machine, email_code OTP, session token mint + handshake, cookies, multi-account jars
- [`references/kasada-playwright-sse.md`](references/kasada-playwright-sse.md) — Kasada `x-is-human` + hidden Playwright engine + SSE fetch hook + model-selector/credits checks
- [`references/`](references/) — other site-reverse references (captcha, temp mail, proxies, hosting): e.g. `protoface-studio-quick-create.md` (Studio `/create` media flow + worker port + watermark notes), `turnstile-remote-solver.md` (VPS solver, action, /http_post), `generated-media-hosting.md` (tmpfiles upload), `vidlark-account-factory.md`, `veo3-account-factory.md`
- [`scripts/`](scripts/) — helper scripts (including `opencode_bridge_*.mjs` test tools)
- [`bridge/`](bridge/) — **complete sanitized bridge bundle** (opencode-bridge source including the 2026-12-22 per-SID rotation fix + ops + docs + scripts + security note, Bridge Anything skill + README, and [`bridge/bridge-complete.zip`](bridge/bridge-complete.zip)) — no `config.json`
- [`assets/opencode-bridge/`](assets/opencode-bridge/) — sanitized bridge bundle copy (`bridge.mjs`, `run.sh`, `config.example.json`, systemd unit, Claude Code env template, docs). No `config.json` / no secrets. Canonical behavior/manual: `references/opencode-bridge.md` (bundle docs may lag; regenerate when drift is found).
- [`references/recaptcha-v3-browser-solver.md`](references/recaptcha-v3-browser-solver.md) — reCAPTCHA v3/Enterprise browser-replay token minting (real Chromium `grecaptcha.execute`, sitekey/action detection, verified accept-vs-mint evidence)
- [`assets/`](assets/) — signup/CAPTCHA templates (incl. `vercel_clearance.py`, `clerk_auth.py`, `sse_fetch_hook.js`, `recaptcha_v3_solver.py`)
- [`assets/templates/agents/`](assets/templates/agents/) — sub-agent swarm templates for reverse engineering (recon/capture/auth/challenge/verification/post-signup/implementer/skeptic/freshness-safety)

## Secrets

No credentials, proxy passwords, cookies, or auth tokens are stored in this
repository. `config.json` and `.env` files are ignored. Proxy passwords are
always redacted as `op-...REDACTED...`.

## Install locally

```bash
cp -r site-reverse-account-factory ~/.claude/skills/
# or: git clone git@github.com:hazbdd210-ux/site-reverse-account-factory.git \
#       ~/.claude/skills/site-reverse-account-factory
```

## Auto-sync

This repository is mirrored automatically from the local skill directory by a
systemd timer (`skill-repo-sync.timer`, every 30 s), with a secret scan before
each commit.
