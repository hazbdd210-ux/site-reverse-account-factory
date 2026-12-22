# Full empirical investigation — opencode.ai free-tier 429 / #11 wall

**Date:** 2026-12-22 (UTC), test window 07:32:26Z–10:15:01Z (includes scheduled 09:40–10:15 probes)
**Host:** `root@ubuntu-32gb-hel1-2` (VPS IP `46.62.152.43`)
**Upstream:** `POST https://opencode.ai/inference/openai/v1/chat/completions`
**Model under test:** `deepseek-v4.1-flash-free` (plus `flint-v1.1-free` in Phase 7)
**UA:** `opencode/latest/3.0.0/cli`
**Proxy:** op.wtf sticky `res-any-sid-<id>@proxy.op.wtf:58996`; password redacted everywhere as `op-...REDACTED...`
**Harness:** `/root/tests/full_inv.mjs` — direct-to-upstream (bypasses bridge) except Phase 9, which is explicitly about bridge/Claude Code behavior. Every request logs `ts`, `exit_ip` (via `api.ipify.org` through the same sticky proxy sid), HTTP status, error type, `retry_after`, and response body path. Bridge config/auth token/proxy password are never written to logs.
**Rules followed:** no inference without measurement; 1 req/s minimum baseline; 10 s gap for slow tests; replicate ≥2×; wait for recovery; do not modify bridge config/service; redact proxy password.

> **Post-investigation addendum (2026-12-22, after this report):** the bridge defect identified below (one pinned SID per conversation) was fixed in `/opt/opencode-bridge/bridge.mjs`: on a 429 matching `FreeUsageLimitError|free usage limit`, `callUpstream` now calls `rotateSessionFor(key)` (fresh `sessionID()` stored back in the conversation cache, logged as `sid-rotate`) and continues to the next transport with a fresh sticky exit IP. Verified 20/20 sequential client 200s with zero 500s and two Claude Code 15-file E2E runs exiting 0 with no surfaced 500/429. Sections below describe the pre-fix behavior measured during the investigation.

---

## 1. Raw logs and response bodies (paths)

All direct-test logs are JSONL with one request record per line (plus occasional `start`/`summary`/`done` event lines). Response bodies are in the same phase directory. **Caveat:** the harness `seq` mode always writes bodies as `req-seq-<idx>.json` in the phase outdir, so for Phase 4 the three `seq` runs share `/tmp/inv/phase4/req-seq-*.json` (the last run, `rate_10s_50`, owns those bodies; the 1 s and 0.3 s runs were all 200 and their bodies were overwritten — their status/timing/IP records remain in their JSONL logs). All other phase runs have distinct body filenames.

| Phase | Log(s) / raw evidence | Response bodies |
|---|---|---|
| 0 Baseline | `/tmp/inv/phase0/health.json`, `/tmp/inv/phase0/config_redacted.json`, `/tmp/inv/phase0/sanity.jsonl` | `/tmp/inv/phase0/sanity-one-1.json` |
| 1 IP diversity | `/tmp/inv/phase1/sidmap.jsonl` (= `/tmp/inv/phase1/stdout.log`); ASN map `/tmp/inv/phase5/asn_map.json` | `/tmp/inv/phase1/req-seq-1..20.json` |
| 2 Replicate #11 + isolation | `/tmp/inv/phase2/reproA.jsonl`, `/tmp/inv/phase2/reproB.jsonl`; `/tmp/inv/phase2iso/probes.jsonl`; `/tmp/inv/phase2poison/probes.jsonl`; `/tmp/inv/phase2poison2/probes.jsonl` | `/tmp/inv/phase2/reproA-*.json`, `reproB-*.json`, `/tmp/inv/phase2iso/*.json`, `/tmp/inv/phase2poison/*.json`, `/tmp/inv/phase2poison2/*.json` |
| 3 Recovery | `/tmp/inv/phase3/poll_session_S0.jsonl`, `/tmp/inv/phase3/poll_ip_burn.jsonl`, `/tmp/inv/phase3/wall9_probe_0845.jsonl`, `/tmp/inv/phase3/wall8_probe_0910.jsonl`, `/tmp/inv/phase3/wall4_probe_0940.jsonl`, `/tmp/inv/phase3/S0_probe_0950.jsonl`, `/tmp/inv/phase3/burnip_probe_1005.jsonl`; `/tmp/inv/phase5/bellip_probe_1000.jsonl` | `/tmp/inv/phase3/poll_session_S0-poll_session-1..23.json`, `poll_ip_burn-poll_ip-1..19.json`, `*_probe_*-recovery-1.json`, `/tmp/inv/phase5/bellip_probe_1000-recovery-1.json` |
| 4 Rate vs count | `/tmp/inv/phase4/rate_1s_50.jsonl`, `rate_0p3s_50.jsonl`, `rate_10s_50.jsonl`, `slow_fixed_sid_10s.jsonl`; `/tmp/inv/phase4iso/iso_i29_ip.jsonl` | `/tmp/inv/phase4/req-seq-1..50.json` (last run = 10 s; see caveat), `/tmp/inv/phase4iso/*.json` |
| 5 ASN / Bearer | `/tmp/inv/phase5/asn_map.json`, `sample16.json`, `sample16_asn.json`, `sample32b.json`, `sample32b_asn.json`, `asn577_burn_ip.jsonl`, `asn577_other_ip_fresh_sid.jsonl`, `asn577_other_ip_v2.jsonl`, `asnB_fresh_ip.jsonl`, `asnB_fresh_ip_v2.jsonl` | `/tmp/inv/phase5/asn577_burn_ip-burn-1..41.json`, `*-other_ip-1.json`, `*-other_asn-1.json` |
| 6 SID burn | `/tmp/inv/phase6/burn_ip_fresh_sid.jsonl` | `/tmp/inv/phase6/burn_ip_fresh_sid-burn-1..41.json` |
| 7 Models | `/tmp/inv/phase7/models.jsonl` | `/tmp/inv/phase7/models-*.json` |
| 8 Replications | `/tmp/inv/phase8/rep2_fixed_sid.jsonl`, `rep2_post10_fresh.jsonl`, `rep3_fixed_sid.jsonl`, `rep3_post10_fresh.jsonl`, `rep4_fixed_sid.jsonl`, `rep5_fixed_sid.jsonl`; `/tmp/inv/phase8iso/isoA_locked_ip.jsonl`, `isoB_same_sid_fresh_ip.jsonl`, `isoC_control_fresh_sid_fresh_ip.jsonl`, `isoD_isoA_sid_again_fresh_ip.jsonl` | `/tmp/inv/phase8/*.json`, `/tmp/inv/phase8iso/*.json` |
| 9 Claude Code | `/tmp/run_cc_p9.sh`; `/tmp/cc-p9-15-out.log`, `-err.log`, `-summary.txt`, `-bridge.log`; `/tmp/cc-p9-45-out.log`, `-err.log`, `-summary.txt`, `-bridge.log`; dirs `/tmp/cc-p9-15`, `/tmp/cc-p9-45`; bridge source/log `/opt/opencode-bridge/bridge.mjs`, `/opt/opencode-bridge/bridge.log`; prior 60-file run `/tmp/claude-crossing-verdict.md` | stream-json logs above |
| 10 Direct | `/tmp/inv/phase10/direct_fresh_10plus9.jsonl`, `/tmp/inv/phase10/bridge_direct_fallback_0656.log`, `/tmp/inv/phase10/direct_probe_1015.jsonl` | `/tmp/inv/phase10/req-seq-1..19.json`, `direct_probe_1015-recovery-1.json` |

---

## 2. Phase-by-phase summary

### Phase 0 — Baseline verification

- `GET http://127.0.0.1:5052/health` → `ok: true`, `model: deepseek-v4.1-flash-free`, `proxy: true`, `auth: true`, `proxy_attempts: 7`, `attempt_timeout_ms: 8000` (`/tmp/inv/phase0/health.json`).
- Redacted config: `user_agent: opencode/latest/3.0.0/cli`, `proxy_attempts: 7`, `retries: 10`, `default_cooldown_ms: 900000`, proxy `http://op-...REDACTED...@proxy.op.wtf:58996` (`/tmp/inv/phase0/config_redacted.json`).
- Sanity direct request: **HTTP 200** at `07:32:26.452Z`, fresh SID `ses_d63559059ffeZ5qiWW4DWrGFuF`, exit IP `50.71.21.46` (`/tmp/inv/phase0/sanity.jsonl`).

### Phase 1 — Does the bridge actually produce 9 different exit IPs?

**Bridge code inspection (`/opt/opencode-bridge/bridge.mjs`):**
- `freshStickyProxy()` (lines 164–175) builds a **new random 12-char base62 sticky proxy id per call**: `baseUser-sid-<base62(12)>`.
- `callUpstream()` (line 594) pushes `PROXY_ATTEMPTS` (= 7) `{kind:"sticky", url:freshStickyProxy()}` transports, then 1 rotating, then 1 direct = **9 transports**.
- `upstreamHeaders(sid)` (lines 507–520) sends the **same upstream session id** in all four headers (`x-opencode-session`, `x-opencode-session-id`, `x-session-affinity`, `x-session-id`); `sessionId` comes from `sessionFor(conversationKey(req, body))` (line 802) and is **stable per conversation**.
- Bridge log for every failed Claude Code request shows exactly 9 attempts: 7 × `kind=sticky`, 1 × `kind=rotating`, 1 × `kind=direct`.

**Empirical direct SID→IP test (20 fresh sticky proxy sids, fresh valid CLI SID per request, 1 s gap):**
- `07:32:41.112Z`–`07:34:49.658Z`, 20/20 HTTP 200, **20/20 unique exit IPs**, **16 distinct ASNs** across 20 IPs, **zero repeated /24 subnets** (`/tmp/inv/phase1/sidmap.jsonl`, `/tmp/inv/phase5/asn_map.json`).
- ASNs observed: AS12322 Free SAS, AS12430 Vodafone ES, AS1267 Wind Tre, AS14593 SpaceX, AS15435 Delta Fiber NL, AS21928 T-Mobile USA, AS33915 Vodafone NL, AS35199 Enformatel PL, AS39835 goetel DE, AS50266 Odido NL, AS5089 Virgin Media, AS5410 Bouygues, AS5769 Videotron, AS577 Bell Canada, AS7922 Comcast, AS812 Rogers.

**Phase 1.3 caveat:** I did **not** add temporary IP-logging to `bridge.mjs` or restart the bridge (read-only/no-service-modification rule). Bridge-internal per-attempt IP logging is therefore not directly instrumented. What is measured: (a) the exact `freshStickyProxy()` construction replicated in the harness yields 20/20 unique IPs, and (b) the 9 wall attempts in Phase 2 `reproB` (9 fresh proxy sids) produced **9/9 unique IPs**. Combined with bridge code and bridge log attempt counts, the bridge's 9 transports are 9 distinct fresh proxy sids; the only exception is proxy mapping drift/collision (see Phase 8 rep3). The bridge does **not** rotate the upstream session ID — that is the real defect.

### Phase 2 — Replicate the #11 wall and measure IP per attempt

**2.1 `reproA` (control: fresh SID per request, 1 s gap):**
- `07:44:09.455Z`–`07:46:50.295Z`, **21/21 HTTP 200**, 20 unique exit IPs (only the deliberate `post_fresh_sid_same_ip` reused wall IP; all 21 request SIDs fresh). No wall.

**2.1 `reproB` (fixed SID across requests, mimicking bridge conversation; fresh proxy sticky sid/IP per request):**
- Fixed SID `ses_d6352fc9fffeg8D0rYTIPfcK1d`.
- Pre 1–10: **10/10 HTTP 200** at `07:35:17.459Z`–`07:36:10.813Z`, 10 unique exit IPs (`169.150.196.137`, `150.251.46.63`, `88.167.199.37`, `84.78.244.173`, `90.91.33.157`, `174.0.130.188`, `91.248.206.74`, `167.224.158.90`, `70.174.95.160`, `82.67.224.228`).
- Wall attempts 1–9: **9/9 HTTP 429 `FreeUsageLimitError`**, **9 unique exit IPs** (`185.120.83.70`, `185.205.156.134`, `109.95.141.193`, `158.47.228.83`, `78.30.80.166`, `64.218.229.245`, `173.91.221.7`, `86.103.56.105`, `94.73.38.223`); first 429 `07:36:15.844Z`, `retry-after: 4429` (range 3726–4429).
- Post fresh SID + fresh IP: **200** (`07:36:51.837Z`, `5.49.1.226`).
- Post fresh SID on wall attempt-1 IP `185.120.83.70`: **429 `FreeUsageLimitError`** `07:36:58.559Z`, `retry-after: 4014`.
- Raw: `/tmp/inv/phase2/reproB.jsonl`; bodies `reproB-pre-1..10.json`, `reproB-wall-1..9.json`, `reproB-post_*.json`.

**2.2 isolation probes:**
- `phase2iso`: fixed walled SID `ses_d6352fc9fffeg8D0rYTIPfcK1d` on a fresh IP `78.202.77.94` → **429 `FreeUsageLimitError`** ra 3943 (`07:37:32.406Z`); fresh SID on fresh IP `92.208.29.229` → **200** (`07:37:36.750Z`); fresh SID on walled IP `109.95.141.193` → **429** ra 4076; fresh SID on walled IP `78.30.80.166` → **429** ra 4387; fresh SIDs on fresh IPs `169.150.196.137`, `150.251.46.63`, `213.194.153.65` → **200**.
- `phase2poison`: fresh SID `92.237.155.23` → **200**; fixed walled SID on same IP → **429** ra 4420; fresh SID on same IP after 429 → **429** ra 4335; fresh SID again → **429** ra 3786. **A `FreeUsageLimitError` 429 poisons the exit IP for fresh SIDs.**
- `phase2poison2`: 5 consecutive fresh SIDs on `79.116.174.48` → 5×200; fixed walled SID on same IP → **429** ra 4079; fresh SID immediately after → **429** ra 4014; fresh SID again → **429** ra 4457. **Session lock alone does not poison IP until a FreeUsageLimitError 429 is actually returned; the 429 response locks the IP.**

### Phase 3 — Recovery timing

- **Session S0** (`ses_d6352fc9fffeg8D0rYTIPfcK1d`): first wall 429 `07:36:15.844Z`; polled every ~60 s `07:38:27.139Z`–`08:02:23.951Z` with a fresh proxy IP each time: **22 × 429 `FreeUsageLimitError`**, 1 × status 0 network abort (`07:58:51.153Z`, no HTTP), **0 × 200**. `retry-after` across polls 3617–4492 (does not decay). Last poll `08:02:23.951Z`, ra 3630. No recovery in 26m08s after T0 (poll window); last poll + 3630 s predicts 09:02:53.
- **Burned IP `31.220.145.39`** (per-IP burn, Phase 6 #41 429 at `07:43:33.649Z`): polled every ~60 s `07:44:01.871Z`–`08:02:38.763Z` with fresh SID each poll: **19/19 × 429 `FreeUsageLimitError`**, ra 3653–4310, **0 × 200**; no recovery in 19m05s of polling. Last poll `08:02:38.763Z`, ra 3677.
- **Quiet untouched-IP probes** (IP had produced its single FreeUsageLimitError wall-429 in Phase 2, then **zero requests** until probe; this avoids polling-refresh confounding):
  - Wall9 IP `94.73.38.223` (last 429 `07:36:47.551Z`, ra 4111, predicted 08:45:18): single probe `08:45:50.915Z` after **69m03s quiet** → **429 `FreeUsageLimitError`, ra 3636** (`/tmp/inv/phase3/wall9_probe_0845.jsonl`).
  - Wall8 IP `86.103.56.105` (last 429 `07:36:42.674Z`, ra 4162, predicted 08:46:04): single probe `09:10:18.327Z` after **93m36s quiet** → **429 `FreeUsageLimitError`, ra 3966** (`/tmp/inv/phase3/wall8_probe_0910.jsonl`).
  - Wall4 IP `158.47.228.83` (last 429 `07:36:25.835Z`, ra 4178, predicted 08:46:03): probe intended at 09:40 but **invalid** — the fixed proxy sid `0c1ba275449578b7` that mapped to `158.47.228.83` at 07:36 now resolved to a different IP `99.227.75.34` (sticky mapping changed by 2h03m36s). Result **200** on `99.227.75.34`, a fresh unpoisoned IP — not evidence about `158.47.228.83` (`/tmp/inv/phase3/wall4_probe_0940.jsonl`).
  - S0 session probe `09:50:01.390Z`: fixed SID S0, fresh proxy exit `76.33.49.18` → **429 `FreeUsageLimitError`, ra 3985**. This is **2h13m45s after the first wall (07:36:15.844Z)** and **1h47m37s after the last poll (08:02:23.951Z)**; session still locked (`/tmp/inv/phase3/S0_probe_0950.jsonl`).
  - Burned IP `31.220.145.39` probe `10:05:01.502Z` (proxy_sid `e4e10ba9fb81b537`) was **invalid** — sid now resolved to `2.4.35.236` (mapping changed by 2h24m40s); status **200** on that fresh IP, not the burned IP (`/tmp/inv/phase3/burnip_probe_1005.jsonl`).
  - Burned AS577 IP `206.172.248.9` probe `10:00:01.447Z` (proxy_sid `78713f5ed08a8702`) was **invalid** — sid had mapped to `206.172.248.9` at 07:34:37 and still did during 08:22–08:25 burn (stable ≥50m44s from creation at 07:34:37), but by 10:00 it resolved to `95.233.252.12` (mapping changed by 2h25m24s from creation); status **200** on that fresh IP, not the burned IP (`/tmp/inv/phase5/bellip_probe_1000.jsonl`).
  - Direct IP `46.62.152.43` probe `10:15:00.151Z`: **429 `FreeUsageLimitError`, ra 4467**, after **1h39m50s quiet** since last direct 429 `08:35:09.466Z`; direct IP has been observed locked from `06:53:55.550Z` through `10:15:00.151Z` (3h21m04s) (`/tmp/inv/phase10/direct_probe_1015.jsonl`).
- **Recovery-time finding:** `retry-after` is **not** the actual recovery time. Polling S0 for 20 min gives all 429; S0 is still 429 at 09:50 (2h13m45s after first wall); untouched wall8 IP still 429 after **93m36s quiet** even though its `retry-after` predicted recovery 24 min earlier; wall9 IP still 429 after 69m03s; direct IP still 429 after 1h39m50s quiet (3h21m of observed lock). Exact T1 (first 200 after a wall on the **same** IP/SID) has **not been observed** within the test window. The three 200s at 09:40/10:00/10:05 are **not recoveries**: they are fresh exit IPs reached after sticky-sid mapping drift (see §5 and §6 drift row), and they reinforce that fresh SID + fresh IP is always served.

### Phase 4 — Rate vs count test

All requests fresh SID per request unless stated; fresh proxy sticky sid per request.

| Test | Rate | Requests | Result |
|---|---|---|---|
| 4.1 `rate_1s_50` | 1 s | 50 | **49 × 200**, 1 × status 0 abort (no 429) (`07:47:25.464Z`–`07:53:36.055Z`, 50 unique IPs) |
| 4.2 `rate_10s_50` | 10 s | 50 | **48 × 200**, 1 × 429 `FreeUsageLimitError` (i=29 `08:08:54.823Z`, IP `175.110.114.91`, ra 4192), 1 × 429 `server_error` overload (i=32 `08:09:38.479Z`, IP `128.79.177.238`, ra 9) (`08:02:00.994Z`–`08:14:13.956Z`, 50 unique IPs) |
| 4.4 `rate_0p3s_50` | 0.3 s | 50 | **50/50 × 200** (`07:57:26.289Z`–`08:01:46.456Z`, 50 unique IPs) |
| 4.4 slow fixed SID | 10 s | 10 + wall | fixed SID `ses_d63412936ffekH6PR1`: **10 × 200** (`07:54:44.377Z`–`07:56:58.352Z`, 10 unique IPs), **#11 `07:57:03.017Z` → 429 `FreeUsageLimitError` ra 4400** IP `92.216.187.187`; post fresh SID+fresh IP `158.47.229.127` → **200**; post fresh SID same IP `92.216.187.187` → **429** ra 3730 |
| 4.4 follow-up i29 IP | — | 1 | re-probe `175.110.114.91` at `08:14:42.042Z` fresh SID → **429** ra 3841 (`/tmp/inv/phase4iso/iso_i29_ip.jsonl`): i29 was a pre-locked IP, not a rate wall |

**Conclusion:** rate does not matter. 0.3 s gap gave 50/50 200; 10 s gap still hit the #11 wall with a fixed SID; the only 429 in 10 s/1 s/0.3 s fresh-SID runs were a pre-existing IP lock and one transient overload. The wall is **count-based on session ID**, not burst protection.

### Phase 5 — ASN / Bearer public

- 5.1: 20 fresh exits mapped via ipinfo: **16 ASNs** (`/tmp/inv/phase5/asn_map.json`); additional samples `sample16_asn.json` (16 exits, 10 distinct orgs) and `sample32b_asn.json` (32 exits, 29 distinct orgs) confirm the pool spans many ASNs/countries, not one ASN.
- 5.3 burn ASN=A (AS577 Bell Canada) IP `206.172.248.9` (proxy_sid `78713f5ed08a8702`): **40 × 200** (`08:22:17.476Z`–`08:25:21Z`, fresh SID each, same IP), **#41 at `08:25:25.814Z` → 429 `FreeUsageLimitError` ra 4287**.
  - Same-ASN fresh IP: AS577 Bell IP `70.27.236.41` (proxy_sid `SbWPRjKZcqn3`, verified via ipify) at `08:27:56.886Z` fresh SID → **200**.
  - Different-ASN fresh IP: AS812 Rogers IP `99.234.213.77` (proxy_sid `zy3xkfufC3tV`) at `08:28:05.716Z` fresh SID → **200**.
  - Note: first same-ASN attempt `asn577_other_ip_fresh_sid.jsonl` was invalid because proxy sid `44fa8f4e3e181c69` returned Rogers `99.255.129.230` (AS812), not Bell; repeated with an ipify-verified Bell IP (`asn577_other_ip_v2.jsonl`).
  - First ASN-B attempt got overload `server_error` 429 ra 7 (`asnB_fresh_ip.jsonl`, IP `83.159.98.12`); retried fresh AS812 IP → 200 (`asnB_fresh_ip_v2.jsonl`).
- **Conclusion:** ASN is not the quota key. Same-ASN fresh IP and different-ASN fresh IP both 200 immediately after a 40-burn in ASN A. (Caveat: sticky proxy mappings are not permanent — measured stable at 50m44s, 69m03s, and 93m36s after sid creation, but changed by 2h03m36s–2h25m24s; always verify exit IP via ipify on the same sid before assigning ASN.)

### Phase 6 — Session-ID involvement

- 6.1 fixed SID on fixed IP `31.220.145.39` (proxy_sid `e4e10ba9fb81b537`), fresh SID each request: **40 × 200** (`07:40:21.580Z`–`07:43:33Z`), **#41 at `07:43:33.649Z` → 429 `FreeUsageLimitError` ra 3674** (`/tmp/inv/phase6/burn_ip_fresh_sid.jsonl`). This is the per-IP 40 cap (second independent burn; see also Phase 5.3).
- 6.2 fresh SID per request (1 s gap, fresh IP per request): Phase 4 `rate_1s_50` 49/50 200 + 1 status 0; `rate_0p3s_50` 50/50 200; `reproA` 21/21 200 — no 40 wall.
- Fixed SID across requests: wall at **#11** regardless of IP (Phase 2 `reproB`, Phase 4 slow 10 s, Phase 8 reps) — not at 40.
- **Conclusion:** SID choice is decisive. There are **two separate limits**: per exit IP **40** requests/window (shared across models), and per upstream session ID **10** upstream requests (the #11 wall). Fresh SID per request avoids #11 indefinitely on fresh IPs; fixed SID walls at 11.

### Phase 7 — Model independence

- On burned IP `31.220.145.39` (40×200 + #41 429 in Phase 6): `flint-v1.1-free`, fresh SID, same IP → **429 `FreeUsageLimitError` ra 4223** (`07:43:44.639Z`).
- Fresh IP `24.231.79.33`: `flint-v1.1-free` → **200** (`07:43:49.016Z`).
- Fresh IP `193.24.247.145`: `deepseek-v4.1-flash-free` → **200** (`07:43:55.354Z`).
- **Conclusion:** models share the same per-IP quota bucket (no per-model independence). A burned IP rejects other free models too; fresh IPs serve both.

### Phase 8 — Multiple replications (deterministic vs storm)

Fixed-SID #11 replication runs (1 s gap, fresh proxy sticky sid/IP per request; `reproB` from Phase 2 counts as run 1):

| Run | SID | Pre requests | Wall attempts 1–9 | Post fresh SID+fresh IP | Post fresh SID on wall1 IP | First 429 (T0) |
|---|---|---|---|---|---|---|
| Run 1 = `reproB` (07:35–07:36) | `ses_d6352fc9fffeg8D0rYTIPfcK1d` | 10/10 200 (10 unique IPs) | 9/9 429 FreeUsageLimitError (9 unique IPs) | 200 | 429 ra 4014 | `07:36:15.844Z` IP `185.120.83.70` ra 4429 |
| Run 2 = `rep2` (08:14–08:17) | (fixed, see log) | 10/10 200 (10 unique IPs) | 9/9 429 FreeUsageLimitError (9 unique IPs) | 200 | 429 ra 3765 | `08:16:27.952Z` IP `93.151.203.99` ra 4078 |
| Run 3 = `rep3` (08:18–08:19) | (fixed, see log) | pre1–6 200; **pre7 hit pre-locked IP `109.95.141.193` → 429 ra 4433**, locking the session; pre8–10 429 | wall 1–9 429 FreeUsageLimitError | 200 | 429 ra 4456 | `08:18:41.982Z` (pre7, confounded by old locked IP) |
| Run 4 = `rep4` (09:00–09:01) | (fixed, see log) | **8 × 200 + 2 × 429 `server_error`** (pre3 IP `200.13.204.102` ra 11; pre5 IP `85.87.216.29` ra 9) = 10 upstream requests | 9/9 429 FreeUsageLimitError (9 unique IPs) | 200 | 429 ra 4399 | `09:01:06.246Z` IP `142.116.78.184` ra 3758 |
| Run 5 = `rep5` (09:02–09:03) | (fixed, see log) | 10/10 200 (10 unique IPs) | 9/9 429 FreeUsageLimitError (9 unique IPs) | 200 | 429 ra 4209 | `09:03:02.537Z` IP `80.60.186.89` ra 4121 |

- **Clean 1 s replicates: 3/3 (reproB, rep2, rep5) hit the #11 wall deterministically**, each after exactly 10 × 200, each wall attempt 1–9 on 9 unique fresh IPs returning `FreeUsageLimitError` (ra ranges 3726–4429, 3763–4301, 3658–4374).
- `rep4` is the key counting test: 2 overload 429 `server_error` responses did **not** lock the session (pre4/pre6 after them returned 200), yet the session still walled at request #11 (`FreeUsageLimitError`) after **8×200 + 2 overload = 10 upstream requests** → the per-SID quota counts **every upstream request**, including overload 429s.
- `rep3` shows sticky mapping drift/collision: fresh proxy sid `a5a91ce021c7baea` landed on `109.95.141.193`, an IP already poisoned by wall attempt 3 of `reproB`; the resulting 429 locked the session at pre7, so wall attempts were all 429 but not a clean #11 count. This is a proxy-collision artifact, not a random storm.
- `rep2_post10_fresh` and `rep3_post10_fresh`: 10/10 200 each (fresh SID+fresh IP), confirming no global wall after each run.
- **Conclusion:** deterministic (3/3 clean, plus rep4 count-confirmed); not a random storm. Timing between walls is governed by when the 10th upstream request completes, not a time window.

### Phase 9 — Claude Code behavior under the wall

Runs against bridge `127.0.0.1:5052`, Claude Code **2.1.354** headless (`claude -p`), prompt: 1 Bash creating N files + N sequential Read calls, explicit no-parallel; `--tools "Bash,Read" --allowedTools "Bash,Read" --output-format stream-json --verbose`, timeout 540 s. Script `/tmp/run_cc_p9.sh`; run from cwd `/root/.claude/skills/site-reverse-account-factory` (cwd `/root` causes synthetic `unrecognized_model` rejection before any API call).

| Metric | 15-file run | 45-file run | Prior 60-file run (`/tmp/claude-crossing-verdict.md`) |
|---|---|---|---|
| Successful tool calls before wall | **9** (Bash + Read file-1..file-8) | **10** (Bash + Read file-1..file-9) | **10** (Reads) |
| Client requests to bridge | 20 (9×200 + 11×500) | 21 (10×200 + 11×500) | 21 (10×200 + 11×500) |
| Upstream requests in bridge log | **109** (9×200 + 1 timeout + 99×429) | **109** (10×200 + 99×429) | **109** (10×200 + 99×429) |
| Wall 429s in bridge log | **99** `FreeUsageLimitError` (77 sticky + 11 rotating + 11 direct) | **99** `FreeUsageLimitError` (77 sticky + 11 rotating + 11 direct) | — |
| First wall upstream 429 | `08:46:39.047Z` | `08:53:35.083Z` | — |
| Last successful 200 | `08:46:37.335Z` | `08:53:33.048Z` | — |
| First client 500 | `08:46:50.901Z` | `08:53:48.420Z` | — |
| Last client 500 | `08:52:30.992Z` | `08:59:10.603Z` | — |
| 500 start intervals | 13.7, 14.9, 16.1, 25.5, 22.8, 30.7, 53.8, 53.2, 55.0, 54.2 s | 12.0, 18.2, 16.7, 19.7, 22.0, 35.9, 51.0, 48.9, 48.1, 49.6 s | ~5m44s wall window (last 500 06:59:39.741Z after last 200 06:53:42.756Z; total 383 s, exit 1) |
| Wall wait (last 200 → last 500 end) | **353.7 s** (first 429 → last 500 end 351.9 s) | **337.6 s** (first 429 → last 500 end 335.5 s) | ~383 s total |
| Total process duration / exit | **391 s**, exit **1** | **365 s**, exit **1** | ~383 s, exit 1 |
| Message shown | `API Error: 500 upstream free-tier quota exhausted on every fresh proxy exit for deepseek-v4.1-flash-free; retry shortly. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:5052).` | same | same |

- **Retry behavior:** Claude Code silently retried: **11 client requests received HTTP 500** (1 initial + 10 retries; 10 inter-500 gaps), then exited **code 1** with the generic `API Error: 500` text. No `rate_limit_error` UI, no "switch model" prompt, no 429 message (the bridge maps all 9-transport 429 to HTTP 500 `api_error` + `x-should-retry: true`).
- **Why 9/10 tool calls:** CC15's request #3 had a **10.0 s upstream timeout** on sticky attempt 1 (`08:46:18.856Z status=0 ms=10001 code=timeout`), then attempt 2 returned 200. That timeout consumed one of the session's 10 upstream request slots; 9 × 200 + 1 timeout = 10 upstream requests → next request walled. CC45 had 10 × 200 and walled on request #11.
- **Does wall clear if we wait?** Not within CC's retry window (~5.5–5.9 min of 500s). Recovery probes show locks persist: the S0 walled session ID still returned 429 at `09:50:01.390Z` (2h13m45s after its first wall, 1h47m37s after last poll); untouched locked IP `86.103.56.105` still returned 429 after 93m36s quiet; direct IP still 429 at `10:15:00.151Z`. Wall did not clear. (Full details §5.)
- **Tool result state:** files were created by the initial Bash in all runs (15/45 files exist in `/tmp/cc-p9-15`, `/tmp/cc-p9-45`); the model stopped reading after the wall.

### Phase 10 — Direct upstream (no proxy)

- Direct VPS IP `46.62.152.43` was already returning `FreeUsageLimitError` via the bridge's direct fallback at least from `06:53:55.550Z` through `06:59:39.740Z` (`/tmp/inv/phase10/bridge_direct_fallback_0656.log`; 11 direct-fallback 429s 06:53–06:59). Then no direct traffic until the Phase 10 test.
- Phase 10.1 sequence: 19 requests (intended 10 pre + 9 wall), **fresh valid SID per request**, 1 s gap, direct (no proxy), `08:34:45.575Z`–`08:35:09.466Z`: **19/19 HTTP 429 `FreeUsageLimitError`**, `retry-after` 3640–4407, all from IP `46.62.152.43` (`/tmp/inv/phase10/direct_fresh_10plus9.jsonl`, bodies `req-seq-1..19.json`). This was after **95m06s quiet** since the last direct 429 at `06:59:39.740Z` (and >100 min since first observed direct 429).
- **10.2:** Does the wall happen at #11 direct? **Untestable with current setup** — the direct VPS IP is already locked from the start, so every request (including #1) is 429; no fresh-count baseline exists. What is measured: direct fresh SID request #1 is 429 (same FreeUsageLimitError), so the direct IP lock is gateway-side, not proxy-related. The `10:15:00.151Z` direct probe (`/tmp/inv/phase10/direct_probe_1015.jsonl`) returned **429 `FreeUsageLimitError`, ra 4467**, on IP `46.62.152.43` after **1h39m50s quiet** since the `08:35:09.466Z` test (and observed locked from `06:53:55.550Z` through `10:15:00.151Z` = **3h21m04s**). No fresh direct-IP baseline exists within the time budget, so a direct 10+9 rerun could not be performed.

---

## 3. Hypotheses A–F — verdicts and evidence

| Hypothesis | Verdict | Evidence |
|---|---|---|
| **A) Bridge bug — the 9 "fresh" sticky SIDs may not actually produce 9 different exit IPs** | **REFUTED** | Phase 1: 20 fresh sticky sids → 20/20 unique exit IPs, 16 ASNs, no repeated /24. Phase 2 reproB: 10 pre IPs unique, 9 wall IPs unique. Phase 8 rep2/rep4/rep5: 9/9 unique wall IPs each; 20 unique IPs per run. Code `freshStickyProxy()` line 166 + `callUpstream` line 594 generates 7 fresh sticky sids per request; bridge logs confirm 9 attempts (7 sticky + rotating + direct). Caveat: bridge-internal IP logging was not added (read-only), but equivalent direct harness + code + logs establish distinct sids/IPs; proxy drift can cause collisions (rep3), not a bridge bug in normal operation. |
| **B) Per-subnet / per-ASN limit** | **REFUTED** | Phase 1: 20 exits across 16 ASNs, no shared /24. Phase 5.1: 20 exits 16 ASNs; sample32b 32 exits 29 orgs. Phase 5.3: burned AS577 Bell IP `206.172.248.9` (40×200, #41 429 ra 4287); fresh same-ASN AS577 IP `70.27.236.41` → **200** at 08:27:56; fresh AS812 Rogers `99.234.213.77` → **200** at 08:28:05. ASN does not reset/share quota. |
| **C) Global account limit (~200 total)** | **REFUTED** | 506 direct request records total: **365 × 200**, 135 × 429 FreeUsageLimitError, 4 × overload 429, 2 × status 0, across **358 unique exit IPs**; no global wall observed. Immediately after every wall, fresh SID + fresh IP → **200** (reproB 07:36:51; slow 07:57:04; rep2 08:17:03; rep5 09:03:33). Fresh SID per request runs: reproA 21/21 200; Phase 4 0.3 s 50/50 200, 1 s 49/50 200 (+1 abort), 10 s 48/50 200 (+1 pre-locked IP 429, +1 overload). |
| **D) Burst rate limit (Claude Code sends faster)** | **REFUTED** | Phase 4: 0.3 s gap 50/50 200; 1 s gap 49/50 200 (+1 network abort, 0 quota 429); 10 s gap 48/50 200 (only 1 pre-locked IP 429 + 1 overload 429). Fixed SID at 10 s gap still 10×200 then #11 429 ra 4400 (slow_fixed_sid_10s). CC's own request cadence is ~3–14 s between tool calls, yet walls at #11. Count-based, not rate. |
| **E) Session-ID based limit** | **CONFIRMED** | Exact 10 upstream requests per fixed SID → #11 429 FreeUsageLimitError on fresh exit IPs: clean replicates reproB, rep2, rep5 (10×200 then wall 1–9 all 429 on 9 unique IPs); slow 10 s fixed SID same; rep4 shows 8×200 + 2 overload 429 = 10 upstream requests then wall at #11; CC15 shows 9×200 + 1 timeout = 10 upstream requests then wall. Fresh SID per request never walls (reproA 21/21; Phase 4 147/150 200, other 3 = 1 network abort status 0 + 1 pre-locked-IP 429 + 1 overload 429). Isolation isoA–D: walled SID `ses_d63300000ffeIsolationSidA1` → 429 on locked IP `93.151.203.99` ra 3738, then same SID on fresh IP `88.174.131.57` → 429 ra 3736, later fresh IP `185.42.0.49` → 429 ra 4480; control fresh SID+fresh IP `87.74.36.147` → 200. |
| **F) Something else** | **CONFIRMED** (specific mechanisms below) | (1) `FreeUsageLimitError` 429 locks **both** the exit IP and the session ID (Phase 2 poison/iso; Phase 8 isoA–D). (2) Per-IP quota **40** shared across free models (Phase 5.3 + Phase 6 burns; Phase 7 flint 429 on burned IP, 200 on fresh IP). (3) `retry-after` 3600–4500 is randomized/advisory, not actual recovery: polling 20 min all 429; untouched wall IPs still 429 after 69m03s and 93m36s quiet despite predicted ~08:46 recovery; S0 session still 429 at 2h13m45s; direct IP still 429 after 1h39m50s quiet (locked observed 3h21m04s). (4) Overload `server_error` 429 does **not** lock session/IP and is retryable (rep4 pre3/pre5 then pre4/pre6 200; Phase 4 i32; ASN-B first try). (5) Bridge pins one upstream SID per conversation (`sessionFor(conversationKey(req, body))` line 802) and rotates only fresh sticky exit IPs per attempt, so after #11 every attempt reuses the locked SID; each 429 also poisons that attempt's fresh IP. Bridge maps all-9 429 to HTTP 500 `api_error` + `x-should-retry: true`; CC retries 11×500. (6) Sticky proxy sid→exit-IP mapping is long-lived but not permanent: measured stable at 22m17s, 50m44s, 69m03s, and 93m36s, then changed by the next probe at 2h03m36s–2h25m24s; a fresh sticky sid can also resolve to a previously poisoned IP (rep3 pre7 `109.95.141.193`, which was reproB wall3's IP) or to an IP of a different ASN than intended (Phase 5 first same-ASN attempt resolved to Rogers `99.255.129.230`). |

---

## 4. Exact mechanism of the #11 wall

1. **Upstream quota is keyed by session ID with a limit of 10 upstream HTTP requests.** The gateway accepts 10 requests on one valid `ses_...` ID (regardless of exit IP and regardless of spacing — 10 s gap still walls at #11) and returns `HTTP 429 FreeUsageLimitError` on the 11th. Every upstream request on the SID counts, including attempts that time out before headers (CC15: 9×200 + 1 timeout = 10 → next request walled) and overload `server_error` 429s (rep4: 8×200 + 2 overload = 10 → next request walled). Overload 429s do not themselves lock the session; the 11th-request quota 429 does.
2. **A `FreeUsageLimitError` 429 also poisons the exit IP and the session ID.** After the first quota 429: (a) the same SID gets 429 on any fresh IP (isoB/isoD; S0 polls 22×429 on 23 fresh IPs); (b) the exit IP gets 429 for any fresh SID (Phase 2 poison; post-wall same-IP probe in every replicate). Overload `server_error` 429 has neither lock effect.
3. **Bridge behavior turns this into a persistent wall.** For each Claude Code request, the bridge computes `sessionId = sessionFor(conversationKey(req, body))` (one stable upstream SID per conversation; `SESSION_KEEP=256`) and passes it to `callUpstream`, which tries 7 fresh sticky proxy exits + 1 rotating + 1 direct, **reusing the same `sessionId` on all 9 attempts** (`upstreamHeaders(sessionId)`). Request #11 on that conversation is rejected by the per-SID quota on attempt 1; the returned 429 locks that SID (and that attempt's exit IP), so attempts 2–9 on fresh IPs are also rejected. After all 9 fail, the bridge returns HTTP 500 `api_error` with `x-should-retry: true` (message: `upstream free-tier quota exhausted on every fresh proxy exit for deepseek-v4.1-flash-free; retry shortly...`).
4. **Claude Code retries silently into the same locked SID.** It receives 11 × HTTP 500 (1 initial + 10 retries) over ~5.5–5.9 min, each triggering 9 more upstream attempts (99 upstream 429s per run; 11 × 9 = 99), then exits code 1 with the generic `API Error: 500 ...` message. The session never recovers during the retry window because the SID lock persists (and the IP locks accumulate); new conversations get a new SID and immediately work on a fresh IP.
5. **Separate per-IP wall (40 requests):** Independent of the SID quota, one exit IP is allowed 40 requests per window across all free models; #41 returns `FreeUsageLimitError` and locks the IP. Because the bridge uses a fresh sticky IP per attempt, a normal conversation does not accumulate 40 requests on one IP; the #11 wall is the SID quota, not the per-IP 40 cap.

---

## 5. Recovery probes

All probes after Phase 3 were done with one request to the fixed IP/SID under test, checking the actual `exit_ip` via ipify so that a drifted proxy sid could not be mistaken for the intended IP. Raw logs: `/tmp/inv/phase3/wall9_probe_0845.jsonl`, `/tmp/inv/phase3/wall8_probe_0910.jsonl`, `/tmp/inv/phase3/wall4_probe_0940.jsonl`, `/tmp/inv/phase3/S0_probe_0950.jsonl`, `/tmp/inv/phase5/bellip_probe_1000.jsonl`, `/tmp/inv/phase3/burnip_probe_1005.jsonl`, `/tmp/inv/phase10/direct_probe_1015.jsonl`.

| Probe target | Locked at (last 429 before probe) | Quiet time at probe | Probe time | Exit IP verified | Result | Valid? |
|---|---|---|---|---|---|---|
| reproB wall9 IP `94.73.38.223` (via proxy_sid `95a06cea00ce81cb`, new SID `ses_d63125cddffeEkgBprnVf69b7q`) | `07:36:47.551Z` (ra 4111, predicted `~08:45:18Z`) | **69m03s** | `08:45:50.915Z` | `94.73.38.223` (same) | **429 `FreeUsageLimitError` ra 3636** | Yes |
| reproB wall8 IP `86.103.56.105` (via proxy_sid `73a82252fca74233`, new SID `ses_d62fbfa9affee3FG6VFPccJWJx`) | `07:36:42.674Z` (ra 4162, predicted `~08:46:04Z`) | **93m36s** | `09:10:18.327Z` | `86.103.56.105` (same) | **429 `FreeUsageLimitError` ra 3966** | Yes — longest clean quiet-time bound |
| reproB wall1 / S0 session ID `ses_d6352fc9fffeg8D0rYTIPfcK1d` (fresh proxy_sid `7fcc3d9abaf6cb73`, new exit IP) | first wall `07:36:15.844Z`; last poll `08:02:23.951Z` (status 0) | **2h13m45s** since first wall; **1h47m37s** since last poll | `09:50:01.390Z` | `76.33.49.18` | **429 `FreeUsageLimitError` ra 3985** | Yes — SID lock still active >2h13m |
| reproB wall4 IP `158.47.228.83` (via proxy_sid `0c1ba275449578b7`, same SID `ses_d62e0c1e0ffeM6vz5l47zY0mD5`) | `07:36:25...Z` (wall4 429) | 2h03m36s | `09:40:02.135Z` | **`99.227.75.34`** (different IP) | **200** | **No — invalid**: the proxy sid no longer mapped to `158.47.228.83`; the 200 is a fresh unpoisoned IP, not evidence about wall4's IP |
| Phase 5.3 AS577 Bell wall IP `206.172.248.9` (via proxy_sid `78713f5ed08a8702`, same SID `ses_d62ce7242ffev6vOc66B60fb2P`) | `08:25:25.814Z` (#41 429 ra 4287) | 1h34m36s | `10:00:01.447Z` | **`95.233.252.12`** (different IP) | **200** | **No — invalid**: sid mapping had drifted (created `07:34:37Z`, held through `08:25:21Z` = 50m44s, changed by `10:00:01Z` = 2h25m24s after creation) |
| Phase 6 burned IP `31.220.145.39` (via proxy_sid `e4e10ba9fb81b537`, same SID `ses_d62c9dc61ffei38v3Efmb2PYDv`) | `07:43:33.649Z` (#41 429 ra 3674) | 2h21m28s | `10:05:01.502Z` | **`2.4.35.236`** (different IP) | **200** | **No — invalid**: sid mapping had drifted (created `07:40:21Z`, held through `08:02:38Z` = 22m17s, changed by `10:05:01Z` = 2h24m40s after creation) |
| Direct VPS IP `46.62.152.43` (no proxy, new SID `ses_d62c0b737ffekJds1GzA8jvFFg`) | last direct request `08:35:09.466Z` (test); first observed direct 429 `06:53:55.550Z` | **1h39m50s** since test; **3h21m04s** since first observed | `10:15:00.151Z` | `46.62.152.43` (direct) | **429 `FreeUsageLimitError` ra 4467** | Yes — direct IP lock still active after 3h21m observed |

**Recovery-time finding:** exact recovery time T1 was **not observed** for any locked IP or SID within the test window. Lower bounds measured: untouched locked IP still 429 after **>93m36s** of quiet (wall8, predicted recovery ~08:46 by its `retry-after`, still 429 at 09:10); locked session ID still 429 **>2h13m45s** after first wall; direct IP still 429 with **3h21m04s** of observed lock (1h39m50s quiet since the 08:35 test). The two-hour-scale persistence and the random 3600–4500 `retry-after` across all 429s confirm `retry-after` is not a real recovery timer. The 200s at 09:40, 10:00, and 10:05 are **not recoveries**: in all three the fixed proxy sid had drifted to a different, fresh exit IP, which returned 200 as expected for any fresh IP. Sticky-sid mapping drift itself was measured: stable at 22m17s, 50m44s, 69m03s, and 93m36s; changed by the next observation at 2h03m36s–2h25m24s after creation. Fixed-sid recovery probes after ~1.5–2h are therefore unreliable unless the exit IP is verified on the same sid at probe time.

---

## 6. Exact numbers

| Quantity | Measured value | Evidence |
|---|---|---|
| **Per-IP quota** | **40 requests per exit IP per window**, shared across free models (`flint`, `deepseek`, etc.) | Two independent burns: `31.220.145.39` 40×200 07:40:21–07:43:33, #41 07:43:33.649 429 ra 3674 (Phase 6); `206.172.248.9` 40×200 08:22:17–08:25:21, #41 08:25:25.814 429 ra 4287 (Phase 5.3). Prior same-day test 05:41 on `88.165.115.171` also 40×200 → #41 429. Phase 7 flint on burned `31.220.145.39` → 429 ra 4223; flint fresh `24.231.79.33` → 200; deepseek fresh `193.24.247.145` → 200. Note: `206.172.248.9` had 1×200 at 07:34:37 (Phase 1) and then 40×200 at 08:22–08:25 = 41 successes over 50m48s, so the count window reset between 07:34 and 08:22 (exact window boundary/length not tested). |
| **Global quota** | **None observed** | 506 direct records: 365×200, 135 FreeUsageLimitError, 4 overload, 2 status0; 358 unique exit IPs. Fresh SID + fresh IP immediately 200 after every wall (reproB, slow, rep2, rep5); fresh-SID runs 21/21, 50/50, 49/50, 48/50. |
| **Per-SID quota** | **10 upstream requests per SID**, then #11 429 `FreeUsageLimitError`; counts timeouts and overload 429s | reproB/rep2/rep5 10×200 → #11 wall; slow fixed SID 10×200 (10 s gap) → #11; rep4 8×200+2 overload → #11; CC15 9×200+1 timeout → wall; fresh SID per request never walls. |
| **Recovery time** | **Exact T1 not observed**; lower bounds: untouched locked IP still 429 after **>93m36s quiet** (wall8 `86.103.56.105` at 09:10:18); locked SID still 429 **>2h13m45s** after first wall (S0 at 09:50:01); direct IP still 429 with **3h21m04s** observed lock; `retry-after` 3600–4500 is random/advisory and not the recovery time | Phase 3; §5 probes; wall9 69m03s quiet still 429. `retry-after` observed range across all 429s: 3615–4493 (no decay while polling). |
| **Rate sensitivity** | **No** — 10 s gap does not help; 0.3 s gap does not hurt | Phase 4: 0.3 s 50/50 200; 1 s 49/50 200 (+1 abort); 10 s 48/50 200 (+1 pre-locked IP 429, +1 overload); fixed SID 10 s → #11 wall. |
| **ASN sensitivity** | **No** — same-ASN fresh IP gets 200 after burn; different-ASN fresh IP gets 200 | Phase 1 16 ASNs/20 exits; Phase 5.3 AS577 burn → fresh AS577 `70.27.236.41` 200; fresh AS812 `99.234.213.77` 200. |
| **SID sensitivity** | **Yes** — fixed SID walls at #11; fresh SID per request never walls | Phase 2/4/6/8; isoA–D. |
| **Model independence** | **No** — free models share the per-IP bucket | Phase 7: burned IP `31.220.145.39` flint 429 ra 4223; fresh IP flint 200; fresh IP deepseek 200. |
| **Direct-IP behavior** | **Locked `FreeUsageLimitError`**; 19/19 fresh-SID direct requests 429 ra 3640–4407 at 08:34:45 after 95m06s quiet; 10:15 probe still 429 ra 4467 after 1h39m50s quiet; observed locked `06:53:55.550Z`–`10:15:00.151Z` (3h21m04s) | Phase 10; `bridge_direct_fallback_0656.log`; `direct_fresh_10plus9.jsonl`; `direct_probe_1015.jsonl`. #11 direct test untestable due to pre-existing IP lock. |
| **Overload 429** | Transient `server_error`, ra ~7–11; does **not** lock session or IP; still counts toward the SID's 10-request quota | rep4 pre3/pre5 then pre4/pre6 200; Phase 4 i32 ra 9; ASN-B ra 7 then fresh IP 200. |
| **Sticky proxy mapping** | Long-lived but not permanent: stable at 22m17s–93m36s after sid creation; changed by 2h03m36s–2h25m24s in all observed cases. Verify exit IP via ipify on the same sid; fresh sid can collide with a previously poisoned IP | wall4 sid `0c1ba275449578b7`: `158.47.228.83` at 07:36:25 → `99.227.75.34` at 09:40:02; Bell sid `78713f5ed08a8702`: `206.172.248.9` through 08:25:21 → `95.233.252.12` at 10:00:01; burn sid `e4e10ba9fb81b537`: `31.220.145.39` through 08:02:38 → `2.4.35.236` at 10:05:01; rep3 pre7 fresh sid `a5a91ce021c7baea` → `109.95.141.193` (reproB wall3 IP, previously poisoned); Phase 5 fresh sid `44fa8f4e3e181c69` → Rogers `99.255.129.230`. |

---

## 7. Claude Code behavior under wall — summary

- **Retry count:** 11 client requests received HTTP 500 (1 initial + 10 silent retries; 10 retry intervals). Each 500 was produced after 9 upstream attempts; 11 × 9 = **99 upstream `FreeUsageLimitError` 429s** per run (CC15 additionally had 1 timeout on an earlier successful request; total upstream attempts 109 = 9×200 + 1 timeout + 99×429; CC45 109 = 10×200 + 99×429).
- **Total wait:** CC15 last successful 200 `08:46:37.335Z` → final 500 `08:52:30.992Z` = **353.7 s** (first 429 attempt `08:46:39.047Z` → final 500 end = **351.9 s**); CC45 last 200 `08:53:33.048Z` → final 500 `08:59:10.603Z` = **337.6 s** (first 429 `08:53:35.083Z` → final = **335.5 s**). Process durations 391 s and 365 s.
- **Exit code:** **1** (both runs; no hang; no timeout 124).
- **Message shown:** `API Error: 500 upstream free-tier quota exhausted on every fresh proxy exit for deepseek-v4.1-flash-free; retry shortly. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:5052).`
- **No** `rate_limit_error` UI, no model-switch prompt, no 429 text. Wall did not clear during the ~5.5–5.9 min retry window; session lock persists (S0's locked SID still returned 429 at 09:50:01.390Z, 2h13m45s after the first wall; see §5).

---

## 8. ONE-PARAGRAPH TRUTH

**The #11 wall is caused by an upstream per-session-ID quota of 10 HTTP requests on the OpenCode free gateway combined with the bridge reusing one stable upstream session ID per Claude Code conversation across every retry/transport.** The gateway allows exactly 10 upstream requests on one `ses_...` ID (counting timeouts and overload 429s), and the 11th request returns `HTTP 429 FreeUsageLimitError` regardless of exit IP; that 429 additionally locks both the session ID and the exit IP that received it. The bridge (`sessionFor(conversationKey(req, body))`, line 802) pins one session ID per conversation while rotating only fresh sticky proxy exit IPs (`freshStickyProxy()`, 7 sticky + rotating + direct = 9 transports), so request #11 fails on all 9 fresh IPs with the same locked SID, and each failed attempt poisons another fresh exit IP; the bridge then maps the all-9 429 to HTTP 500 `api_error` + `x-should-retry: true`, and Claude Code silently retries 10 times (11 client 500s, 99 upstream 429s, ~336–354 s) before exiting 1 with the generic `API Error: 500 ...` message. **The #11 wall itself is per-session (not global, not burst-rate, not a random storm, not per-ASN, not per-model) and proxy rotation cannot help because the quota key is the session ID, which the bridge reuses on every attempt, and each 429 also locks the fresh IP it was sent from; a separate per-IP limit of 40 requests per window shared across free models also exists, and every `FreeUsageLimitError` 429 locks both the exit IP and the session ID. The real limits are: per-IP = 40 requests per window shared across all free models (fresh IP or fresh SID per request avoids it until 40 requests hit one IP), per-SID = 10 upstream requests (the #11 wall; fresh SID per request avoids it indefinitely on fresh IPs), global = none observed (365×200 across 358 IPs), recovery = exact T1 not observed: a locked session ID still returned 429 after 2h13m45s, an untouched locked IP after 93m36s of quiet, and the direct IP was observed locked for 3h21m04s; `retry-after` 3600–4500 is randomized/advisory and not the true recovery time, and sticky proxy sid→IP mappings survived 22m–94m then drifted by 2h03m–2h25m, so fixed-sid recovery probes must verify the exit IP. To make Claude Code sessions survive beyond 10 upstream requests, the bridge must stop pinning one upstream session ID per conversation: rotate to a fresh upstream session ID (with a fresh exit IP) at least every 10 upstream requests / per request or per short turn, handle the 10-request per-SID quota and the 40-request per-IP quota separately, and on `FreeUsageLimitError` treat both the SID and the exit IP as locked (do not retry the same SID on fresh IPs; surface the lock or rotate both SID and IP).**

---

## 9. Success criteria checklist

- [x] **Phase 1:** confirmed whether bridge actually produces 9 different IPs per failed attempt — 20/20 unique IPs (16 ASNs) for fresh sticky sids; 9/9 unique wall-attempt IPs in reproB; bridge code generates 7 fresh sticky sids + rotating + direct = 9 transports. *Caveat: bridge-internal per-attempt IP logging was not added (read-only/no service modification); confirmation uses bridge code + bridge logs + equivalent direct harness.*
- [x] **Phase 2:** exact per-attempt IP log for the #11 wall — `reproB` pre 10 unique IPs, wall 9 unique IPs, first 429 `07:36:15.844Z` IP `185.120.83.70` ra 4429; post fresh SID+fresh IP 200, post fresh SID same IP 429.
- [~] **Phase 3:** exact recovery time (to the second) — **not observed** (not measurable within the time budget; T1 > window for every lock tested): polling S0 20 min all 429; untouched wall IPs still 429 after 69m03s and 93m36s quiet despite `retry-after` predicting ~08:45–08:46; locked S0 session still 429 at 09:50:01 (2h13m45s after first wall); direct IP still 429 at 10:15:00 (3h21m04s observed lock). `retry-after` 3600–4500 does not predict recovery. The 09:40/10:00/10:05 probes that returned 200 were on drifted proxy sids resolving to different fresh IPs and are not recoveries.
- [x] **Phase 4:** rate sensitivity — 0.3 s 50/50 200; 1 s 49/50 200 (+1 abort); 10 s 48/50 200 (+1 pre-locked IP 429, +1 overload); fixed SID at 10 s walls at #11 → count-based, not rate.
- [x] **Phase 5:** ASN sensitivity — 16 ASNs/20 exits; burned AS577 IP 40×200; fresh same-ASN AS577 IP 200; fresh AS812 IP 200 → ASN does not reset/share.
- [x] **Phase 6:** SID sensitivity — fixed SID #11 wall; fresh SID per request 40+ no wall; per-IP 40 measured on fixed IP.
- [x] **Phase 7:** model independence — shared per-IP bucket; burned IP flint 429 ra 4223; fresh IP flint 200; fresh IP deepseek 200.
- [x] **Phase 8:** 3 replications — 3/3 clean fixed-SID runs hit #11 wall deterministically (reproB, rep2, rep5); rep4 count-confirmed (8×200 + 2 overload = 10 → #11 wall); rep3 confounded by proxy drift collision.
- [x] **Phase 9:** Claude Code behavior — 11×500, 99 upstream 429s, 336–354 s wall wait, exit 1, generic API Error 500; wall did not clear during retry window.
- [x] **Phase 10:** direct-IP comparison — 19/19 fresh-SID direct requests 429 `FreeUsageLimitError` ra 3640–4407 at 08:34:45 after 95m06s quiet; direct probe at 10:15:00.151 still 429 ra 4467 after 1h39m50s quiet (observed locked 06:53:55–10:15:00 = 3h21m04s); #11 direct test untestable with current setup (pre-existing direct IP lock, no fresh baseline).
- [x] **Verdict paragraph is definitive** — §8.

---

## 10. Final recovery probe results (09:40–10:15 UTC)

All scheduled probes completed; details and validity analysis in §5. Summary:

| Time (UTC) | Target | Verified exit IP | HTTP / error | Retry-After | Quiet time | Valid | Raw log |
|---|---|---|---|---|---|---|---|
| `08:45:50.915` | reproB wall9 IP `94.73.38.223` | `94.73.38.223` | 429 `FreeUsageLimitError` | 3636 | 69m03s | Yes | `/tmp/inv/phase3/wall9_probe_0845.jsonl` |
| `09:10:18.327` | reproB wall8 IP `86.103.56.105` | `86.103.56.105` | 429 `FreeUsageLimitError` | 3966 | 93m36s | Yes | `/tmp/inv/phase3/wall8_probe_0910.jsonl` |
| `09:40:02.135` | reproB wall4 IP `158.47.228.83` via sid `0c1ba275449578b7` | `99.227.75.34` (drifted) | 200 | — | 2h03m36s | **No** (lost IP mapping) | `/tmp/inv/phase3/wall4_probe_0940.jsonl` |
| `09:50:01.390` | S0 session ID `ses_d6352fc9fffeg8D0rYTIPfcK1d` | `76.33.49.18` (fresh IP) | 429 `FreeUsageLimitError` | 3985 | 2h13m45s after first wall; 1h47m37s after last poll | Yes | `/tmp/inv/phase3/S0_probe_0950.jsonl` |
| `10:00:01.447` | AS577 Bell IP `206.172.248.9` via sid `78713f5ed08a8702` | `95.233.252.12` (drifted) | 200 | — | 1h34m36s | **No** (lost IP mapping) | `/tmp/inv/phase5/bellip_probe_1000.jsonl` |
| `10:05:01.502` | Phase 6 burned IP `31.220.145.39` via sid `e4e10ba9fb81b537` | `2.4.35.236` (drifted) | 200 | — | 2h21m28s | **No** (lost IP mapping) | `/tmp/inv/phase3/burnip_probe_1005.jsonl` |
| `10:15:00.151` | Direct IP `46.62.152.43` (no proxy) | `46.62.152.43` | 429 `FreeUsageLimitError` | 4467 | 1h39m50s since 08:35 test; 3h21m04s observed lock | Yes | `/tmp/inv/phase10/direct_probe_1015.jsonl` |

**Net result:** no recovery was observed. Exact recovery time T1 remains unmeasured; all valid probes show `FreeUsageLimitError` locks still active (session >2h13m45s, untouched IP >93m36s quiet, direct IP 3h21m04s observed). The three 200 responses were served to fresh exit IPs after sticky-sid mapping drift and confirm only that a fresh IP is immediately usable, not that the burned IP recovered.
