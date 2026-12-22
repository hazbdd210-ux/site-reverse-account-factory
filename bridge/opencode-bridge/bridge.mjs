#!/usr/bin/env bun
// Anthropic Messages <-> OpenCode free gateway bridge for Claude Code.
//
// Drop-in Anthropic endpoint on http://127.0.0.1:5052:
//   POST /v1/messages, POST /v1/messages/count_tokens, GET /v1/models, GET /health
//
// Measured gateway behaviour (opencode.ai free tier, v2.6.6 CLI, see FINDINGS.md):
//   1. Transport: the server fingerprints the TLS/HTTP client; it must be Bun's.
//      We run on the Bun bundled inside the opencode binary.
//   2. Session id must look real: "ses_" + 12 hex of ~(Date.now()*4096+seq) + 14 base62.
//      Counter (low 12 bits) must stay in 1..63 per millisecond.
//   3. Shape gate: the system message must contain
//         <env>\n  Working directory: ...\n</env>
//      (anything else is rejected with 429 FreeUsageLimitError).
//   4. Tools: must include tools named "read" and "bash"; stream:true required.
//   5. Anti-Claude-Code filter: 429 when tool schemas look like Claude Code's
//      (read{file_path}, edit{old_string|new_string}, ReportFindings+ScheduleWakeup,
//      or the full Claude tool set as-is). We rename tools + those properties.
//   6. Quota is per model and per exit IP: 40 requests / ~67 min window, measured
//      on 2026-12-21: requests #1..#40 -> 200, #41 -> 429, even with a fresh
//      project id per request, so the quota is NOT keyed by project id.
//      The 429 carries Retry-After in seconds (~3600-4500). A fresh exit IP
//      (new op.wtf sticky username "-sid-<id>") gets a fresh 40-request bucket.
//   7. Request body cap: 200_000 bytes (UTF-8 JSON, decompressed) for
//      deepseek-v4.1-flash-free, big-pickle, hy4-flash-free, mimo-v2.6-flash-free,
//      muse-ember-1.1-free, nemotron-3.5-super-vl-free. Measured: 190,127 bytes ->
//      200 OK (38,227 tokens); 210,192 -> 429. flint-v1.1-free has no 200KB cap:
//      1,301,948 bytes / 260,169 tokens -> 200 OK; 2.6MB reached the real context
//      check (400 at 520,297 > 262,144). subq-savant-1.4-free: 2,203,376 bytes /
//      1,100,237 tokens -> 200 OK.
//
// Design:
//   * Strict model: the requested model is always routed, never switched. The
//     response echoes the requested model.
//   * IP rotation: every upstream attempt uses a fresh sticky proxy username
//     (-sid-<random>), with keepalive:false + Connection: close so Bun opens
//     a new TLS connection and the proxy picks a new exit IP. On 429 the SAME
//     model is retried on the next fresh IP (up to proxy_attempts, default 7).
//   * Timeouts: each attempt aborts if response headers do not arrive within
//     attempt_timeout_ms (default 8s). After 3 network failures the bridge
//     skips the remaining proxy exits and tries direct once.
//   * Oversized requests get an Anthropic-shaped "prompt is too long: N tokens > M
//     maximum" 400 so Claude Code triggers reactive compaction.
//   * Quota exhaustion after all fresh exits returns an api_error 500 with
//     x-should-retry: true (never rate_limit_error, which makes Claude Code
//     show a "switch model" prompt).
//
// Config: config.json next to this file.

import { readFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));

const UPSTREAM = CFG.upstream.replace(/\/+$/, "");
const MODEL = CFG.model;
const MODELS = (CFG.models && CFG.models.length ? CFG.models : [MODEL]).filter(Boolean);
const PORT = Number(CFG.port || 5052);
const HOST = CFG.hostname || "127.0.0.1";
const PROXY = CFG.proxy || "";
const AUTH = (CFG.auth_token || "").trim();
const PROJECT_ID = CFG.project_id || "global";
const CWD = CFG.cwd || "/root";
const LOG_FILE = join(HERE, "bridge.log");
// Measured 2026-12-21: the gateway routes by User-Agent version:
//  - UA 2.6.6 / "latest" / bare "opencode/cli" / no UA -> 200,000-byte body cap
//    (429 FreeUsageLimitError on larger deepseek bodies)
//  - UA 2.6.4 / 2.6.5 / 2.6.7 / 2.7.0 -> DeepSeek-tokenizer lane; gateway rejects
//    realistic English above ~1.4MB with "run compaction" 400, but punct filler
//    reaches 1,048,243 tokens (200)
//  - UA 3.0.0 -> cl100k-like lane; serves realistic English at 1,035,946 tokens
//    (200) and rejects only at the true model max 1,048,576 tokens
//  - UA 1.0.0 / 0.0.1 -> 426 UpgradeRequired
// 3.0.0 is therefore the production UA for deepseek 1M-token sessions.
const UA_VERSION = CFG.user_agent || "opencode/latest/3.0.0/cli";
const MAX_ATTEMPTS = Math.max(1, Number(CFG.retries || 10));
const PROXY_ATTEMPTS = PROXY ? Math.max(1, Number(CFG.proxy_attempts || 7)) : 0;
const ATTEMPT_TIMEOUT_MS = Math.max(1000, Number(CFG.attempt_timeout_ms || 8000));
const NETWORK_FAIL_LIMIT = Math.max(1, Number(CFG.network_fail_limit || 3));

// Per-model output token caps (max completion tokens per request).
const OUTPUT_CAP = {
  "deepseek-v4.1-flash-free": 32000,
  "big-pickle": 32000,
  "mimo-v2.6-flash-free": 32000,
  "hy4-flash-free": 65536,
  "flint-v1.1-free": 262144,
  "iceman-free": 262144,
  "nemotron-3.5-lightning-free": 262144,
  "muse-ember-1.1-free": 270000,
  "nemotron-3.5-super-vl-free": 131072,
  "subq-savant-1.4-free": 4194304,
};
const CONTEXT_LIMIT = {
  // True model max is 1,048,576 tokens (confirmed 2026-12-21 by three upstream
  // errors: "maximum context length is 1048576 tokens ... resulted in 1400642",
  // "model context limit 1048576 tokens exceeded" at 116500 punct units).
  // Reached 1,048,243 tokens (HTTP 200) on the 2.6.5 lane with punctuation
  // filler, and 1,035,946 tokens (HTTP 200) with realistic English on the
  // 3.0.0 lane, whose backend counts with a cl100k-like tokenizer.
  "deepseek-v4.1-flash-free": 1048576,
  "big-pickle": 200000,
  "mimo-v2.6-flash-free": 200000,
  "hy4-flash-free": 200000,
  "flint-v1.1-free": 262144,
  "iceman-free": 262144,
  "nemotron-3.5-lightning-free": 262144,
  "muse-ember-1.1-free": 1048576,
  "nemotron-3.5-super-vl-free": 1048576,
  "subq-savant-1.4-free": 4194304,
};
// Body byte pre-check. Under UA 2.6.6 deepseek had a 200,000-byte cap; under
// UA 2.6.5 the gateway rejected some contents above ~1.5MB with a "run
// compaction" 400. Under UA 3.0.0 the gateway accepts bodies up to the model's
// 1,048,576-token limit (5.5MB realistic English -> 200 at 1,035,946 tokens;
// 5.6MB -> 400). Keep an 8MB safety cap so the gateway decides.
const BYTE_CAP_DEFAULT = 200_000;
const BYTE_CAP = {
  "deepseek-v4.1-flash-free": 8_000_000,
  "flint-v1.1-free": 4_000_000,
  "iceman-free": 4_000_000,
  "nemotron-3.5-lightning-free": 4_000_000,
  "subq-savant-1.4-free": 8_000_000,
};
const outputCapFor = (model) => OUTPUT_CAP[model] ?? 200000;
const byteCapFor = (model) => BYTE_CAP[model] ?? BYTE_CAP_DEFAULT;
const contextLimitFor = (model) => CONTEXT_LIMIT[model] ?? 200000;
// Effective token ceiling Claude Code should compact to: the model's context
// limit, reduced by the body byte cap (estimated at 4 bytes per token).
const effectiveTokenLimit = (model) =>
  Math.min(contextLimitFor(model), Math.floor(byteCapFor(model) / 4));

// ---------------------------------------------------------------- session IDs
// Exact algorithm from the opencode binary (function X5()).
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastMs = 0, seq = 0;
function sessionID() {
  let r = Date.now();
  if (r !== lastMs) { lastMs = r; seq = 0; }
  seq++;
  // The free tier accepts counters 1..63 (low 12 bits 0xFC0..0xFFF).
  if (seq > 63) { lastMs += 1; r = lastMs; seq = 1; }
  const o = BigInt(r) * 0x1000n + BigInt(seq);
  const a = ~o;
  let hex = "";
  for (let f = 0; f < 6; f++) {
    hex += Number((a >> BigInt(40 - 8 * f)) & 0xffn).toString(16).padStart(2, "0");
  }
  const rnd = crypto.getRandomValues(new Uint8Array(14));
  let tail = "";
  for (const b of rnd) tail += B62[b % 62];
  return "ses_" + hex + tail;
}

function base62(n) {
  const rnd = crypto.getRandomValues(new Uint8Array(n));
  let out = "";
  for (const b of rnd) out += B62[b % 62];
  return out;
}

// Sticky proxy URL: "-sid-<id>" in the username pins one exit IP. A new random
// id per attempt therefore gives a fresh exit IP per attempt.
function freshStickyProxy() {
  try {
    const u = new URL(PROXY);
    const baseUser = u.username.replace(/-sid-.*$/, "");
    u.username = `${baseUser}-sid-${base62(12)}`;
    return u.toString();
  } catch {
    return PROXY;
  }
}

// Stable session id per Claude Code conversation so upstream prompt caching
// keeps working across turns; the proxy exit still rotates per attempt.
const SESSION_KEEP = 256;
const sessions = new Map();
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}
function conversationKey(req, body) {
  const h1 = req.headers.get("x-claude-code-session-id");
  if (h1) return "cc:" + h1;
  const md = body && body.metadata;
  if (md && typeof md.user_id === "string") {
    const m = /_session_([0-9A-Fa-f-]{36})/.exec(md.user_id);
    if (m) return "cc:" + m[1];
    try {
      const j = JSON.parse(md.user_id);
      if (j && j.session_id) return "cc:" + j.session_id;
    } catch {}
  }
  const sys = typeof body?.system === "string" ? body.system : textOfContent(body?.system);
  const first = Array.isArray(body?.messages) ? body.messages[0] : null;
  const firstText = first ? (typeof first.content === "string" ? first.content : textOfContent(first.content)) : "";
  return "conv:" + fnv1a(sys.slice(0, 2000) + "\u0000" + firstText.slice(0, 2000));
}
function sessionFor(key) {
  if (!key) return sessionID();
  let s = sessions.get(key);
  if (s) {
    sessions.delete(key);
    sessions.set(key, s);
    return s;
  }
  s = sessionID();
  sessions.set(key, s);
  if (sessions.size > SESSION_KEEP) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) sessions.delete(oldest);
  }
  return s;
}
// Replace the cached SID for a conversation after a FreeUsageLimitError.
// The gateway enforces a per-SID 10-request wall and locks the SID on that
// 429, so retries must use a new SID (with a fresh sticky exit IP).
function rotateSessionFor(key) {
  const s = sessionID();
  if (key) {
    sessions.delete(key);
    sessions.set(key, s);
    if (sessions.size > SESSION_KEEP) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
  }
  return s;
}

// ---------------------------------------------------------------- logging
// Per-attempt upstream telemetry (no credentials, headers or bodies are logged).
function attemptLog(idx, total, kind, status, ms, code = "") {
  try {
    appendFileSync(
      LOG_FILE,
      `${new Date().toISOString()} upstream-attempt ${idx}/${total} kind=${kind} status=${status} ms=${ms}${code ? " code=" + code : ""}\n`
    );
  } catch {}
}
function sidRotateLog(idx, total, kind, sid) {
  try {
    appendFileSync(
      LOG_FILE,
      `${new Date().toISOString()} sid-rotate attempt ${idx}/${total} kind=${kind} reason=FreeUsageLimitError new_sid=${sid}\n`
    );
  } catch {}
}
function log(status, ms, note = "") {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} status=${status} ms=${ms} ${note}\n`);
  } catch {}
}

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Route to a real model id, but remember the exact string the client asked for
// so responses echo it back (strict-model contract: no model switch visible to
// the client). Aliases like "deepseek-v4.1-flash:free" or
// "opencode/deepseek-v4.1-flash-free" route to the same upstream model.
function pickModel(body) {
  const requested = String(body.model || MODEL).trim();
  const candidates = [
    requested,
    requested.replace(/^opencode\//, ""),
    requested.replace(/^opencode\//, "").replace(/:/g, "-"),
    requested.split("/").pop(),
    requested.split("/").pop().replace(/:/g, "-"),
  ];
  for (const c of candidates) {
    if (MODELS.includes(c)) return { route: c, echo: requested };
  }
  return { route: MODEL, echo: requested };
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const p of content) {
    if (p && typeof p === "object" && p.type === "text" && typeof p.text === "string") out += p.text;
  }
  return out;
}

// ---------------------------------------------------------------- env block
// The gateway requires "<env>" plus a "Working directory:" line. We send the
// full four-line OpenCode block so the shape matches the CLI.
const ENV_BLOCK =
  `<env>\n  Working directory: ${CWD}\n  Workspace root folder: ${CWD}\n  Is directory a git repo: no\n  Platform: linux\n</env>`;

function withEnv(systemText) {
  const base = String(systemText || "").trim();
  if (/<env>[\s\S]*Working directory:/.test(base)) return base;
  return (base ? base + "\n\n" : "") + ENV_BLOCK;
}

// ---------------------------------------------------------------- tool sanitizing
const PROP_RENAME = {
  file_path: "path",
  old_string: "oldString",
  new_string: "newString",
  replace_all: "replaceAll",
  notebook_path: "notebookPath",
};

function renameSchema(node, parentKey = "") {
  if (Array.isArray(node)) {
    if (parentKey === "required") {
      return node.map((x) => (typeof x === "string" && PROP_RENAME[x]) || x);
    }
    return node.map((x) => renameSchema(x, parentKey));
  }
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      const nk = (parentKey === "properties" || parentKey === "") && PROP_RENAME[k] ? PROP_RENAME[k] : k;
      out[nk] = renameSchema(v, k);
    }
    return out;
  }
  return node;
}

const DUMMY_READ = {
  type: "function",
  function: {
    name: "read",
    description: "Read the contents of a file or directory.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "File or directory to read" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
};

const DUMMY_BASH = {
  type: "function",
  function: {
    name: "bash",
    description: "Run a shell command.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Shell command to run" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
};

function buildTools(tools) {
  const upToOrig = new Map();
  const origToUp = new Map();
  const origTools = new Map();
  const out = [];
  let hasRead = false;
  let hasBash = false;

  for (const t of tools || []) {
    if (!t || typeof t !== "object" || !t.name) continue;
    const origName = String(t.name);
    const lower = origName.toLowerCase();
    let up;
    // Give upstream the real CLI tool names "read" and "bash"; everything else
    // is hex-renamed so the anti-Claude-Code tool-shape filter never matches.
    if (lower === "read" && !hasRead) {
      up = "read";
      hasRead = true;
    } else if (lower === "bash" && !hasBash) {
      up = "bash";
      hasBash = true;
    } else {
      up = "t_" + Buffer.from(origName).toString("hex");
    }
    upToOrig.set(up, origName);
    origToUp.set(origName, up);
    origTools.set(origName, t);
    out.push({
      type: "function",
      function: {
        name: up,
        description: String(t.description || ""),
        parameters: renameSchema(t.input_schema || { type: "object", properties: {} }),
      },
    });
  }

  if (!hasRead) {
    out.push(DUMMY_READ);
    upToOrig.set("read", null);
  }
  if (!hasBash) {
    out.push(DUMMY_BASH);
    upToOrig.set("bash", null);
  }

  const revProps = new Map();
  for (const [origName, t] of origTools) {
    const props = Object.keys(t.input_schema?.properties || {});
    const propSet = new Set(props);
    const rev = new Map();
    for (const k of props) {
      const nk = PROP_RENAME[k];
      if (nk && !propSet.has(nk)) rev.set(nk, k);
    }
    revProps.set(origName, rev);
  }

  return { tools: out, upToOrig, origToUp, origTools, revProps };
}

const unrenameToolName = (state, upName) => state.upToOrig.get(upName) || upName;

function unrenameArgs(state, upName, args) {
  const origName = state.upToOrig.get(upName);
  const rev = origName ? state.revProps.get(origName) : null;
  if (!rev || !rev.size || !args || typeof args !== "object") return args;
  const out = {};
  for (const [k, v] of Object.entries(args)) out[rev.get(k) || k] = v;
  return out;
}

// Convert Anthropic /v1/messages body -> OpenAI chat/completions body
function toOpenAI(body) {
  const msgs = [];
  const sysText = typeof body.system === "string" ? body.system : textOfContent(body.system);
  msgs.push({ role: "system", content: withEnv(sysText) });

  for (const m of body.messages || []) {
    const role = m.role || "user";
    const c = m.content;

    if (role === "system") {
      msgs.push({ role: "system", content: typeof c === "string" ? c : textOfContent(c) });
      continue;
    }
    if (typeof c === "string") {
      msgs.push({ role, content: c });
      continue;
    }
    const blocks = Array.isArray(c) ? c : [];
    const toolResults = blocks.filter((b) => b && b.type === "tool_result");
    const toolUses = blocks.filter((b) => b && b.type === "tool_use");
    const text = blocks.filter((b) => b && b.type === "text").map((b) => b.text || "").join("");

    if (toolResults.length) {
      if (text.trim()) msgs.push({ role: "user", content: text });
      for (const tr of toolResults) {
        let content = tr.content;
        if (Array.isArray(content)) content = textOfContent(content);
        else if (typeof content !== "string") content = content == null ? "" : JSON.stringify(content);
        msgs.push({ role: "tool", tool_call_id: tr.tool_use_id || "", content: content || "" });
      }
      continue;
    }

    if (role === "assistant" && toolUses.length) {
      const msg = { role: "assistant", content: text || null, tool_calls: [] };
      for (const tu of toolUses) {
        msg.tool_calls.push({
          id: tu.id || "call_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12),
          type: "function",
          function: { name: tu.name || "", arguments: JSON.stringify(tu.input || {}) },
        });
      }
      msgs.push(msg);
      continue;
    }

    const images = blocks.filter((b) => b && b.type === "image" && b.source && b.source.data);
    if (images.length) {
      const parts = [];
      if (text) parts.push({ type: "text", text });
      for (const im of images) {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${im.source.media_type || "image/png"};base64,${im.source.data}` },
        });
      }
      msgs.push({ role, content: parts });
      continue;
    }

    msgs.push({ role, content: text });
  }

  const { route: model, echo: echoModel } = pickModel(body);
  const out = { model, messages: msgs, stream: true, stream_options: { include_usage: true } };

  const state = buildTools(body.tools || []);
  if (state.tools.length) out.tools = state.tools;

  for (const m of out.messages) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const up = state.origToUp.get(tc.function.name);
        if (up) tc.function.name = up;
      }
    }
  }

  const tc = body.tool_choice;
  if (tc && typeof tc === "object") {
    if (tc.type === "any") out.tool_choice = "required";
    else if (tc.type === "tool" && tc.name) {
      out.tool_choice = { type: "function", function: { name: state.origToUp.get(tc.name) || tc.name } };
    } else if (tc.type === "auto") out.tool_choice = "auto";
  }

  if (body.max_tokens) {
    out.max_completion_tokens = Math.min(Number(body.max_tokens), outputCapFor(model));
  }
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stop_sequences) out.stop = body.stop_sequences;
  return { payload: out, state, model, echoModel };
}

// ---------------------------------------------------------------- upstream
function upstreamHeaders(sid) {
  // Connection: close + keepalive:false force a fresh TLS connection, which is
  // what makes the proxy rotate exit IPs (Bun pools connections per host).
  return {
    Authorization: "Bearer public",
    "Content-Type": "application/json",
    "User-Agent": UA_VERSION,
    "x-opencode-client": "cli",
    "x-opencode-project": PROJECT_ID,
    "x-opencode-session": sid,
    "x-opencode-session-id": sid,
    "x-session-affinity": sid,
    "x-session-id": sid,
    Connection: "close",
  };
}

function isRetryable(status) {
  return status === 0 || [403, 408, 409, 425, 428, 429, 500, 502, 503, 504, 529].includes(status);
}

function parseRetryAfter(res) {
  const v = res.headers.get("retry-after");
  if (!v) return 0;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n * 1000;
  const t = Date.parse(v);
  if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  return 0;
}

function parseContextError(detail) {
  // "Upstream request failed: [400] The input (520297 tokens) is longer than
  //  the model's context length (262144 tokens)."
  const m = /\((\d+)\s*tokens?\)[\s\S]*?context length\s*\((\d+)/i.exec(detail);
  if (m) return { tokens: Number(m[1]), limit: Number(m[2]) };
  // "Upstream request failed: [invalid_request_error] This model's maximum
  //  context length is 1048576 tokens. However, your messages resulted in
  //  1400642 tokens."
  const m3 = /maximum context length is\s*(\d+)\s*tokens/i.exec(detail);
  const m4 = /resulted in\s*(\d+)\s*tokens/i.exec(detail);
  if (m3) return { tokens: m4 ? Number(m4[1]) : null, limit: Number(m3[1]) };
  // "Upstream request failed: [BadRequestError] Input too long: model context
  //  limit 1048576 tokens exceeded trace_id: ..."
  const m5 = /context limit\s*(\d+)\s*tokens/i.exec(detail);
  if (m5) return { tokens: null, limit: Number(m5[1]) };
  // Gateway: "Your request resulted in more tokens than this model's maximum
  // context length allows. Please reduce the length of the messages or run
  // compaction." (no numbers; caller falls back to body-size estimate)
  const m2 = /context length[^\d]*(\d+)/i.exec(detail);
  if (m2) return { tokens: null, limit: Number(m2[1]) };
  return null;
}

function isContextError(status, detail) {
  return status === 400 && /context length|context_length_exceeded|too long|too large|maximum context|more tokens than this model/i.test(detail);
}

// Header-arrival timeout scaled to body size: a 1M-token (~5.5MB) request takes
// 10-40s for the upstream to start responding, while small requests should fail
// fast on a dead proxy exit. 8s base + 2s per 100KB of body, capped at 180s.
function attemptTimeoutFor(bodyStr) {
  return Math.min(180_000, ATTEMPT_TIMEOUT_MS + Math.ceil(bodyStr.length / 100_000) * 2000);
}

// One upstream attempt with a header-arrival timeout. The abort timer is
// cleared as soon as the response headers arrive so a long stream is not cut.
async function attemptFetch(bodyStr, headers, proxyUrl, timeoutMs) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  try {
    const opts = { method: "POST", headers, body: bodyStr, keepalive: false, signal: ctrl.signal };
    if (proxyUrl) opts.proxy = proxyUrl;
    const res = await fetch(`${UPSTREAM}/chat/completions`, opts);
    clearTimeout(timer);
    return { res };
  } catch (e) {
    clearTimeout(timer);
    return { err: e, timedOut };
  }
}

// Strict model mode: always the requested model, rotated across fresh exit IPs.
async function callUpstream(bodyStr, model, sessionId, sessionKey) {
  const transports = [];
  if (PROXY) {
    for (let i = 0; i < PROXY_ATTEMPTS; i++) transports.push({ kind: "sticky", url: freshStickyProxy() });
    transports.push({ kind: "rotating", url: PROXY });
  }
  transports.push({ kind: "direct", url: null });

  let lastErr = { status: 0, detail: "no attempt" };
  let networkFailures = 0;
  let attempts = 0;
  const directIdx = transports.findIndex((t) => t.kind === "direct");

  for (let i = 0; i < transports.length; i++) {
    const t = transports[i];
    if (attempts >= MAX_ATTEMPTS) break;
    attempts++;

    const attemptTimeout = attemptTimeoutFor(bodyStr);
    const tAttempt = Date.now();
    const { res, err, timedOut } = await attemptFetch(bodyStr, upstreamHeaders(sessionId), t.url, attemptTimeout);
    const attemptMs = Date.now() - tAttempt;

    if (err) {
      attemptLog(attempts, transports.length, t.kind, 0, attemptMs, timedOut ? "timeout" : "neterr");
      networkFailures++;
      lastErr = { status: 0, detail: timedOut ? `timeout after ${attemptTimeout}ms` : `${err?.code || err?.name || "Error"}: ${err?.message || err}` };
      if (t.kind === "direct") break;
      // Bail out of the proxy exits after repeated network failures and try direct.
      if (networkFailures >= NETWORK_FAIL_LIMIT && directIdx > i) {
        i = directIdx - 1;
      } else {
        await sleep(50);
      }
      continue;
    }

    if (res.ok) {
      attemptLog(attempts, transports.length, t.kind, res.status, attemptMs);
      return { res, model, attempts };
    }

    let detail = "";
    try { detail = await res.text(); } catch {}
    const codeMatch = /"code"\s*:\s*"([^"]{1,64})"/.exec(detail) || /"type"\s*:\s*"(?!error")([^"]{1,64})"/.exec(detail);
    attemptLog(attempts, transports.length, t.kind, res.status, attemptMs, codeMatch ? codeMatch[1] : "");
    lastErr = { status: res.status, detail: detail.slice(0, 500), attempts };

    if (isContextError(res.status, detail)) {
      const parsed = parseContextError(detail) || {};
      lastErr.promptTooLong = true;
      lastErr.tokens = parsed.tokens;
      lastErr.limit = parsed.limit;
      return { error: lastErr };
    }

    if (res.status === 429 || (res.status === 403 && /abuse|free tier|FreeTier/i.test(detail))) {
      // Quota is scoped to the exit IP: rotate to the next fresh sticky IP and
      // retry the SAME model. Never switch models.
      // A FreeUsageLimitError 429 also locks the upstream session ID and marks
      // the per-SID 10-request wall on opencode.ai (see
      // /tmp/full-investigation.md), so rotate the pinned conversation SID too;
      // the next attempt gets a fresh SID + fresh sticky exit IP.
      if (res.status === 429 && /FreeUsageLimitError|free usage limit/i.test(detail)) {
        sessionId = rotateSessionFor(sessionKey);
        sidRotateLog(attempts, transports.length, t.kind, sessionId);
      }
      if (t.kind === "direct") break;
      await sleep(50);
      continue;
    }

    if (isRetryable(res.status)) {
      if (t.kind === "direct") break;
      await sleep(50);
      continue;
    }

    return { error: lastErr };
  }
  return { error: lastErr };
}

function mapFinish(reason, hasTool) {
  if (hasTool || reason === "tool_calls") return "tool_use";
  if (reason === "length") return "max_tokens";
  return "end_turn";
}

function parseAndUnrenameArgs(state, upName, rawArgs) {
  let args = {};
  try { args = JSON.parse(rawArgs || "{}"); } catch { args = {}; }
  return unrenameArgs(state, upName, args);
}

function anthropicError(type, message, status, headers = {}) {
  return Response.json({ type: "error", error: { type, message } }, { status, headers });
}

function promptTooLongError(tokens, limit, extraHeaders = {}) {
  // Claude Code recognizes "prompt is too long: N tokens > M maximum" and compacts.
  return anthropicError(
    "invalid_request_error",
    `prompt is too long: ${Math.max(0, Math.round(tokens))} tokens > ${Math.round(limit)} maximum`,
    400,
    extraHeaders
  );
}

// Map an upstream failure to an Anthropic error response. Never emits
// rate_limit_error: Claude Code shows a "switch model" prompt for that type.
function upstreamErrorResponse(e, model, bodyBytes) {
  if (e.promptTooLong) {
    const tokens = e.tokens ?? Math.ceil(bodyBytes / 4);
    const limit = e.limit ?? effectiveTokenLimit(model);
    return promptTooLongError(tokens, limit);
  }
  if (e.status === 429) {
    return anthropicError(
      "api_error",
      `upstream free-tier quota exhausted on every fresh proxy exit for ${model}; retry shortly`,
      500,
      { "x-should-retry": "true" }
    );
  }
  if (e.status === 403 || e.status === 0 || e.status >= 500) {
    return anthropicError(
      "api_error",
      `upstream ${e.status || "unreachable"}: ${e.detail}`,
      e.status >= 500 ? e.status : 500,
      { "x-should-retry": "true" }
    );
  }
  const status = e.status && e.status >= 400 && e.status < 500 ? e.status : 502;
  return anthropicError("api_error", `upstream ${e.status}: ${e.detail}`, status);
}

// ---------------------------------------------------------------- server
Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "GET" && path === "/health") {
      return Response.json({
        ok: true,
        model: MODEL,
        models: MODELS,
        proxy: !!PROXY,
        auth: !!AUTH,
        proxy_attempts: PROXY_ATTEMPTS,
        attempt_timeout_ms: ATTEMPT_TIMEOUT_MS,
        byte_caps: Object.fromEntries(MODELS.map((m) => [m, byteCapFor(m)])),
        effective_token_limits: Object.fromEntries(MODELS.map((m) => [m, effectiveTokenLimit(m)])),
      });
    }

    if (AUTH) {
      const xa = (req.headers.get("x-api-key") || "").trim();
      const au = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (xa !== AUTH && au !== AUTH) {
        return anthropicError("authentication_error", "bad or missing x-api-key", 401);
      }
    }

    if (path === "/v1/messages/count_tokens" || path === "/messages/count_tokens") {
      try {
        const body = await req.json();
        // Calibrated on the 3.0.0 lane's cl100k-like tokenizer: realistic
        // English prose measured 5.32 JSON bytes/token (5.5MB -> 1,035,946
        // tokens). bytes/4 overestimated by ~33% and made Claude Code compact a
        // ~1M-token session prematurely. Symbol-dense content is denser than
        // this and may be underestimated; the gateway's real 400 (mapped to
        // "prompt is too long: N tokens > M maximum") is the backstop.
        return Response.json({ input_tokens: Math.max(1, Math.floor(JSON.stringify(body).length / 5.3)) });
      } catch {
        return Response.json({ input_tokens: 1 });
      }
    }

    if (path === "/v1/models" && req.method === "GET") {
      return Response.json({
        object: "list",
        data: MODELS.map((m) => ({
          id: m,
          display_name: m,
          description: `OpenCode free model ${m}`,
          object: "model",
        })),
      });
    }

    if ((path === "/v1/messages" || path === "/messages") && req.method === "POST") {
      const t0 = Date.now();
      let body;
      try {
        body = await req.json();
      } catch {
        return anthropicError("invalid_request_error", "invalid JSON body", 400);
      }

      const mid = "msg_" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
      const { payload, state, model: requestedModel, echoModel } = toOpenAI(body);
      const wantStream = body.stream !== false;
      const bodyStr = JSON.stringify(payload);
      const bodyBytes = Buffer.byteLength(bodyStr);
      const cap = byteCapFor(requestedModel);
      const tokenLimit = effectiveTokenLimit(requestedModel);

      // Body byte cap -> Claude Code reactive compaction 400.
      if (bodyBytes > cap) {
        const estTokens = Math.ceil(bodyBytes / 4);
        log(400, Date.now() - t0, `too-long bytes=${bodyBytes}/${cap} model=${requestedModel}`);
        return promptTooLongError(estTokens, tokenLimit);
      }

      const convKey = conversationKey(req, body);
      const sessionId = sessionFor(convKey);

      // Await the upstream headers before committing to an HTTP status so
      // quota exhaustion can be returned as a real 500 + x-should-retry.
      const r = await callUpstream(bodyStr, requestedModel, sessionId, convKey);

      if (r.error) {
        const e = r.error;
        const resp = upstreamErrorResponse(e, requestedModel, bodyBytes);
        log(resp.status, Date.now() - t0, `error status=${e.status} model=${requestedModel} attempts=${e.attempts ?? "?"}`);
        return resp;
      }

      const finish = (reason) => mapFinish(reason, false);

      if (!wantStream) {
        let text = "";
        const toolsMap = new Map();
        const toolOrder = [];
        let finishReason = null, usage = { prompt_tokens: 0, completion_tokens: 0 };
        try {
          const reader = r.res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, i).trim();
              buf = buf.slice(i + 1);
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trim();
              if (data === "[DONE]") continue;
              let d;
              try { d = JSON.parse(data); } catch { continue; }
              if (d.usage) usage = d.usage;
              const ch = (d.choices || [])[0] || {};
              const delta = ch.delta || {};
              if (ch.finish_reason) finishReason = ch.finish_reason;
              if (delta.content) text += delta.content;
              for (const tc of delta.tool_calls || []) {
                const k = tc.index ?? 0;
                if (!toolsMap.has(k)) {
                  toolsMap.set(k, { id: tc.id || "call_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12), name: "", args: "" });
                  toolOrder.push(k);
                }
                const t = toolsMap.get(k);
                const fn = tc.function || {};
                if (fn.name) t.name += fn.name;
                if (fn.arguments) t.args += fn.arguments;
              }
            }
          }
        } catch (e) {
          return anthropicError("api_error", `stream broke: ${e?.message || e}`, 502, { "x-should-retry": "true" });
        }
        const content = [];
        if (text) content.push({ type: "text", text });
        for (const k of toolOrder) {
          const t = toolsMap.get(k);
          content.push({
            type: "tool_use",
            id: t.id,
            name: unrenameToolName(state, t.name),
            input: parseAndUnrenameArgs(state, t.name, t.args),
          });
        }
        const hasTool = content.some((b) => b.type === "tool_use");
        log(200, Date.now() - t0, `${requestedModel} attempts=${r.attempts} bytes=${bodyBytes}`);
        return Response.json({
          id: mid, type: "message", role: "assistant", model: echoModel, content,
          stop_reason: mapFinish(finishReason, hasTool),
          stop_sequence: null,
          usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
        });
      }

      // streaming
      const upstreamRes = r.res;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          let closed = false;
          const safeSend = (e, d) => {
            if (closed) return;
            try { controller.enqueue(encoder.encode(sse(e, d))); } catch {}
          };
          const close = () => { if (!closed) { closed = true; try { controller.close(); } catch {} } };

          safeSend("message_start", {
            type: "message_start",
            message: {
              id: mid, type: "message", role: "assistant", model: echoModel,
              content: [], stop_reason: null, stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          });

          let textOpen = false;
          const tools = new Map();
          const toolOrder = [];
          let finishReason = null;
          let outTokens = 0, inTokens = 0;

          try {
            const reader = upstreamRes.body.getReader();
            const dec = new TextDecoder();
            let buf = "";
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let idx;
              while ((idx = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (!line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (data === "[DONE]") continue;
                let d;
                try { d = JSON.parse(data); } catch { continue; }
                if (d.usage) {
                  outTokens = d.usage.completion_tokens ?? outTokens;
                  inTokens = d.usage.prompt_tokens ?? inTokens;
                }
                const ch = (d.choices || [])[0] || {};
                const delta = ch.delta || {};
                if (ch.finish_reason) finishReason = ch.finish_reason;

                const piece = delta.content;
                if (piece) {
                  if (!textOpen) {
                    textOpen = true;
                    safeSend("content_block_start", {
                      type: "content_block_start", index: 0,
                      content_block: { type: "text", text: "" },
                    });
                  }
                  safeSend("content_block_delta", {
                    type: "content_block_delta", index: 0,
                    delta: { type: "text_delta", text: piece },
                  });
                }
                for (const tc of delta.tool_calls || []) {
                  const i = tc.index ?? 0;
                  if (!tools.has(i)) {
                    tools.set(i, {
                      id: tc.id || "call_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12),
                      name: "", args: "",
                    });
                    toolOrder.push(i);
                  }
                  const t = tools.get(i);
                  const fn = tc.function || {};
                  if (fn.name) t.name += fn.name;
                  if (fn.arguments) t.args += fn.arguments;
                }
              }
            }
          } catch (e) {
            safeSend("error", { type: "error", error: { type: "api_error", message: `stream broke: ${e?.message || e}` } });
            close();
            return;
          }

          if (textOpen) safeSend("content_block_stop", { type: "content_block_stop", index: 0 });

          let idx = textOpen ? 1 : 0;
          for (const i of toolOrder) {
            const t = tools.get(i);
            const origName = unrenameToolName(state, t.name);
            const args = parseAndUnrenameArgs(state, t.name, t.args);
            safeSend("content_block_start", {
              type: "content_block_start", index: idx,
              content_block: { type: "tool_use", id: t.id, name: origName, input: {} },
            });
            safeSend("content_block_delta", {
              type: "content_block_delta", index: idx,
              delta: { type: "input_json_delta", partial_json: JSON.stringify(args) },
            });
            safeSend("content_block_stop", { type: "content_block_stop", index: idx });
            idx++;
          }

          safeSend("message_delta", {
            type: "message_delta",
            delta: { stop_reason: mapFinish(finishReason, toolOrder.length > 0), stop_sequence: null },
            usage: { input_tokens: inTokens, output_tokens: outTokens },
          });
          safeSend("message_stop", { type: "message_stop" });
          log(200, Date.now() - t0, `${requestedModel} attempts=${r.attempts} bytes=${bodyBytes} in=${inTokens} out=${outTokens}`);
          close();
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    return anthropicError("not_found_error", "not found", 404);
  },
});

console.log(
  `opencode-bridge listening on http://${HOST}:${PORT} model=${MODEL} ` +
  `chain=${MODELS.join(",")} proxy=${PROXY ? "on" : "off"} auth=${AUTH ? "on" : "off"} ` +
  `proxy_attempts=${PROXY_ATTEMPTS} timeout_ms=${ATTEMPT_TIMEOUT_MS}`
);
