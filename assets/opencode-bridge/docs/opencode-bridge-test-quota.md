> **SUPERSEDED IN PART (2026-12-22 later full investigation):** the per-IP
> quota of exactly 40 requests/window shared across free models is CONFIRMED
> (two more burns: `31.220.145.39` and `206.172.248.9`), but the claims "not per
> session id" and that Retry-After ~3600–4500 predicts recovery are WRONG. A
> separate **per upstream session ID quota of 10 requests** causes the #11 wall
> (`FreeUsageLimitError`), and a quota 429 locks both the session ID and exit
> IP; locks persisted >93.6 min quiet. See
> `opencode-bridge-full-investigation-2026-12-22.md`.

> Archived evidence report for `opencode-bridge.md` (copied from `/tmp/unlimited-verdict.md`).
> No secrets (auth token/proxy password) are present.

# Per-IP vs Global Quota Verdict — deepseek-v4.1-flash-free

- Host: `root@ubuntu-32gb-hel1-2` (VPS `46.62.152.43`), date 2026-12-22 UTC (test window 05:39–06:26 UTC)
- Method: **direct to upstream** (`https://opencode.ai/inference/openai/v1/chat/completions`), bridge bypassed for all quota measurements; every request logs its own exit IP (via `api.ipify.org` through the **same** sticky proxy sid used for the gateway call), valid CLI session-ID format, 1 s gap after each request (slower than the bridge's 0.3 s burst gap).
- Proxy password redacted as `op-...REDACTED...`; bridge auth token and proxy password never written to logs.
- Script: `/root/tests/ip_burn.mjs` (modes fixed/fresh/poll/one). Raw logs: `/tmp/t2-results.log`, `/tmp/t1-results.log`, `/tmp/t6-results.log`, `/tmp/t3-<model>.log`, `/tmp/t4-results.log`, `/tmp/t5-poll-fixed-ip.log`.

## 0. Pre-flight

| Check | Result |
|---|---|
| Bridge health | `{"model":"deepseek-v4.1-flash-free","proxy":true,"auth":true,"proxy_attempts":7}` (service `active`) |
| UA in `config.json` | `opencode/latest/3.0.0/cli` (health JSON does not expose `user_agent`; verified from config) |
| Proxy IP diversity (5 random sids) | `88.184.57.164`, `82.33.199.129`, `158.148.145.119`, `172.56.46.86`, `209.173.221.109` → **5/5 unique** |
| Direct-shape smoke test (deepseek, fresh sid, exit `35.146.220.171`) | HTTP 200 at 05:41:18Z (`prompt_tokens: 136`) |
| Bridge tiny request (pre-flight step 3) | HTTP 200 at 05:41:2xZ, `model: deepseek-v4.1-flash-free`, `usage: input 135 / output 16` |
| Recent 429s in last 5 min | None — bridge log last entry `2026-12-21T22:10:23Z` (~7.5 h earlier); 203 matching `status=429` lines in tail are all from the Dec 21 21:30–21:52 window |
| Day/quota freshness | New UTC day (2026-12-22); first deepseek request of the day at 05:41:28Z |

Note on session-ID shape: the task's literal `SID="ses_$(openssl rand -hex 6)$(openssl rand -hex 7 | tr a-f A-F)"` is a **malformed** CLI session id that the gateway deterministically rejects with HTTP 429 `FreeUsageLimitError` (shape gate, discovered 2026-12-21; see `/tmp/429-proxy-test-results.md`). All tests here use the real CLI format (`ses_` + 12 hex from inverted `Date.now()*0x1000n+1` BigInt + 14 base62), the same valid shape the bridge and real CLI send. Without this fix every request would have returned 429 at #1 and falsely "proven" a global quota.

## 1. Test 2 — Same-IP burn (isolate per-IP quota) — RUN FIRST

- Fixed sticky proxy sid `82901c1f967a951d` → exit IP **`88.165.115.171`** (stable for every request; ipify check at start returned the same IP).
- 50 planned, 1 s gap, stopped at first 429.
- Result: **40 × HTTP 200, then 429 at REQUEST #41** (`2026-12-22T05:44:56.452Z`, `retry-after: 4406`).
- 429 body: `{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode."}}`
- Window: 05:41:32.730Z → 05:44:56.452Z (204 s, ~5.1 s/request including the 1 s gap).
- **Implication: per-IP quota = exactly 40 requests per exit IP, then 429 `FreeUsageLimitError` with Retry-After ~3600–4400 s.**

| REQ # | Time (UTC) | Exit IP | HTTP | ms | Retry-After |
|---:|---|---|---:|---:|---:|
| 1 | 05:41:32 | 88.165.115.171 | 200 | 3937 |  |
| 2 | 05:41:38 | 88.165.115.171 | 200 | 4482 |  |
| 3 | 05:41:47 | 88.165.115.171 | 200 | 8306 |  |
| 4 | 05:41:52 | 88.165.115.171 | 200 | 3868 |  |
| 5 | 05:41:57 | 88.165.115.171 | 200 | 4140 |  |
| 6 | 05:42:02 | 88.165.115.171 | 200 | 3666 |  |
| 7 | 05:42:07 | 88.165.115.171 | 200 | 3918 |  |
| 8 | 05:42:11 | 88.165.115.171 | 200 | 3799 |  |
| 9 | 05:42:17 | 88.165.115.171 | 200 | 5017 |  |
| 10 | 05:42:22 | 88.165.115.171 | 200 | 3830 |  |
| 11 | 05:42:27 | 88.165.115.171 | 200 | 3870 |  |
| 12 | 05:42:32 | 88.165.115.171 | 200 | 3713 |  |
| 13 | 05:42:36 | 88.165.115.171 | 200 | 3630 |  |
| 14 | 05:42:41 | 88.165.115.171 | 200 | 3805 |  |
| 15 | 05:42:46 | 88.165.115.171 | 200 | 3598 |  |
| 16 | 05:42:51 | 88.165.115.171 | 200 | 3930 |  |
| 17 | 05:42:56 | 88.165.115.171 | 200 | 3903 |  |
| 18 | 05:43:01 | 88.165.115.171 | 200 | 4092 |  |
| 19 | 05:43:05 | 88.165.115.171 | 200 | 3618 |  |
| 20 | 05:43:11 | 88.165.115.171 | 200 | 4104 |  |
| 21 | 05:43:15 | 88.165.115.171 | 200 | 3638 |  |
| 22 | 05:43:20 | 88.165.115.171 | 200 | 4046 |  |
| 23 | 05:43:25 | 88.165.115.171 | 200 | 3713 |  |
| 24 | 05:43:32 | 88.165.115.171 | 200 | 6413 |  |
| 25 | 05:43:37 | 88.165.115.171 | 200 | 3999 |  |
| 26 | 05:43:43 | 88.165.115.171 | 200 | 4387 |  |
| 27 | 05:43:47 | 88.165.115.171 | 200 | 3519 |  |
| 28 | 05:43:53 | 88.165.115.171 | 200 | 4649 |  |
| 29 | 05:43:58 | 88.165.115.171 | 200 | 3718 |  |
| 30 | 05:44:03 | 88.165.115.171 | 200 | 3905 |  |
| 31 | 05:44:07 | 88.165.115.171 | 200 | 3736 |  |
| 32 | 05:44:12 | 88.165.115.171 | 200 | 3838 |  |
| 33 | 05:44:17 | 88.165.115.171 | 200 | 3893 |  |
| 34 | 05:44:22 | 88.165.115.171 | 200 | 4307 |  |
| 35 | 05:44:28 | 88.165.115.171 | 200 | 4785 |  |
| 36 | 05:44:33 | 88.165.115.171 | 200 | 3815 |  |
| 37 | 05:44:38 | 88.165.115.171 | 200 | 3916 |  |
| 38 | 05:44:43 | 88.165.115.171 | 200 | 3803 |  |
| 39 | 05:44:48 | 88.165.115.171 | 200 | 4053 |  |
| 40 | 05:44:53 | 88.165.115.171 | 200 | 4044 |  |
| 41 | 05:44:56 | 88.165.115.171 | 429 | 2205 | 4406 |

### Test 4b (follow-up on the exhausted IP, 05:45Z)

| Request | Exit IP | Model | HTTP |
|---|---|---|---:|
| 05:45:11Z | 88.165.115.171 (exhausted) | flint-v1.1-free | **429** (`FreeUsageLimitError`, retry-after 4117) |
| 05:45:15Z | 88.165.115.171 (exhausted) | iceman-free | **429** (`FreeUsageLimitError`, retry-after 3608) |
| 05:45:20Z | 185.165.251.247 (fresh) | flint-v1.1-free | 200 |
| 05:45:26Z | 92.208.176.224 (fresh) | iceman-free | 200 |

The per-IP quota bucket is **shared across free models** (deepseek exhaustion blocks flint and iceman on the same exit; fresh exits serve them).

## 2. Test 1 — Fresh-IP burn (60 requests, fresh sid/exit per request)

- 05:45:32.648Z → 05:52:11.386Z; 60 requests, 1 s gap.
- **59 × HTTP 200, 1 × proxy-side failure (no upstream response), 0 × quota 429.**
- Exit IPs: 59 distinct IPs returned at request time + 1 resolved by retry (`88.161.146.2`); **zero IP overlap with Test 2's IP**; all 60 exits distinct.
- Non-200: request #41 at `05:50:23.869Z`, status 0 after 20,114 ms, `Proxy refused to open a tunnel: 502 Bad Gateway` — proxy tunnel failure; the sid's exit IP later resolved to `88.161.146.2`; upstream was never reached (not a quota event).
- **First 429 index: none.** The gateway served 60 fresh-IP requests immediately after the same day had already consumed 40 deepseek requests on another IP (total 100+ deepseek requests in ~11 min) → rules out a global daily per-model cap at ~10 or ~40.

| REQ # | Time (UTC) | Exit IP | HTTP | ms |
|---:|---|---|---:|---:|
| 1 | 05:45:37 | 2.42.67.53 | 200 | 3537 |
| 2 | 05:45:45 | 109.15.178.159 | 200 | 4708 |
| 3 | 05:45:52 | 213.196.247.86 | 200 | 3990 |
| 4 | 05:45:56 | 86.29.81.242 | 200 | 2564 |
| 5 | 05:46:02 | 128.79.184.161 | 200 | 3719 |
| 6 | 05:46:14 | 195.128.173.9 | 200 | 4060 |
| 7 | 05:46:19 | 95.91.212.36 | 200 | 2529 |
| 8 | 05:46:25 | 142.182.170.46 | 200 | 3404 |
| 9 | 05:46:33 | 2.102.95.199 | 200 | 5208 |
| 10 | 05:46:39 | 176.181.105.191 | 200 | 3921 |
| 11 | 05:46:46 | 151.72.217.111 | 200 | 3982 |
| 12 | 05:46:52 | 89.246.167.198 | 200 | 3259 |
| 13 | 05:47:00 | 15.195.28.224 | 200 | 5292 |
| 14 | 05:47:08 | 91.66.15.105 | 200 | 4153 |
| 15 | 05:47:15 | 70.77.214.67 | 200 | 4178 |
| 16 | 05:47:19 | 83.87.37.246 | 200 | 2793 |
| 17 | 05:47:28 | 46.110.211.247 | 200 | 5059 |
| 18 | 05:47:33 | 100.37.212.230 | 200 | 3212 |
| 19 | 05:47:39 | 90.174.207.51 | 200 | 3381 |
| 20 | 05:47:46 | 84.29.124.66 | 200 | 3889 |
| 21 | 05:47:53 | 47.55.99.148 | 200 | 4192 |
| 22 | 05:48:01 | 173.179.28.2 | 200 | 3519 |
| 23 | 05:48:06 | 83.35.241.115 | 200 | 2692 |
| 24 | 05:48:12 | 188.26.218.129 | 200 | 4390 |
| 25 | 05:48:21 | 66.183.23.72 | 200 | 7082 |
| 26 | 05:48:25 | 90.204.244.203 | 200 | 2430 |
| 27 | 05:48:30 | 5.56.14.160 | 200 | 2477 |
| 28 | 05:48:36 | 93.56.159.108 | 200 | 4346 |
| 29 | 05:48:40 | 87.120.96.149 | 200 | 2488 |
| 30 | 05:48:45 | 47.194.236.240 | 200 | 2865 |
| 31 | 05:48:51 | 104.195.202.3 | 200 | 3290 |
| 32 | 05:48:56 | 86.168.58.50 | 200 | 3165 |
| 33 | 05:49:00 | 81.153.21.131 | 200 | 2555 |
| 34 | 05:49:05 | 87.31.219.35 | 200 | 2847 |
| 35 | 05:49:11 | 100.2.122.91 | 200 | 3824 |
| 36 | 05:49:18 | 99.240.132.6 | 200 | 3781 |
| 37 | 05:49:27 | 91.55.208.23 | 200 | 5200 |
| 38 | 05:49:35 | 185.191.245.178 | 200 | 4479 |
| 39 | 05:49:43 | 93.159.4.55 | 200 | 6658 |
| 40 | 05:49:50 | 151.77.105.78 | 200 | 4122 |
| 41 | 05:50:23 | 88.161.146.2 (ipify retry; proxy 502, upstream not reached) | 0 | 20114 |
| 42 | 05:50:28 | 88.70.91.154 | 200 | 3316 |
| 43 | 05:50:35 | 47.143.43.96 | 200 | 4428 |
| 44 | 05:50:40 | 193.228.123.91 | 200 | 2794 |
| 45 | 05:50:46 | 172.59.152.63 | 200 | 3128 |
| 46 | 05:50:51 | 134.41.112.72 | 200 | 3136 |
| 47 | 05:50:55 | 81.152.24.180 | 200 | 2247 |
| 48 | 05:51:01 | 45.50.71.180 | 200 | 3816 |
| 49 | 05:51:07 | 74.139.118.52 | 200 | 3407 |
| 50 | 05:51:12 | 50.52.72.27 | 200 | 2713 |
| 51 | 05:51:18 | 172.56.216.175 | 200 | 3076 |
| 52 | 05:51:26 | 89.93.64.109 | 200 | 4261 |
| 53 | 05:51:30 | 144.178.141.195 | 200 | 2382 |
| 54 | 05:51:35 | 78.51.218.189 | 200 | 2774 |
| 55 | 05:51:40 | 149.13.197.15 | 200 | 2534 |
| 56 | 05:51:47 | 67.20.9.197 | 200 | 4100 |
| 57 | 05:51:52 | 213.244.62.26 | 200 | 3954 |
| 58 | 05:51:59 | 172.56.64.187 | 200 | 3520 |
| 59 | 05:52:04 | 45.157.228.13 | 200 | 2837 |
| 60 | 05:52:11 | 80.3.95.168 | 200 | 3919 |

## 3. Test 6 — Extended fresh-IP pool (100 requests, fresh sid/exit per request) — Test 1 extension

- 05:52:36.883Z → 06:03:26.381Z; 100 requests, 1 s gap.
- **98 × HTTP 200, 1 × HTTP 429 overload (`server_error`, not quota), 1 × proxy 502, 0 × quota `FreeUsageLimitError`.**
- Exit IPs: 99 IPs logged at request time, 99 unique; 1 request (#59) had no IP (proxy 502 on the sid for both the gateway call and the ipify retry); no overlap with Test 1/Test 2 IPs.
- Non-200 details:
  - #59 `05:59:08.434Z` status 0, 20,1xx ms, `Proxy refused to open a tunnel: 502 Bad Gateway` (sid `4f2e9b9839afa066`, exit IP unknown — proxy 502 also on ipify retry).
  - #86 `06:02:01.533Z` **HTTP 429**, exit `92.208.7.168`, body `{"error":{"type":"server_error","message":"The inference service is overloaded. Please try again later."}}` — an **overload** 429, NOT `FreeUsageLimitError` and NOT a quota signal; the very next requests #87–#100 on fresh exits all returned 200.
- Combined fresh-IP tests (Test 1 + Test 6): 160 requests, 158 unique exit IPs logged, **157 × 200, 2 × proxy 502 (upstream unreached), 1 × overload 429, 0 × quota 429**.
- **First quota 429 index across all fresh-IP requests: none (would have been request #1 if a global cap were active after Test 2's 40; none appeared in 160).**

| REQ # | Time (UTC) | Exit IP | HTTP | ms |
|---:|---|---|---:|---:|
| 1 | 05:52:36 | 62.251.14.217 | 200 | 3683 |
| 2 | 05:52:42 | 173.180.236.114 | 200 | 3489 |
| 3 | 05:52:49 | 82.42.214.237 | 200 | 3540 |
| 4 | 05:52:57 | 99.249.208.191 | 200 | 5699 |
| 5 | 05:53:03 | 96.22.202.205 | 200 | 3365 |
| 6 | 05:53:11 | 79.204.43.38 | 200 | 4887 |
| 7 | 05:53:17 | 172.56.163.98 | 200 | 3651 |
| 8 | 05:53:23 | 107.193.34.115 | 200 | 3404 |
| 9 | 05:53:29 | 75.194.53.23 | 200 | 3311 |
| 10 | 05:53:36 | 31.209.113.194 | 200 | 3488 |
| 11 | 05:53:43 | 82.132.244.29 | 200 | 4277 |
| 12 | 05:53:47 | 91.60.198.24 | 200 | 2536 |
| 13 | 05:53:54 | 50.72.193.153 | 200 | 4185 |
| 14 | 05:54:01 | 213.244.61.229 | 200 | 3660 |
| 15 | 05:54:08 | 79.50.34.137 | 200 | 4792 |
| 16 | 05:54:14 | 38.212.44.82 | 200 | 3546 |
| 17 | 05:54:21 | 76.35.133.167 | 200 | 3991 |
| 18 | 05:54:34 | 200.13.205.170 | 200 | 4868 |
| 19 | 05:54:40 | 142.134.176.63 | 200 | 3329 |
| 20 | 05:54:47 | 31.17.155.35 | 200 | 3652 |
| 21 | 05:54:52 | 130.51.151.239 | 200 | 3010 |
| 22 | 05:54:56 | 79.117.160.5 | 200 | 2531 |
| 23 | 05:55:04 | 82.234.20.11 | 200 | 3920 |
| 24 | 05:55:10 | 93.210.203.174 | 200 | 3435 |
| 25 | 05:55:17 | 93.238.164.177 | 200 | 4034 |
| 26 | 05:55:24 | 178.85.189.212 | 200 | 3867 |
| 27 | 05:55:30 | 173.177.249.84 | 200 | 3178 |
| 28 | 05:55:36 | 74.68.137.52 | 200 | 3841 |
| 29 | 05:55:43 | 91.4.228.132 | 200 | 4153 |
| 30 | 05:55:47 | 89.92.86.21 | 200 | 2443 |
| 31 | 05:55:54 | 172.58.12.49 | 200 | 3532 |
| 32 | 05:56:00 | 46.114.195.98 | 200 | 3691 |
| 33 | 05:56:07 | 74.244.125.182 | 200 | 3784 |
| 34 | 05:56:13 | 207.113.251.176 | 200 | 3154 |
| 35 | 05:56:20 | 88.27.178.37 | 200 | 4153 |
| 36 | 05:56:24 | 93.9.232.165 | 200 | 3042 |
| 37 | 05:56:31 | 51.14.121.24 | 200 | 4127 |
| 38 | 05:56:38 | 70.51.133.179 | 200 | 3492 |
| 39 | 05:56:44 | 47.145.6.183 | 200 | 3144 |
| 40 | 05:56:50 | 70.48.30.50 | 200 | 3148 |
| 41 | 05:56:54 | 88.147.43.238 | 200 | 2501 |
| 42 | 05:56:59 | 217.39.50.252 | 200 | 2587 |
| 43 | 05:57:03 | 94.12.25.145 | 200 | 3160 |
| 44 | 05:57:08 | 107.182.122.1 | 200 | 2974 |
| 45 | 05:57:14 | 75.54.98.17 | 200 | 3275 |
| 46 | 05:57:19 | 87.10.36.113 | 200 | 2978 |
| 47 | 05:57:26 | 97.248.87.139 | 200 | 4735 |
| 48 | 05:57:32 | 79.117.193.11 | 200 | 3085 |
| 49 | 05:57:38 | 87.219.208.179 | 200 | 3631 |
| 50 | 05:57:45 | 89.92.63.188 | 200 | 3822 |
| 51 | 05:57:52 | 87.166.101.204 | 200 | 4038 |
| 52 | 05:57:56 | 185.72.114.112 | 200 | 2709 |
| 53 | 05:58:03 | 217.202.29.219 | 200 | 4015 |
| 54 | 05:58:12 | 89.67.111.206 | 200 | 3864 |
| 55 | 05:58:19 | 95.75.212.115 | 200 | 4455 |
| 56 | 05:58:24 | 85.69.120.31 | 200 | 2537 |
| 57 | 05:58:30 | 86.127.226.214 | 200 | 3540 |
| 58 | 05:58:36 | 185.191.245.146 | 200 | 3625 |
| 59 | 05:59:08 | ERR (proxy 502) | 0 | 18662 |
| 60 | 05:59:14 | 72.10.133.182 | 200 | 3247 |
| 61 | 05:59:20 | 77.86.16.145 | 200 | 3669 |
| 62 | 05:59:27 | 98.244.219.234 | 200 | 3533 |
| 63 | 05:59:32 | 38.81.145.191 | 200 | 3380 |
| 64 | 05:59:37 | 93.32.52.41 | 200 | 2637 |
| 65 | 05:59:42 | 99.227.17.193 | 200 | 2897 |
| 66 | 05:59:47 | 84.104.234.175 | 200 | 3006 |
| 67 | 05:59:56 | 150.228.93.49 | 200 | 6573 |
| 68 | 06:00:02 | 185.178.11.216 | 200 | 3667 |
| 69 | 06:00:09 | 87.221.66.58 | 200 | 3822 |
| 70 | 06:00:15 | 50.70.215.49 | 200 | 3521 |
| 71 | 06:00:21 | 99.117.129.204 | 200 | 3441 |
| 72 | 06:00:26 | 81.207.55.205 | 200 | 2758 |
| 73 | 06:00:31 | 69.246.215.66 | 200 | 3323 |
| 74 | 06:00:36 | 82.125.34.168 | 200 | 2805 |
| 75 | 06:00:42 | 142.167.132.31 | 200 | 3353 |
| 76 | 06:00:47 | 72.143.195.104 | 200 | 3126 |
| 77 | 06:00:53 | 142.114.181.19 | 200 | 3857 |
| 78 | 06:01:00 | 93.70.230.202 | 200 | 3866 |
| 79 | 06:01:07 | 66.131.35.20 | 200 | 4469 |
| 80 | 06:01:14 | 77.242.236.30 | 200 | 3937 |
| 81 | 06:01:21 | 200.13.207.168 | 200 | 4209 |
| 82 | 06:01:34 | 87.88.106.38 | 200 | 4467 |
| 83 | 06:01:41 | 62.45.139.45 | 200 | 3845 |
| 84 | 06:01:49 | 213.244.61.190 | 200 | 4437 |
| 85 | 06:01:55 | 92.18.32.90 | 200 | 3775 |
| 86 | 06:02:01 | 92.208.7.168 | 429 | 2066 |
| 87 | 06:02:07 | 99.66.223.167 | 200 | 3821 |
| 88 | 06:02:12 | 93.242.77.3 | 200 | 2827 |
| 89 | 06:02:17 | 73.115.197.42 | 200 | 2840 |
| 90 | 06:02:22 | 2.97.92.220 | 200 | 2731 |
| 91 | 06:02:27 | 174.95.116.152 | 200 | 2904 |
| 92 | 06:02:34 | 208.59.149.193 | 200 | 3395 |
| 93 | 06:02:40 | 94.32.168.231 | 200 | 3694 |
| 94 | 06:02:46 | 73.169.243.62 | 200 | 3141 |
| 95 | 06:02:53 | 79.47.219.55 | 200 | 4319 |
| 96 | 06:03:00 | 90.94.81.228 | 200 | 4126 |
| 97 | 06:03:07 | 84.132.157.89 | 200 | 4044 |
| 98 | 06:03:13 | 172.58.241.235 | 200 | 3671 |
| 99 | 06:03:19 | 142.114.125.205 | 200 | 3506 |
| 100 | 06:03:26 | 69.157.244.173 | 200 | 3579 |

## 4. Test 3 — Model isolation (5 fresh-IP requests per model)

Run 06:03:51Z → 06:05:34Z, fresh sid/exit per request, 1 s gap. 20 requests, 20 unique exit IPs, none overlapping Test 1/2/6 IPs.

| Model | #1 | #2 | #3 | #4 | #5 | 200s |
|---|---|---|---|---|---|---:|
| deepseek-v4.1-flash-free | 200 | 200 | 200 | 200 | 200 | 5/5 |
| flint-v1.1-free | 200 | 200 | 200 | 200 | 200 | 5/5 |
| iceman-free | 200 | 200 | 200 | 200 | 200 | 5/5 |
| nemotron-3.5-lightning-free | 200 | 200 | 200 | 200 | 200 | 5/5 |

Per-model details (IP, time, ms):

| Model | REQ | Time (UTC) | Exit IP | HTTP | ms |
|---|---:|---|---|---:|---:|
| deepseek-v4.1-flash-free | 1 | 06:03:51 | 99.11.113.52 | 200 | 3693 |
| deepseek-v4.1-flash-free | 2 | 06:03:55 | 185.87.71.27 | 200 | 2598 |
| deepseek-v4.1-flash-free | 3 | 06:04:04 | 176.105.156.250 | 200 | 4414 |
| deepseek-v4.1-flash-free | 4 | 06:04:09 | 47.146.196.154 | 200 | 2872 |
| deepseek-v4.1-flash-free | 5 | 06:04:14 | 99.146.239.152 | 200 | 3202 |
| flint-v1.1-free | 1 | 06:04:21 | 77.177.142.60 | 200 | 4236 |
| flint-v1.1-free | 2 | 06:04:27 | 212.59.253.184 | 200 | 3566 |
| flint-v1.1-free | 3 | 06:04:32 | 193.42.52.46 | 200 | 2600 |
| flint-v1.1-free | 4 | 06:04:38 | 86.127.225.149 | 200 | 3449 |
| flint-v1.1-free | 5 | 06:04:43 | 151.72.110.40 | 200 | 3659 |
| iceman-free | 1 | 06:04:49 | 79.116.221.194 | 200 | 4668 |
| iceman-free | 2 | 06:04:53 | 81.65.66.81 | 200 | 2437 |
| iceman-free | 3 | 06:04:58 | 90.242.252.50 | 200 | 2624 |
| iceman-free | 4 | 06:05:03 | 142.118.117.166 | 200 | 3225 |
| iceman-free | 5 | 06:05:09 | 90.153.104.40 | 200 | 3382 |
| nemotron-3.5-lightning-free | 1 | 06:05:14 | 69.156.99.2 | 200 | 3298 |
| nemotron-3.5-lightning-free | 2 | 06:05:20 | 172.56.209.210 | 200 | 3084 |
| nemotron-3.5-lightning-free | 3 | 06:05:24 | 88.97.221.58 | 200 | 2639 |
| nemotron-3.5-lightning-free | 4 | 06:05:28 | 80.56.69.247 | 200 | 2484 |
| nemotron-3.5-lightning-free | 5 | 06:05:34 | 74.57.71.65 | 200 | 3290 |

Interpretation: all 4 models serve fresh IPs normally; there is no model-specific global block in effect. Combined with Test 4b (exhausted IP blocks flint/iceman/deepseek alike), quotas are a shared per-exit-IP bucket, not separate per-model buckets.

## 5. Test 4 — Account-level check (one pinned fresh IP, different models)

Pinned sticky sid `0f63f94de0de5be8` → exit IP **`86.135.3.182`** for all four requests:

| Time (UTC) | Model | Exit IP | HTTP | ms |
|---|---|---|---:|---:|
| 06:05:46 | deepseek-v4.1-flash-free | 86.135.3.182 | 200 | 4334 |
| 06:05:52 | flint-v1.1-free | 86.135.3.182 | 200 | 3601 |
| 06:05:58 | iceman-free | 86.135.3.182 | 200 | 4526 |
| 06:06:05 | nemotron-3.5-lightning-free | 86.135.3.182 | 200 | 3930 |

Same IP, four models, all 200 → no account-level (Bearer `public`) global limit at this volume; the bucket on that IP is shared and unexhausted. Once exhausted (Test 4b), all models get 429 on that IP.

## 6. Test 5 — Recovery curve

- **No fresh-IP global 429 storm occurred today**, so the task's "fresh-IP poll after storm" had no storm to follow. The only quota 429 today was Test 2 request #41 on exit `88.165.115.171` at `05:44:56.452Z` (`retry-after: 4406`).
- Adapted Test 5: polled that exhausted exit every 30 s (fresh valid session id each time) from `05:52:41.338Z`; raw log `/tmp/t5-poll-fixed-ip.log`.

- **Per-IP recovery poll result:** 60 polls on exit `88.165.115.171` from `05:52:41.338Z` to `06:24:18.262Z` (every 30 s, fresh session id each time) — **all 60 returned HTTP 429 `FreeUsageLimitError`**. `retry-after` values ranged **3602–4494 s** (first 4413, last 3698).
- At the last poll (`06:24:18Z`), **39 min 21.8 s** had elapsed since the first 429 (`05:44:56.452Z`) with no recovery. Based on the `retry-after` values (3602–4494 s ≈ 60–75 min), recovery is expected around **06:45–06:58Z**, beyond the ~47-minute test budget (started 05:39Z); polling was stopped at the budget limit (`06:24Z`).

- **Prior (Dec 21) global wall recovery:** first 429 `2026-12-21T21:30:47.733Z` → first 200 on a fresh sticky exit `2026-12-21T21:52:21.301Z` = **21 min 33.6 s**, same day. It was not a daily quota (it cleared without a UTC-midnight reset and without further traffic).
- The "~22 min" figure was therefore the duration of a transient service-wide wall on Dec 21, not the per-IP bucket recovery. Per-IP Retry-After headers today consistently report ~3600–4432 s (~60–74 min), and the IP was still 429 for the entire polling window (see above); it did not recover at ~22 min.

## 7. Verdict

**The limit that bit at request #11 in the Dec 21 burst is: a transient service-wide/account-level `FreeUsageLimitError` wall (not per-IP, not daily per-model), which coexisted with the reproducible per-IP quota.**

```
( ) per-IP (~40 req/IP)                ← reproducible limit measured today (Test 2: 40×200 then #41 429)
( ) daily per-model global (~10 req/model)  ← RULED OUT today: 160 fresh-IP deepseek requests, 0 quota 429
( ) account-level global               ← not present today (Test 4: same IP 4 models 200; Test 1/6 160 fresh-IP 200s)
(x) combination — specifically:
    (1) per-exit-IP bucket: 40 requests per exit IP per window, shared across all free models
        (Test 2: 40×200 → 429 at #41 on 88.165.115.171; Test 4b: flint/iceman also 429 on that IP;
         Test 1/6: 160 fresh-IP requests → 157×200, 2 proxy 502, 1 overload 429, 0 quota 429)
    (2) plus an occasional service-wide/account-level FreeUsageLimitError wall lasting ~21.5 min
        (observed Dec 21 21:30:47–21:52:21 across all 9 bridge transports; not reproduced today over
         25 min and ~200 deepseek requests across ~180 distinct exit IPs)
```

Evidence in one line each:
- Per-IP: Test 2 — 40×200 then 429 at #41 on one IP; Test 4b — same IP blocks other models; Test 1/6 — fresh IPs keep returning 200.
- Not daily per-model global: Test 1 + Test 6 — 160 requests on 158 distinct fresh exit IPs after the 40-request fixed-IP burn, 0 `FreeUsageLimitError`; Test 3 — all 4 models 200 on fresh IPs.
- Not the burst #11 being per-IP: the Dec 21 burst used the bridge, which tried 7 fresh sticky exits + rotating + direct per request (36 × 9 = 324 transport attempts); with the proxy pool serving 160+ distinct exits with zero repeats today, fresh exits could not all have been pre-exhausted.
- Recovery: prior wall cleared after 21 min 33.6 s same day; per-IP 429 carries `retry-after` 3600–4432 s and did not clear in the polling window (Test 5).

**Proxy rotation therefore does NOT make deepseek literally unlimited, but it does multiply capacity ~40× per fresh exit IP:** each fresh sticky sid maps to a fresh exit IP with its own 40-request bucket, so a rotating pool of N distinct exits yields ~40·N requests per window (~60–74 min per exhausted IP), and the burst's #11 was a service-side wall that rotation cannot bypass — only waiting (~21.5 min) or retrying later clears it. A larger pool extends total capacity only if each IP is under its own 40-request quota; the bridge's 7 sticky + rotating + direct chain works for per-IP 429 (each fresh exit gets a fresh 40) but cannot help against a service-wide wall.

Pending / caveats:
- Test 6 #59 and Test 1 #41 were proxy-side 502s (exit IPs `4f2e9b98…` unknown, `88.161.146.2` resolved); neither reached upstream.
- Test 6 #86 was a `server_error` "inference service is overloaded" 429 (not `FreeUsageLimitError`) — an overload, not a quota signal; #87–#100 returned 200.
- Exact reset time of the per-IP bucket was not reached within the 47-min budget: 60 polls over 31.6 min (05:52:41–06:24:18Z), all 429; last poll 39.4 min after the first 429. Retry-After headers (3602–4494 s) imply recovery ~06:45–06:58Z; polling was stopped at the budget limit.
- No bridge config or service changes were made; all quota tests bypassed the bridge directly.
