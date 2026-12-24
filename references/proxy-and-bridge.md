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
- Sticky sessions: append `-sid-<id>` to the username (provider-specific — see the ipfoxy
  cheat-sheet below: there sticky is `-sessid-<name>-ttl-30`, while `-sid-` rotates per request). One provider rejected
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

## IP consistency check (diagnostic, site-dependent)

Compare browser and urllib egress when debugging a burnt proxy:
- urllib: `GET https://api.ipify.org?format=json` (or trace endpoint through
  the same opener) → `parse_trace_ip`
- browser: open the same URL in a new page in the Camoufox context and compare
- mismatch → likely a burnt proxy / different exit; a fresh sticky session is the fix.

**Not a universal rule (2026-12-23):** Turnstile tokens are not IP-bound —
nanobanana3ai and protoface accepted tokens solved on a different exit IP than
the signup request (siteverify does not check client IP). Aborting on mismatch
would break the Cloudflare-Worker → VPS-solver → site chain (Workers cannot use
a proxy). Test cross-IP portability per site early.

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
  `<account>-sessid-<name>-ttl-30` (`ttl-30` = minutes) — the sticky form (same name → same
  exit IP for the TTL; tested 2026-12-23 over HTTP and SOCKS5: 3 requests → same IP).
  `<account>-sid-<name>` is NOT sticky: it rotates the exit IP on every request (3 requests
  with one `-sid-` gave 3 different IPs) — use `-sid-` when you want a fresh IP per request,
  `-sessid-<hex>-ttl-30` when you want one IP per solve/signup. Geo targeting:
  `<account>-cc-US-st-Florida-city-Miami`, or `-sessid-<name>-cc-us-...`.
- Each new `sessid` = new exit IP; the same sessid sticks for the TTL (tested
  twice: same IP). Rotating requests got Mexico/Thailand in a row.
- **Burnt IPs**: after a few failed Turnstile challenges on one sticky IP the
  widget renders but never issues a token even with correct clicks → change
  `sessid` (fresh IP) instead of retrying.
- Budget is small for trials (e.g. 0.19 GB / 15 days): generate + polling
  and solver traffic eat it; image downloads are hundreds of KB each.
- **Current solver proxy (2026-12-23):** `TS_PROXY=socks5h://customer-...-sessid-tsbase-ttl-30:<pass>@gate-sg.ipfoxy.io:58688`
  on the VPS :8080 service. For a fresh exit IP per solve use a fresh sticky name
  (`-sessid-<random hex>-ttl-30`) so the ipify geoip IP equals the browser exit IP; the
  original `_fresh_proxy()` used `-sid-<hex>`, which rotates per request (the solve still
  worked, but the geoip IP came from a different exit). The same service exposes `/http_post`
  so a Cloudflare Worker can send the signup `register` POST through a fresh ipfoxy exit IP
  (Workers hit "Too many signup attempts" after ~2 accounts on their shared egress).
- curl smoke test (sticky): `curl -x socks5h://customer-...-sessid-x-ttl-30:<pass>@gate-sg.ipfoxy.io:58688 https://api.ipify.org`
  (same command twice → same IP; `http://` works too; swap `sessid` for `sid` to rotate per request).

### op.wtf (residential, proxy.op.wtf:58996)

> **Outage 2026-12-23:** op.wtf timed out on `api.ipify.org` (15s, empty) and on
> `challenges.cloudflare.com` (20s) from the VPS → every solver explicit solve hung 150s+
> with no token and the generic solve timed out. The measurements below are historical;
> **health-check before use** (`curl -s -m 12 -x <proxy> https://api.ipify.org`) and switch
> the solver to ipfoxy SOCKS5 if it fails. The opencode-bridge config also still points at
> op.wtf — check its exit before blaming quota/429.

- Rotating: `http://res-any:<pass>@proxy.op.wtf:58996`
- Sticky: `http://res-any-sid-<id>:<pass>@proxy.op.wtf:58996`
- API test endpoint: `POST https://op.wtf/api/proxy-test` with header
  `x-api-key: <key>` and body `{"proxies":["http://res-any:<pass>@proxy.op.wtf:58996"]}`
  → `{alive, charged, dead, results:[{exit_ip, latency_ms, ok, status}]}`.
- Historical: worked from the Termux device and the VPS and was the proxy for the
  protoface full signup (signup → code → confirm → ensure → key → quota 50). Since the
  2026-12-23 outage (and the phone's carrier network could not reach it either) treat it
  as unreliable — health-check before use.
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

## ProxyConfig helpers (vidlark; nanobanana3/veo3 only partly)

- **vidlark only**: `ProxyConfig.from_url(url, sid)` strips an existing `-sid-<name>` (Aeon) OR matches
  ipfoxy `-sessid-<name>-ttl-NN` (replaces the name with the normalized sid, keeps `-ttl-NN`)
  before adding the per-account sticky id. Use the sticky `-sessid-` form for ipfoxy.
  (`nanobanana3`/`veo3` still use Aeon-style `-sid-`; veo3 is HTTP-only and has no bridge.)
- **vidlark only**: `ProxyConfig.browser_proxy` → direct browser proxy dict; for SOCKS5 it returns
  `{"server": "socks5://host:port", "username": ..., "password": ...}` (credentials split out).
  urllib keeps the local `Socks5HttpBridge` (`{"http": local, "https": local}`) — both exit via
  the same sticky session. Never put credentials into `server`, and do not send Camoufox through
  the HTTP bridge (LeakWarnings + cloudflare-trace IP check fails on ipfoxy HTTP).
- When the proxy probe fails, run direct and ignore an env `*_PROXY_SID` (only an explicit CLI
  `--proxy-sid` without a reachable proxy is an error).
- `socks5h://` URLs work for ipfoxy on the same port as HTTP (58688); preserve the scheme in
  curl/urllib style helpers.
- Outage note: ipfoxy `gate-sg.ipfoxy.io:58688` (HTTP and SOCKS5) and op.wtf were unreachable
  from the VPS on 2026-12-23/24 while direct VPS requests worked.
