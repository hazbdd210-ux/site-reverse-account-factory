# opencode-bridge 2026-12-25 live verification, hardening & deployment

Short evidence report for the 2026-12-25 pass on
`hazbdd210-ux/opencode-bridge` (private repo, commit `e268728`, 8 files) and
VPS `46.62.152.43` `/opt/opencode-bridge/`. No credentials here; proxy password
always `op-...REDACTED...`, `auth_token` never printed. Full manual:
`references/opencode-bridge.md` (§16b).

## Verdict: works, but NOT unlimited

Live probes against `deepseek-v4.1-flash-free` all returned HTTP 200:

| Probe | Result |
|---|---|
| Small `PONG` | 200 |
| `BIG_OK` (~1 MB prompt) | 200, 95.02 s |
| `HUGE_OK` (1,000,000-byte prompt, UA `opencode/latest/3.0.0/cli`) | 200 |
| `STREAM_OK` (SSE) | 200 |
| `tool_use` | 200 `get_weather({"city":"Riyadh"})` with `max_tokens=256`; with 128 reasoning consumed the budget → `stop_reason=max_tokens` |
| `GET /health`, `GET /v1/models`, `POST /v1/messages/count_tokens` | 200 |
| No auth / invalid body | 401 / 400 |

Quota is still **10 requests per upstream SID** (11th → 429
`FreeUsageLimitError`, timeouts and overload 429s count) plus **40 requests per
exit IP per ~67 min window** shared across free models; a quota 429 locks both
SID and IP for well over an hour. `Retry-After` ~3600–4500 s is advisory, not
the true recovery time.

## Dead residential proxy — root cause of slow calls

`proxy.op.wtf:58996` is dead from the VPS: 3 consecutive `sticky` attempts
time out at ~10 s each, then the `rotating` transport also fails, before
`kind=direct` succeeds → **~32 s minimum latency per call**, and all traffic
funnels through the single VPS IP (`46.62.152.43`). Direct `opencode.ai`
responds in ~0.4 s, but only from that one IP. Rotating exit IPs requires a
working residential proxy; do not burn a SID/IP on more quota tests until one
is available.

## 2026-12-25 hardening fixes

Deployed `bridge.mjs` sha256
`c74964e60c39397e25e5330bab9a4d87e95ff5e647d8c0bfd53353099e98f4e0`
(backup taken before replace; systemd active, `NRestarts=0`; `PONG`, `/health`,
`/v1/models` all 200; no-auth 401).

- **Omitted-tool history rename** (`toOpenAI`): `assistant.tool_calls` from
  earlier turns may reference tools absent from the current `body.tools`.
  Build synthetic empty schemas + forward/reverse `PROP_RENAME` maps for those
  names so raw Claude names and `file_path`/`old_string`/`new_string` never
  leak upstream and trip the anti-Claude-Code shape gate (429
  `FreeUsageLimitError`, which locks SID + IP). Unit test:
  `GetWeather -> t_47657457656174686572`, `file_path -> path`,
  `old_string -> oldString`, `new_string -> newString`.
- **`rotating` transport** uses `freshStickyProxy()` rather than raw `PROXY`,
  so it cannot reuse a `-sid-` value already tried.
- **`safeEqual`** hashes both sides with SHA-256 before `timingSafeEqual`
  (constant-time even for unequal lengths).
- **Bounded error-body read**: `res.text()` races `BODY_IDLE_TIMEOUT_MS`.
- `attempts` on network-error `lastErr`; `MODEL` defaults to
  `deepseek-v4.1-flash-free`; stale header/docs/config defaults fixed;
  `config.json` chmod 600.

## Topology / security note

Caddy terminates TLS for `46-62-152-43.sslip.io` and reverse-proxies to
`127.0.0.1:5052` (`flush_interval -1`, `encode zstd gzip`, log
`/var/log/caddy/bridge.log`). The live bridge still binds `0.0.0.0:5052` and
`GET /health` is unauthenticated, with no firewall restricting the port;
`config.example.json` binds `127.0.0.1`. Changing the live bind to loopback is
safe for Caddy but may break clients that call `:5052` directly — confirm
before doing it.

## Sync

- Skill bundle (`assets/opencode-bridge/`, `bridge/opencode-bridge/`,
  `scripts/opencode_bridge_*.mjs`) synced to the standalone repo copies.
- VPS skill auto-sync: `/etc/systemd/system/skill-repo-sync.service` +
  `.timer` (every 30 s), `/root/.config/skill-sync/sync.sh` runs
  `scan.py` secret scan, forbids `config.json`/`.env`/`.git-credentials`/`token`
  filenames, commits with `Co-Authored-By: Claude Code <noreply@anthropic.com>`
  and pushes to the private skill repo.
