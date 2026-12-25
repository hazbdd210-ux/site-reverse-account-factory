// IP-logged quota test script (lives in scripts/). Reads $BRIDGE_CONFIG, then ../config.json, then /opt/opencode-bridge/config.json.
// IP-logged direct-to-upstream quota tests. Never prints proxy URL or credentials.
// Usage (run with: BUN_BE_BUN=1 /root/.opencode/bin/opencode scripts/opencode_bridge_ip_burn.mjs ...):
//   fixed <proxySid> <maxCount> <gapMs> [model] [stopOn429=1]
//   fresh <maxCount> <gapMs> [model] [extraAfter429=3]
//   poll <proxySid> <intervalMs> <maxPolls> [model]
//   pollfresh <intervalMs> <maxPolls> [model]
//   one <proxySid|fresh> [model]
// Prints one JSON line per request. Exit IP is resolved via api.ipify.org through the same proxy sid.
import { readFileSync, existsSync } from "node:fs";

const _cfgCandidates = [
  process.env.BRIDGE_CONFIG,
  new URL("../config.json", import.meta.url).pathname,
  "/opt/opencode-bridge/config.json",
].filter(Boolean);
const _cfgPath = _cfgCandidates.find((p) => existsSync(p));
if (!_cfgPath) {
  console.error("config.json not found. Copy config.example.json to config.json (or set BRIDGE_CONFIG).");
  process.exit(1);
}
const CFG = JSON.parse(readFileSync(_cfgPath, "utf8"));
const UA = process.env.TEST_UA || CFG.user_agent || "opencode/latest/3.0.0/cli";
const mode = process.argv[2] || "fixed";
const crypto = globalThis.crypto;
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function sessionID() {
  const o = BigInt(Date.now()) * 0x1000n + BigInt(1);
  const a = ~o;
  let hex = "";
  for (let f = 0; f < 6; f++) hex += Number((a >> BigInt(40 - 8 * f)) & 0xffn).toString(16).padStart(2, "0");
  const rnd = crypto.getRandomValues(new Uint8Array(14));
  let tail = "";
  for (const b of rnd) tail += B62[b % 62];
  return "ses_" + hex + tail;
}
function randSid() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function proxyUrl(sid) {
  const u = new URL(CFG.proxy);
  const base = u.username.replace(/-sid-.*$/, "");
  u.username = `${base}-sid-${sid}`;
  return u.toString();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

async function exitIp(sid) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch("https://api.ipify.org?format=json", { proxy: proxyUrl(sid), signal: ctrl.signal, keepalive: false });
    const j = await r.json();
    return j.ip || "";
  } catch (e) {
    return "ERR:" + String(e?.message || e).slice(0, 40);
  } finally { clearTimeout(t); }
}

function makeBody(model) {
  return JSON.stringify({
    model,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 5,
    messages: [
      { role: "system", content: "<env>\n  Working directory: /root\n  Workspace root folder: /root\n  Is directory a git repo: no\n  Platform: linux\n</env>" },
      { role: "user", content: "hi" },
    ],
    tools: [
      { type: "function", function: { name: "read", description: "Read the contents of a file or directory.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
      { type: "function", function: { name: "bash", description: "Run a shell command.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
    ],
  });
}

async function gwRequest(proxySid, model) {
  const sid = sessionID();
  const headers = {
    "Content-Type": "application/json",
    "x-opencode-client": "cli",
    "x-opencode-project": CFG.project_id || "global",
    "x-opencode-session": sid,
    "x-opencode-session-id": sid,
    "x-session-affinity": sid,
    "x-session-id": sid,
    Authorization: "Bearer public",
    "User-Agent": UA,
    Connection: "close",
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  const t0 = Date.now();
  let status = 0, text = "", retryAfter = "", rateLimit = {};
  try {
    const res = await fetch("https://opencode.ai/inference/openai/v1/chat/completions", {
      method: "POST", headers, body: makeBody(model), proxy: proxyUrl(proxySid), signal: ctrl.signal, keepalive: false,
    });
    status = res.status;
    retryAfter = res.headers.get("retry-after") || "";
    for (const k of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after"]) {
      const v = res.headers.get(k); if (v) rateLimit[k] = v;
    }
    text = await res.text();
  } catch (e) {
    text = String(e?.message || e);
  } finally { clearTimeout(timer); }
  const rec = { ts: nowIso(), status, ms: Date.now() - t0, model };
  if (retryAfter) rec.retry_after = retryAfter;
  if (Object.keys(rateLimit).length) rec.hdr = rateLimit;
  if (status !== 200) rec.body = text.replace(/\s+/g, " ").slice(0, 200);
  else {
    const m = /"prompt_tokens"\s*:\s*(\d+)/.exec(text);
    if (m) rec.prompt_tokens = parseInt(m[1], 10);
  }
  return rec;
}

async function doFixed(proxySid, maxCount, gapMs, model, stopOn429) {
  const ip = await exitIp(proxySid);
  console.log(JSON.stringify({ mode: "fixed", proxySid, ip, model, ua: UA, maxCount, gapMs, started: nowIso() }));
  let first429 = null;
  for (let n = 1; n <= maxCount; n++) {
    const rec = await gwRequest(proxySid, model);
    rec.n = n; rec.ip = ip; rec.proxySid = proxySid;
    console.log(JSON.stringify(rec));
    if (rec.status === 429 && first429 === null) {
      first429 = n;
      if (stopOn429) { console.log(JSON.stringify({ mode: "fixed", first429At: n, ts: nowIso() })); break; }
    }
    if (rec.status !== 200 && rec.status !== 429) { /* network error: log and continue */ }
    if (n < maxCount) await sleep(gapMs);
  }
}

async function doFresh(maxCount, gapMs, model, extraAfter429) {
  console.log(JSON.stringify({ mode: "fresh", model, ua: UA, maxCount, gapMs, extraAfter429, started: nowIso() }));
  let first429 = null, after429 = 0;
  for (let n = 1; n <= maxCount; n++) {
    const proxySid = randSid();
    const ip = await exitIp(proxySid);
    const rec = await gwRequest(proxySid, model);
    rec.n = n; rec.ip = ip; rec.proxySid = proxySid;
    console.log(JSON.stringify(rec));
    if (rec.status === 429) {
      if (first429 === null) first429 = n;
      if (first429 !== null) after429++;
    }
    if (first429 !== null && after429 > extraAfter429) {
      console.log(JSON.stringify({ mode: "fresh", first429At: first429, stoppedAt: n, ts: nowIso() }));
      break;
    }
    const isLast = n === maxCount || (first429 !== null && after429 > extraAfter429);
    if (!isLast) await sleep(gapMs);
  }
  if (first429 === null) console.log(JSON.stringify({ mode: "fresh", first429At: null, finishedAt: nowIso() }));
}

async function doPoll(proxySid, intervalMs, maxPolls, model) {
  const ip = await exitIp(proxySid);
  console.log(JSON.stringify({ mode: "poll", proxySid, ip, model, intervalMs, maxPolls, started: nowIso() }));
  for (let n = 1; n <= maxPolls; n++) {
    const rec = await gwRequest(proxySid, model);
    rec.n = n; rec.ip = ip; rec.proxySid = proxySid;
    console.log(JSON.stringify(rec));
    if (rec.status === 200) break;
    if (n < maxPolls) await sleep(intervalMs);
  }
}

async function doPollFresh(intervalMs, maxPolls, model) {
  console.log(JSON.stringify({ mode: "pollfresh", model, intervalMs, maxPolls, started: nowIso() }));
  for (let n = 1; n <= maxPolls; n++) {
    const proxySid = randSid();
    const ip = await exitIp(proxySid);
    const rec = await gwRequest(proxySid, model);
    rec.n = n; rec.ip = ip; rec.proxySid = proxySid;
    console.log(JSON.stringify(rec));
    if (rec.status === 200) break;
    if (n < maxPolls) await sleep(intervalMs);
  }
}

async function doOne(target, model) {
  const proxySid = target === "fresh" ? randSid() : target;
  const ip = await exitIp(proxySid);
  const rec = await gwRequest(proxySid, model);
  rec.ip = ip; rec.proxySid = proxySid;
  console.log(JSON.stringify(rec));
}

const a = process.argv.slice(2);
if (mode === "fixed") {
  await doFixed(a[1], parseInt(a[2] || "50", 10), parseInt(a[3] || "1000", 10), a[4] || "deepseek-v4.1-flash-free", (a[5] ?? "1") !== "0");
} else if (mode === "fresh") {
  await doFresh(parseInt(a[1] || "60", 10), parseInt(a[2] || "1000", 10), a[3] || "deepseek-v4.1-flash-free", parseInt(a[4] || "3", 10));
} else if (mode === "poll") {
  await doPoll(a[1], parseInt(a[2] || "30000", 10), parseInt(a[3] || "60", 10), a[4] || "deepseek-v4.1-flash-free");
} else if (mode === "pollfresh") {
  await doPollFresh(parseInt(a[1] || "30000", 10), parseInt(a[2] || "60", 10), a[3] || "deepseek-v4.1-flash-free");
} else if (mode === "one") {
  await doOne(a[1] || "fresh", a[2] || "deepseek-v4.1-flash-free");
} else {
  console.error("unknown mode " + mode);
  process.exit(2);
}
