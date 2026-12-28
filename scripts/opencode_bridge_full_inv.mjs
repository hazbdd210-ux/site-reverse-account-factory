// Full empirical investigation harness for opencode free-tier 429 wall.
// Run with: BUN_BE_BUN=1 /root/.opencode/bin/opencode /root/tests/full_inv.mjs '<json cfg>'
// Never logs the proxy URL or credentials (only random proxySid labels).
import { readFileSync, appendFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

// Config resolution (same pattern as other opencode_bridge_*.mjs scripts):
//   $BRIDGE_CONFIG -> ../config.json (relative to this script) -> /opt/opencode-bridge/config.json
const _cfgCandidates = [
  process.env.BRIDGE_CONFIG,
  new URL("../config.json", import.meta.url).pathname,
  "/opt/opencode-bridge/config.json",
].filter(Boolean);
const _cfgPath = _cfgCandidates.find((p) => existsSync(p));
if (!_cfgPath) {
  console.error("config.json not found. Set BRIDGE_CONFIG or place config.json next to bridge.mjs / in /opt/opencode-bridge/.");
  process.exit(1);
}
const CFG = JSON.parse(readFileSync(_cfgPath, "utf8"));
const UA = process.env.INV_UA || CFG.user_agent || "opencode/latest/3.0.0/cli";
const UPSTREAM = "https://opencode.ai/inference/openai/v1/chat/completions";
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const cfg = JSON.parse(process.argv[2] || "{}");
const OUTDIR = cfg.outdir || "/tmp/inv";
mkdirSync(OUTDIR, { recursive: true });
const LOGFILE = cfg.logfile || `${OUTDIR}/${cfg.label || cfg.mode || "run"}.jsonl`;

let lastMs = 0, seq = 0;
function sessionID() {
  let r = Date.now();
  if (r !== lastMs) { lastMs = r; seq = 0; }
  seq++;
  if (seq > 63) { lastMs += 1; r = lastMs; seq = 1; }
  const o = BigInt(r) * 0x1000n + BigInt(seq);
  const a = ~o;
  let hex = "";
  for (let f = 0; f < 6; f++) hex += Number((a >> BigInt(40 - 8 * f)) & 0xffn).toString(16).padStart(2, "0");
  const rnd = randomBytes(14);
  let tail = "";
  for (const b of rnd) tail += B62[b % 62];
  return "ses_" + hex + tail;
}
function randSid() { return randomBytes(8).toString("hex"); }
function proxyUrl(proxySid, mode) {
  if (mode === "direct") return null;
  if (mode === "rot") return CFG.proxy;
  const u = new URL(CFG.proxy);
  const base = u.username.replace(/-sid-.*$/, "");
  u.username = `${base}-sid-${proxySid}`;
  return u.toString();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
function emit(rec) {
  const line = JSON.stringify(rec);
  console.log(line);
  appendFileSync(LOGFILE, line + "\n");
}

async function exitIp(proxySid, mode = "fresh", attempts = 2) {
  for (let a = 0; a < attempts; a++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12000);
    try {
      const p = proxyUrl(proxySid, mode);
      const opts = { signal: ctrl.signal, keepalive: false, method: "GET" };
      if (p) opts.proxy = p;
      const r = await fetch("https://api.ipify.org?format=json", opts);
      const j = await r.json();
      if (j && j.ip) return j.ip;
    } catch (e) {
      if (a === attempts - 1) return "ERR:" + String(e?.message || e).slice(0, 60);
      await sleep(400);
    } finally { clearTimeout(t); }
  }
  return "ERR:unknown";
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

async function gwRequest({ sessionId, proxySid, proxyMode, model, label, idx, phase, extra = {} }) {
  const headers = {
    "Content-Type": "application/json",
    "x-opencode-client": "cli",
    "x-opencode-project": CFG.project_id || "global",
    "x-opencode-session": sessionId,
    "x-opencode-session-id": sessionId,
    "x-session-affinity": sessionId,
    "x-session-id": sessionId,
    Authorization: "Bearer public",
    "User-Agent": UA,
    Connection: "close",
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  const start = Date.now();
  const startIso = nowIso();
  let status = 0, text = "", retryAfter = "", rl = {}, errStr = "";
  try {
    const opts = { method: "POST", headers, body: makeBody(model), keepalive: false, signal: ctrl.signal };
    const p = proxyUrl(proxySid, proxyMode);
    if (p) opts.proxy = p;
    const res = await fetch(UPSTREAM, opts);
    status = res.status;
    retryAfter = res.headers.get("retry-after") || "";
    for (const k of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after"]) {
      const v = res.headers.get(k); if (v) rl[k] = v;
    }
    text = await res.text();
  } catch (e) {
    errStr = String(e?.message || e).slice(0, 200);
  } finally { clearTimeout(timer); }
  const end = Date.now();
  let errorType = "", errorMessage = "", code = "";
  try {
    const j = JSON.parse(text);
    if (j && j.error) {
      errorType = j.error.type || "";
      errorMessage = j.error.message || "";
    }
    if (j && j.code) code = String(j.code);
  } catch {}
  const bodyFile = `${OUTDIR}/${label || "req"}-${phase || "r"}-${idx}.json`;
  try { writeFileSync(bodyFile, text); } catch {}
  const rec = {
    ts: startIso,
    ts_end: nowIso(),
    label: label || cfg.label || "",
    phase: phase || "",
    i: idx,
    model,
    ua: UA,
    session_mode: extra.session_mode || "",
    session_id: sessionId,
    proxy_mode: proxyMode || (proxySid ? "sticky" : "direct"),
    proxy_sid: proxySid || "",
    exit_ip: extra.exit_ip || "",
    status,
    ms: end - start,
    retry_after: retryAfter,
    headers: rl,
    error_type: errorType,
    error_code: code,
    error_message: errorMessage,
    err: errStr,
    body_file: bodyFile,
    body_bytes: text.length,
    ...extra.rec,
  };
  emit(rec);
  return rec;
}

const MODEL = cfg.model || "deepseek-v4.1-flash-free";
const GAP = cfg.gap_ms ?? 1000;

async function resolveIpFor(proxySid, proxyMode) {
  if (proxyMode === "direct") return await exitIp(null, "direct", 1);
  if (proxyMode === "rot") return "ROTATING";
  return await exitIp(proxySid, "fresh");
}

async function modeSeq() {
  const fixedSid = cfg.sid || sessionID();
  let fixedProxySid = cfg.proxy_sid || randSid();
  let fixedIp = "";
  if (cfg.proxy === "fixed") fixedIp = await exitIp(fixedProxySid, "fresh");
  emit({ event: "start", cfg: { ...cfg, outdir: OUTDIR }, runtime_ua: UA, generated_fixed_sid: fixedSid, fixed_proxy_sid: cfg.proxy === "fixed" ? fixedProxySid : undefined, fixed_exit_ip: fixedIp || undefined, started: nowIso() });
  const count = cfg.count || 20;
  for (let i = 1; i <= count; i++) {
    const sid = cfg.session === "fixed" ? fixedSid : sessionID();
    let proxySid = "", proxyMode = cfg.proxy || "fresh";
    if (proxyMode === "fresh") proxySid = randSid();
    else if (proxyMode === "fixed") proxySid = fixedProxySid;
    const ip = proxyMode === "fixed" ? fixedIp : await resolveIpFor(proxySid, proxyMode);
    const rec = await gwRequest({
      sessionId: sid, proxySid, proxyMode, model: MODEL, phase: "seq", idx: i,
      extra: { exit_ip: ip, session_mode: cfg.session || "fresh", rec: { n: i } },
    });
    if (cfg.stop_on_429 && rec.status === 429) { emit({ event: "stop_on_429", at: i, ts: nowIso() }); break; }
    if (cfg.stop_on_non200 && rec.status !== 200) { emit({ event: "stop_on_non200", at: i, status: rec.status, ts: nowIso() }); break; }
    if (i < count) await sleep(GAP);
  }
  emit({ event: "done", ended: nowIso() });
}

async function modeRepro() {
  // cfg.variant: "A" = fresh SID each pre req (task literal), "B" = fixed SID across pre reqs (bridge mimic)
  const variant = cfg.variant || "B";
  const fixedSid = sessionID();
  emit({ event: "start", cfg: { ...cfg, outdir: OUTDIR }, variant, fixed_sid: fixedSid, started: nowIso() });
  let first429 = null;
  const preCount = cfg.pre_count ?? 10;
  for (let i = 1; i <= preCount; i++) {
    const sid = variant === "B" ? fixedSid : sessionID();
    const proxySid = randSid();
    const ip = await exitIp(proxySid, "fresh");
    const rec = await gwRequest({
      sessionId: sid, proxySid, proxyMode: "fresh", model: MODEL, label: cfg.label, phase: "pre", idx: i,
      extra: { exit_ip: ip, session_mode: variant === "B" ? "fixed" : "fresh", rec: { n: i, variant } },
    });
    if (rec.status === 429 && !first429) first429 = { ts: rec.ts, n: i, phase: "pre", status: rec.status };
    if (i < preCount) await sleep(GAP);
  }
  const wallProxies = [];
  let wallAttempts = cfg.wall_attempts ?? 9;
  for (let a = 1; a <= wallAttempts; a++) {
    const sid = variant === "B" ? fixedSid : sessionID();
    const proxySid = randSid();
    if (a === 1) wallProxies.push(proxySid);
    const ip = await exitIp(proxySid, "fresh");
    const rec = await gwRequest({
      sessionId: sid, proxySid, proxyMode: "fresh", model: MODEL, label: cfg.label, phase: "wall", idx: a,
      extra: { exit_ip: ip, session_mode: variant === "B" ? "fixed" : "fresh", rec: { attempt: a, variant } },
    });
    if (rec.status === 429 && !first429) first429 = { ts: rec.ts, n: preCount + 1, phase: "wall", attempt: a, status: rec.status, retry_after: rec.retry_after };
    if (a < wallAttempts) await sleep(GAP);
  }
  // Immediate post-wall probes (2.2): fresh SID + fresh IP; fresh SID on same IP as wall attempt 1
  {
    const proxySid = randSid();
    const ip = await exitIp(proxySid, "fresh");
    const rec = await gwRequest({
      sessionId: sessionID(), proxySid, proxyMode: "fresh", model: MODEL, label: cfg.label, phase: "post_fresh_sid_fresh_ip", idx: 1,
      extra: { exit_ip: ip, session_mode: "fresh", rec: { variant } },
    });
    if (rec.status === 429 && !first429) first429 = { ts: rec.ts, n: preCount + wallAttempts + 1, phase: "post_fresh_sid_fresh_ip", status: rec.status };
  }
  await sleep(GAP);
  {
    const proxySid = wallProxies[0] || randSid();
    const ip = await exitIp(proxySid, "fresh");
    const rec = await gwRequest({
      sessionId: sessionID(), proxySid, proxyMode: "fresh", model: MODEL, label: cfg.label, phase: "post_fresh_sid_same_ip", idx: 1,
      extra: { exit_ip: ip, session_mode: "fresh", rec: { variant } },
    });
    if (rec.status === 429 && !first429) first429 = { ts: rec.ts, n: preCount + wallAttempts + 2, phase: "post_fresh_sid_same_ip", status: rec.status };
  }
  emit({ event: "summary", variant, fixed_sid: fixedSid, pre_count: preCount, wall_attempts: wallAttempts, first429, ended: nowIso() });
}

async function modeBurnIp() {
  const proxySid = cfg.proxy_sid || randSid();
  const ip = await exitIp(proxySid, "fresh");
  emit({ event: "start", cfg: { ...cfg, outdir: OUTDIR }, proxy_sid: proxySid, exit_ip: ip, started: nowIso() });
  const count = cfg.count || 45;
  let first429 = null;
  for (let i = 1; i <= count; i++) {
    const sid = sessionID();
    const rec = await gwRequest({
      sessionId: sid, proxySid, proxyMode: "fresh", model: MODEL, label: cfg.label, phase: "burn", idx: i,
      extra: { exit_ip: ip, session_mode: "fresh", rec: { n: i, proxy_sid_full: proxySid } },
    });
    if (rec.status === 429) { first429 = { ts: rec.ts, n: i, retry_after: rec.retry_after, error_type: rec.error_type, error_message: rec.error_message }; emit({ event: "first429", ...first429 }); break; }
    if (i < count) await sleep(GAP);
  }
  emit({ event: "summary", proxy_sid: proxySid, exit_ip: ip, first429, ended: nowIso() });
}

async function modePollSession() {
  const sid = cfg.sid;
  if (!sid) throw new Error("poll_session needs cfg.sid");
  emit({ event: "start", cfg: { ...cfg, outdir: OUTDIR }, sid, started: nowIso() });
  const maxPolls = cfg.max_polls || 80;
  for (let n = 1; n <= maxPolls; n++) {
    const proxySid = randSid();
    const ip = await exitIp(proxySid, "fresh");
    const rec = await gwRequest({
      sessionId: sid, proxySid, proxyMode: "fresh", model: MODEL, label: cfg.label, phase: "poll_session", idx: n,
      extra: { exit_ip: ip, session_mode: "fixed", rec: { poll: n, sid } },
    });
    if (rec.status === 200) { emit({ event: "recovered", at: rec.ts, poll: n, elapsed_ms: Date.now() - cfg.t0_ms, elapsed_s: Math.round((Date.now() - cfg.t0_ms) / 1000) }); break; }
    if (n < maxPolls) await sleep(cfg.interval_ms || 60000);
  }
  emit({ event: "done", ended: nowIso() });
}

async function modePollIp() {
  const proxySid = cfg.proxy_sid;
  const ip = await exitIp(proxySid, "fresh");
  emit({ event: "start", cfg: { ...cfg, outdir: OUTDIR }, proxy_sid: proxySid, exit_ip: ip, started: nowIso() });
  const maxPolls = cfg.max_polls || 80;
  for (let n = 1; n <= maxPolls; n++) {
    const sid = sessionID();
    const rec = await gwRequest({
      sessionId: sid, proxySid, proxyMode: "fresh", model: MODEL, label: cfg.label, phase: "poll_ip", idx: n,
      extra: { exit_ip: ip, session_mode: "fresh", rec: { poll: n, proxy_sid: proxySid } },
    });
    if (rec.status === 200) { emit({ event: "recovered", at: rec.ts, poll: n, elapsed_ms: Date.now() - cfg.t0_ms, elapsed_s: Math.round((Date.now() - cfg.t0_ms) / 1000) }); break; }
    if (n < maxPolls) await sleep(cfg.interval_ms || 60000);
  }
  emit({ event: "done", ended: nowIso() });
}

async function modeOne() {
  const sid = cfg.session === "fixed" && cfg.sid ? cfg.sid : sessionID();
  const proxyMode = cfg.proxy || "fresh";
  const proxySid = (proxyMode === "fixed" || proxyMode === "fresh") ? (cfg.proxy_sid || randSid()) : "";
  const ip = proxyMode === "fixed" ? await exitIp(proxySid, "fresh") : await resolveIpFor(proxySid, proxyMode);
  const rec = await gwRequest({
    sessionId: sid, proxySid, proxyMode, model: MODEL, label: cfg.label, phase: cfg.phase || "one", idx: 1,
    extra: { exit_ip: ip, session_mode: cfg.session || "fresh", rec: { note: cfg.note || "" } },
  });
  emit({ event: "summary", status: rec.status, error_type: rec.error_type, retry_after: rec.retry_after, ended: nowIso() });
}

const mode = cfg.mode;
if (mode === "seq") await modeSeq();
else if (mode === "repro") await modeRepro();
else if (mode === "burn_ip") await modeBurnIp();
else if (mode === "poll_session") await modePollSession();
else if (mode === "poll_ip") await modePollIp();
else if (mode === "one") await modeOne();
else { console.error("unknown mode " + mode); process.exit(2); }
