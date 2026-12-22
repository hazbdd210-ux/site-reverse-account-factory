// Copied from /root/tests/quota_burn.mjs for skill use. Requires /opt/opencode-bridge/config.json.
// Throttled quota burn on one fixed sticky sid. Usage:
// BUN_BE_BUN=1 /root/.opencode/bin/opencode quota_burn.mjs <sid> <maxCount> [gapMs]
// Prints one JSON line per request. Stops at first 429. Never prints proxy creds.
import { readFileSync } from "node:fs";

const CFG = JSON.parse(readFileSync("/opt/opencode-bridge/config.json", "utf8"));
const sidPin = process.argv[2];
const maxCount = parseInt(process.argv[3] || "45", 10);
const gapMs = parseInt(process.argv[4] || "400", 10);
const ua = CFG.user_agent || "opencode/latest/3.0.0/cli";
const model = "deepseek-v4.1-flash-free";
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
function proxyFor(sid) {
  const u = new URL(CFG.proxy);
  const base = u.username.replace(/-sid-.*$/, "");
  u.username = `${base}-sid-${sid}`;
  return u.toString();
}
const body = JSON.stringify({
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let n = 1; n <= maxCount; n++) {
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
    "User-Agent": ua,
    Connection: "close",
  };
  if (process.env.PROBE_DEBUG === "1" && n === 1) {
    const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    console.error("DBG body_sha=" + [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,"0")).join("").slice(0,16) + " proxy=" + proxyFor(sidPin).replace(/:[^:@/]+@/, ":REDACTED@") + " headers=" + Object.keys(headers).join(",") + " model=" + model + " ua=" + ua);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  const t0 = Date.now();
  let status = 0, text = "", retryAfter = "";
  try {
    const res = await fetch("https://opencode.ai/inference/openai/v1/chat/completions", {
      method: "POST", headers, body, proxy: proxyFor(sidPin), signal: ctrl.signal, keepalive: false,
    });
    status = res.status;
    retryAfter = res.headers.get("retry-after") || "";
    text = await res.text();
  } catch (e) {
    text = String(e?.message || e);
  } finally {
    clearTimeout(timer);
  }
  const rec = { n, sid: sidPin, status, ms: Date.now() - t0 };
  if (retryAfter) rec.retry_after = retryAfter;
  if (status !== 200) rec.body = text.slice(0, 200);
  console.log(JSON.stringify(rec));
  if (status === 429) break;
  await sleep(gapMs);
}
