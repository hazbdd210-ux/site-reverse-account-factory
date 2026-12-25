// Header-dumping 429 probe (lives in scripts/). Reads $BRIDGE_CONFIG, then ../config.json, then /opt/opencode-bridge/config.json.
// Header-dumping probe for 429 diagnostics. Usage:
// BUN_BE_BUN=1 /root/.opencode/bin/opencode scripts/opencode_bridge_probe429.mjs <mode> [ua] [model]
// mode: fresh | direct | rot ; prints status, rate-limit headers and first 400 chars of body.
// Never prints proxy URL or credentials.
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
const mode = process.argv[2] || "fresh";
const ua = process.argv[3] || CFG.user_agent || "opencode/latest/3.0.0/cli";
const model = process.argv[4] || "deepseek-v4.1-flash-free";
const crypto = globalThis.crypto;
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function sessionID() {
  let r = Date.now();
  const o = BigInt(r) * 0x1000n + BigInt(1);
  const a = ~o;
  let hex = "";
  for (let f = 0; f < 6; f++) hex += Number((a >> BigInt(40 - 8 * f)) & 0xffn).toString(16).padStart(2, "0");
  const rnd = crypto.getRandomValues(new Uint8Array(14));
  let tail = "";
  for (const b of rnd) tail += B62[b % 62];
  return "ses_" + hex + tail;
}
function proxyUrl() {
  if (mode === "direct") return null;
  const u = new URL(CFG.proxy);
  const b = crypto.getRandomValues(new Uint8Array(6));
  const rid = process.env.PROBE_SID || [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  const base = u.username.split("-sid-")[0];
  u.username = mode === "rot" ? base : `${base}-sid-${rid}`;
  return u.toString();
}
const sid = sessionID();
const headers = {
  "Content-Type": "application/json",
  "x-opencode-client": "cli",
  "x-opencode-project": process.env.PROBE_PROJECT || CFG.project_id || "global",
  "x-opencode-session": sid,
  "x-opencode-session-id": sid,
  "x-session-affinity": sid,
  "x-session-id": sid,
  Connection: "close",
  "User-Agent": ua,
};
if (process.env.PROBE_NOAUTH !== "1") headers.Authorization = "Bearer public";
const bodyObj = {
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
};
if (process.env.PROBE_NOTOOLS === "1") { delete bodyObj.tools; delete bodyObj.max_tokens; bodyObj.max_completion_tokens = 8; }
if (process.env.PROBE_BRIDGEBODY === "1") {
  delete bodyObj.max_tokens;
  bodyObj.max_completion_tokens = 8;
  bodyObj.tools = [
    { type: "function", function: { name: "read", description: "Read the contents of a file or directory.", parameters: { type: "object", properties: { path: { type: "string", description: "File or directory to read" } }, required: ["path"], additionalProperties: false } } },
    { type: "function", function: { name: "bash", description: "Run a shell command.", parameters: { type: "object", properties: { command: { type: "string", description: "Shell command to run" } }, required: ["command"], additionalProperties: false } } },
  ];
}
const body = JSON.stringify(bodyObj);
const opts = { method: "POST", headers, body, keepalive: false };
const p = proxyUrl();
if (p) opts.proxy = p;
if (process.env.PROBE_DEBUG === "1") {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  console.error("DBG body_sha=" + [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,"0")).join("").slice(0,16) + " proxy=" + (p||"direct").replace(/:[^:@/]+@/, ":REDACTED@") + " headers=" + Object.keys(headers).join(",") + " model=" + model + " ua=" + ua);
}
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 30000);
opts.signal = ctrl.signal;
const t0 = Date.now();
let status = 0, text = "", hdrs = {};
try {
  const res = await fetch("https://opencode.ai/inference/openai/v1/chat/completions", opts);
  status = res.status;
  for (const [k, v] of res.headers) {
    if (/retry|rate|limit|reset|error/i.test(k)) hdrs[k] = v;
  }
  text = await res.text();
} catch (e) {
  text = String(e?.message || e);
} finally {
  clearTimeout(timer);
}
console.log(JSON.stringify({ mode, ua, model, status, ms: Date.now() - t0, headers: hdrs, body: text.slice(0, 400) }));
