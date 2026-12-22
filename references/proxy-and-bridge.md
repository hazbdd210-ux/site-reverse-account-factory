# Sticky residential proxy + local SOCKS5→HTTP bridge

Used to keep the browser (Turnstile) and the plain HTTP client on the **same
exit IP** per account.

> For the full local Anthropic ↔ OpenCode free-gateway bridge
> (`opencode-bridge` on `127.0.0.1:5052`, Claude Code / deepseek 1M lane,
> attempt chain, quota 429 semantics, error mapping, test tooling), see
> **`references/opencode-bridge.md`**. This file covers proxy provider URL
> shapes and the generic SOCKS5→HTTP browser/HTTP bridge pattern.

## Provider quirks seen (Aeon-style gateways)

- Same host exposes HTTP on one port (e.g. 7000) and SOCKS5 on another
  (e.g. 7001). The HTTP port timed out for the target site; **SOCKS5 worked**.
- Sticky sessions: append `-sid-<id>` to the username. One provider rejected
  hyphens inside `<id>` with `407 Proxy Authentication Required` — normalize
  the session id to `[A-Za-z0-9]` (e.g. strip `-`/`_`).
- Never hardcode proxy URLs/passwords in repo code. Use CLI/env (`PROXY`,
  `NANO_PROXY`) or GitHub Secrets; redact cookies/tokens in CI logs.
- Budget: metered traffic — test with small requests; image downloads are
  hundreds of KB each.

## Socks5HttpBridge (stdlib + pysocks)

urllib supports HTTP proxies but not SOCKS5 without extra plugins; Playwright
accepts SOCKS5 directly. To share one sticky session:

1. Start a local TCP server on `127.0.0.1:0` (ephemeral port) in a background
   thread per account session.
2. On each client connection read the HTTP CONNECT request
   (`CONNECT host:port HTTP/1.1` + headers).
3. Dial upstream with `socks.socksocket()`, `.set_proxy(socks.SOCKS5, host,
   port, rdns=True, username=username, password=password)` (rdns=True so DNS
   resolves on the proxy side), `.connect((target_host, target_port))`.
4. Reply `HTTP/1.1 200 Connection Established\r\n\r\n` then relay bytes
   bidirectionally with `selectors` until EOF/errors.
5. Give the browser `{"server": "http://127.0.0.1:<port>"}` and urllib
   `{"http": url, "https": url}`.

Lifecycle: create a fresh bridge + sticky session id per account
(`<prefix>-1`, `<prefix>-2`, …), close clients/bridge between accounts. For a
non-sticky HTTP proxy, skip the bridge: Playwright takes
`{"server": "http://host:port", "username": ..., "password": ...}` — never put
credentials in the `server` URL (Playwright rejects it) — and urllib takes
`http://user-sid-<id>:pass@host:port`.

## IP consistency check

When a captcha token is bound to the browser's IP/session, verify browser and
urllib egress match before spending a signup attempt:
- urllib: `GET https://api.ipify.org?format=json` (or trace endpoint through
  the same opener) → `parse_trace_ip`
- browser: open the same URL in a new page in the Camoufox context and compare
- mismatch → abort that account attempt (fresh sticky session next time)

## Emailnator through a proxy

Emailnator sometimes drops proxied connections (`Remote end closed connection
without response`) or returns 503 on the message list. The temp-mail client
should try the proxy opener first and **fall back to a direct opener**
automatically; log the fallback. Message polling list errors are retried on
the next poll cycle. Do not fail the account for a single inbox 503.

## Provider cheat-sheets (live-tested 2026-12)

Never commit credentials: these files only describe URL shapes, not secrets.
The username/password come from the user each time (env `PROXY`, `NANO_PROXY`,
`PROXY_SID`, or CLI `--proxy`).

### ipfoxy (gate*.ipfoxy.io)

- Hosts: `gate-sg.ipfoxy.io`, `gate.ipfoxy.io`, `gate-us.ipfoxy.io`,
  `gate-de.ipfoxy.io` — all on port **58688**, **HTTP and SOCKS5 on the same
  port** (so `http://user:pass@host:58688` and `socks5://...` both work).
- Username format: `<account>` = rotating IP per request; sticky =
  `<account>-sessid-<name>-ttl-30` (`ttl-30` = minutes). Geo targeting:
  `<account>-cc-US-st-Florida-city-Miami`, or `-sessid-<name>-cc-us-...`.
- Each new `sessid` = new exit IP; the same sessid sticks for the TTL (tested
  twice: same IP). Rotating requests got Mexico/Thailand in a row.
- **Burnt IPs**: after a few failed Turnstile challenges on one sticky IP the
  widget renders but never issues a token even with correct clicks → change
  `sessid` (fresh IP) instead of retrying.
- Budget is small for trials (e.g. 0.19 GB / 15 days): generate + polling
  and solver traffic eat it; image downloads are hundreds of KB each.
- Used as the `TS_PROXY` of the solver VPS (sticky `sid-ts5052-ttl-30`), and
  for protoface signup when the VPS IP got "Too many signup attempts".
- curl smoke test: `curl -x http://customer-...-sessid-x-ttl-30:<pass>@gate-sg.ipfoxy.io:58688 https://api.ipify.org`.

### op.wtf (residential, proxy.op.wtf:58996)

- Rotating: `http://res-any:<pass>@proxy.op.wtf:58996`
- Sticky: `http://res-any-sid-<id>:<pass>@proxy.op.wtf:58996`
- API test endpoint: `POST https://op.wtf/api/proxy-test` with header
  `x-api-key: <key>` and body `{"proxies":["http://res-any:<pass>@proxy.op.wtf:58996"]}`
  → `{alive, charged, dead, results:[{exit_ip, latency_ms, ok, status}]}`.
- Works from the Termux device and the VPS; was the proxy for the protoface
  full signup (signup → code → confirm → ensure → key → quota 50) and still
  works when the VPS's aeon exchange is dead.
- Rotating means each request (including Turnstile) has a different exit IP:
  for Turnstile use the sticky form (`sid-<name>`).
- **Live bridge-pool measurements (2026-12-21/22):** the `opencode-bridge`
  uses this proxy with base user `res-any` (no sid). Its `freshStickyProxy()`
  rewrites any `-sid-.*` suffix and appends `-sid-<12 random base62>` per
  upstream attempt. Sticky sid = stable exit IP; fresh sid = fresh exit IP.
  Measured diversity: 5/5 unique in pre-flight; 60+ unique across Test 1;
  99 unique in Test 6 (~160+ distinct exits with essentially no repeats);
  observed rotating (no sid) exit `2.120.253.52`, direct exit
  `46.62.152.43` (VPS). Verify any sticky sid's exit with
  `GET https://api.ipify.org?format=json` through the same sid.
  Occasional proxy tunnel 502s (~1–2 per 100 requests) are provider-side —
  check the exit IP via ipify before blaming gateway quota. Never log the
  proxy URL; redact password as `op-...REDACTED...`.

### aeon (gate.aeonproxy.com:7000)

- Shape `http://<user>:<pass>@gate.aeonproxy.com:7000`; `-sid-<name>` adds a
  sticky session. Was dead during the 2026-12-20 session (HTTP 000) while still
  configured in `turnstile.service` → every solver `page.goto` failed with
  `Page.goto: <unknown error> ... domcontentloaded`. Always `curl -x` an ipify
  URL first and check `%{http_code}`; `000`/timeout = dead, fix the env/service.
- Old habit: proxy dict for the browser is `{"server": "scheme://host:port",
  "username": ..., "password": ...}` (never put creds in `server`).
