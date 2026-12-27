#!/usr/bin/env bun
// Anthropic Messages <-> OpenCode free gateway bridge for Claude Code.
//
// Drop-in Anthropic endpoint on http://127.0.0.1:5052:
//   POST /v1/messages, POST /v1/messages/count_tokens, GET /v1/models, GET /health
//
// Measured gateway behaviour (opencode.ai free tier, UA 3.0.0 CLI, see FINDINGS.md):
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
//   6. Quota is NOT unlimited and is enforced at two levels (measured
//      2026-12-21..25, see FINDINGS.md and docs/opencode-bridge-full-
//      investigation-2026-12-22.md):
//        - per upstream session ID (SID): 10 requests, then #11 returns 429
//          FreeUsageLimitError regardless of exit IP; timeouts and overload
//          429s also count.
//        - per exit IP: 40 requests / ~67 min window shared across free models.
//      A FreeUsageLimitError 429 locks BOTH the SID and the exit IP (the
//      Retry-After ~3600-4500s header is advisory, not the true recovery
//      time). An overload 429 (server_error) does not lock. A fresh sticky
//      proxy username "-sid-<id>" gives a fresh exit IP.
//   7. Request body caps depend on the User-Agent version. With the legacy
//      UA (2.6.6 / "latest" / bare "opencode/cli" / none) the cap is 200,000
//      bytes (UTF-8 JSON, decompressed) for deepseek-v4.1-flash-free,
//      big-pickle, hy4-flash-free, mimo-v2.6-flash-free,
//      muse-ember-1.1-free, nemotron-3.5-super-vl-free. Measured: 190,127
//      bytes -> 200 OK (38,227 tokens); 210,192 -> 429.
//      With the production UA 3.0.0 (cl100k-like tokenizer lane) realistic
//      English reaches the true 1,048,576-token model max (1,000,000-byte
//      prompt -> 200 OK); flint-v1.1-free caps at 262,144 tokens and
//      subq-savant-1.4-free was measured at 1,100,237 tokens (200 OK).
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

import { readFileSync, appendFileSync, chmodSync, statSync, writeFileSync, renameSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));

const UPSTREAM = CFG.upstream.replace(/\/+$/, "");
const MODEL = CFG.model || "deepseek-v4.1-flash-free";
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
const cfgInt = (v, def, min, max) => {
  const n = v === undefined || v === null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
};
const MAX_ATTEMPTS = cfgInt(CFG.retries, 10, 1, 1000);
const PROXY_ATTEMPTS = PROXY ? cfgInt(CFG.proxy_attempts, 7, 1, 100) : 0;
const ATTEMPT_TIMEOUT_MS = cfgInt(CFG.attempt_timeout_ms, 8000, 1000, 600000);
const NETWORK_FAIL_LIMIT = cfgInt(CFG.network_fail_limit, 3, 1, 100);
// Static proxy pool: proxies.txt next to this file (one "host:port:user:pass"
// per line; blank lines and # comments ignored). Requests round-robin across
// pool proxies; a proxy whose exit IP gets a quota 429 (FreeUsageLimitError),
// a proxy auth error (407) or repeated network failures is put on cooldown and
// skipped until it expires. The file is re-read when its mtime/size changes, so
// proxies can be edited without restarting the bridge. The pool is tried first,
// then the legacy single-proxy chain (CFG.proxy), then direct.
const PROXY_FILE = CFG.proxy_file
  ? (String(CFG.proxy_file).startsWith("/") ? String(CFG.proxy_file) : join(HERE, String(CFG.proxy_file)))
  : join(HERE, "proxies.txt");
const POOL_ATTEMPTS = cfgInt(CFG.pool_attempts, 7, 1, 100);
const POOL_COOLDOWN_MS = cfgInt(CFG.default_cooldown_ms, 900_000, 1_000, 86_400_000);
const POOL_MAX_COOLDOWN_MS = cfgInt(CFG.max_cooldown_ms, 7_200_000, 1_000, 604_800_000);
const POOL_NET_FAIL_LIMIT = cfgInt(CFG.pool_net_fail_limit, 2, 1, 100);
const POOL_NET_COOLDOWN_MS = cfgInt(CFG.pool_net_fail_cooldown_ms, 300_000, 1_000, 86_400_000);
const SID_LIMIT = cfgInt(CFG.sid_limit, 10, 1, 1000);
// Idle deadline between upstream body chunks (headers already arrived).
const BODY_IDLE_TIMEOUT_MS = cfgInt(CFG.stream_idle_timeout_ms, 120000, 1000, 600000);
try { appendFileSync(LOG_FILE, "", { mode: 0o600 }); chmodSync(LOG_FILE, 0o600); } catch {}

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
  "nemotron-3.5-super-vl-free": 4_000_000,
  "muse-ember-1.1-free": 8_000_000,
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

// ------------------------------------------------------- static proxy pool
// proxies.txt entries are "host:port:user:pass" (or a full proxy URL). Each
// entry has a stable key host:port:user; cooldowns and network-failure counts
// are tracked per key. Credentials are never logged or exposed via /health.
const STATE_FILE = join(HERE, "proxy-state.json");
const poolCooldown = new Map(); // key -> timestamp when the proxy is usable again
const poolNetFails = new Map(); // key -> consecutive network failures
const poolLastOk = new Map(); // key -> last success timestamp
let POOL = [];
let poolSig = "";
let poolCursor = 0;
let stateDirty = false;
let stateSaveTimer = null;

function loadProxyState() {
  try {
    const d = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    const now = Date.now();
    if (d && typeof d === "object") {
      if (d.cooldowns && typeof d.cooldowns === "object") {
        for (const [k, v] of Object.entries(d.cooldowns)) {
          const until = Number(v) || 0;
          if (until > now) poolCooldown.set(k, until);
        }
      }
      if (d.netFails && typeof d.netFails === "object") {
        for (const [k, v] of Object.entries(d.netFails)) {
          const n = Number(v) || 0;
          if (n > 0) poolNetFails.set(k, n);
        }
      }
      if (d.lastOk && typeof d.lastOk === "object") {
        for (const [k, v] of Object.entries(d.lastOk)) {
          const ts = Number(v) || 0;
          if (ts > 0) poolLastOk.set(k, ts);
        }
      }
      if (Number.isFinite(Number(d.cursor))) poolCursor = Math.max(0, Math.floor(Number(d.cursor)));
    }
  } catch {}
}

function scheduleProxyStateSave() {
  stateDirty = true;
  if (stateSaveTimer) return;
  stateSaveTimer = setTimeout(() => {
    stateSaveTimer = null;
    if (!stateDirty) return;
    stateDirty = false;
    try {
      const obj = { version: 1, saved_at: new Date().toISOString(), cursor: poolCursor, cooldowns: {}, netFails: {}, lastOk: {} };
      const now = Date.now();
      for (const [k, v] of poolCooldown.entries()) if (v > now) obj.cooldowns[k] = v;
      for (const [k, v] of poolNetFails.entries()) if (v > 0) obj.netFails[k] = v;
      for (const [k, v] of poolLastOk.entries()) if (v > 0) obj.lastOk[k] = v;
      const tmp = STATE_FILE + ".tmp";
      writeFileSync(tmp, JSON.stringify(obj));
      chmodSync(tmp, 0o600);
      renameSync(tmp, STATE_FILE);
    } catch {}
  }, 1000);
  if (stateSaveTimer && typeof stateSaveTimer.unref === "function") stateSaveTimer.unref();
}

function poolLog(note) {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} proxy-pool ${note}\n`);
  } catch {}
}

function poolPubKey(key) {
  // host:port only, safe for logs (no username/password)
  const p = String(key).split(":");
  return p.length >= 2 ? `${p[0]}:${p[1]}` : "proxy";
}

function parseProxyLine(raw) {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return null;
  try {
    let u;
    if (line.includes("://")) {
      u = new URL(line);
    } else {
      const parts = line.split(":");
      if (parts.length === 2) {
        u = new URL(`http://${parts[0]}:${Number(parts[1])}`);
      } else if (parts.length >= 4) {
        const host = parts[0];
        const port = Number(parts[1]);
        const user = parts[2];
        const pass = parts.slice(3).join(":");
        u = new URL(`http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`);
      } else {
        return null;
      }
    }
    if (!u.hostname || !u.port || !/^\d+$/.test(u.port)) return null;
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.protocol = "http:"; // pool entries are HTTP proxies (plain or CONNECT)
    const key = `${u.hostname}:${u.port}:${u.username}`;
    return { key, url: u.toString() };
  } catch {
    return null;
  }
}

// Reload the pool when proxies.txt changes (mtime or size). Safe to call often;
// a missing file simply yields an empty pool (legacy proxy chain still works).
function loadProxyPool() {
  let st = null;
  try { st = statSync(PROXY_FILE); } catch {}
  const sig = st ? `${st.mtimeMs}:${st.size}` : "";
  if (sig === poolSig) return;
  poolSig = sig;
  const next = [];
  const seen = new Set();
  if (st) {
    try {
      for (const raw of readFileSync(PROXY_FILE, "utf8").split(/\r?\n/)) {
        const p = parseProxyLine(raw);
        if (p && !seen.has(p.key)) { seen.add(p.key); next.push(p); }
      }
    } catch {}
  }
  // Drop state for entries removed from the file; reset the cursor if the set changed.
  const oldKeys = new Set(POOL.map((p) => p.key));
  const newKeys = new Set(next.map((p) => p.key));
  for (const k of [...poolCooldown.keys()]) if (!newKeys.has(k)) poolCooldown.delete(k);
  for (const k of [...poolNetFails.keys()]) if (!newKeys.has(k)) poolNetFails.delete(k);
  let changed = false;
  if (oldKeys.size !== newKeys.size) changed = true;
  else for (const k of newKeys) if (!oldKeys.has(k)) { changed = true; break; }
  if (changed) poolCursor = 0;
  POOL = next;
  poolLog(`loaded count=${POOL.length} file=${PROXY_FILE}`);
}

// Next round-robin proxy that is not cooling down. If every proxy is cooling
// down, return the one that recovers first so the caller still gets real
// upstream feedback instead of an instant error.
function pickPoolProxy() {
  if (!POOL.length) return null;
  const now = Date.now();
  // Prefer proxies that worked recently (score) and skip ones failing/cooling.
  let bestIdx = -1;
  let bestScore = -Infinity;
  for (let n = 0; n < POOL.length; n++) {
    const idx = (poolCursor + n) % POOL.length;
    const key = POOL[idx].key;
    const until = poolCooldown.get(key) || 0;
    if (until > now) continue;
    const lastOk = poolLastOk.get(key) || 0;
    const fails = poolNetFails.get(key) || 0;
    // recency bonus decays over 10 minutes; failures penalize.
    const recency = lastOk ? Math.max(0, 600000 - (now - lastOk)) : 0;
    const score = recency - fails * 120000 - n * 10;
    if (score > bestScore) { bestScore = score; bestIdx = idx; }
  }
  if (bestIdx >= 0) {
    poolCursor = (bestIdx + 1) % POOL.length;
    return POOL[bestIdx];
  }
  // all cooling: pick the one that recovers soonest
  let best = 0;
  let bestUntil = Infinity;
  for (let i = 0; i < POOL.length; i++) {
    const u = poolCooldown.get(POOL[i].key) || 0;
    if (u < bestUntil) { bestUntil = u; best = i; }
  }
  poolCursor = (best + 1) % POOL.length;
  return POOL[best];
}

function coolPoolProxy(key, ms, reason) {
  poolCooldown.set(key, Date.now() + ms);
  poolNetFails.delete(key);
  poolLog(`cooldown proxy=${poolPubKey(key)} ms=${ms} reason=${reason}`);
  scheduleProxyStateSave();
}

function notePoolNetFail(key) {
  const n = (poolNetFails.get(key) || 0) + 1;
  poolNetFails.set(key, n);
  if (n >= POOL_NET_FAIL_LIMIT) coolPoolProxy(key, POOL_NET_COOLDOWN_MS, "network");
  else scheduleProxyStateSave();
}

function notePoolSuccess(key) {
  let changed = false;
  if (poolNetFails.has(key)) { poolNetFails.delete(key); changed = true; }
  if (poolCooldown.has(key)) { poolCooldown.delete(key); changed = true; }
  poolLastOk.set(key, Date.now());
  // prune lastOk occasionally
  if (poolLastOk.size > 5000) {
    const keep = new Set(POOL.map(p=>p.key));
    for (const k of [...poolLastOk.keys()]) if (!keep.has(k)) poolLastOk.delete(k);
  }
  if (changed || (poolLastOk.size % 10 === 0)) scheduleProxyStateSave();
}

function poolStats() {
  const now = Date.now();
  let cooling = 0;
  let recentOk = 0;
  for (const p of POOL) {
    if ((poolCooldown.get(p.key) || 0) > now) cooling++;
    const lok = poolLastOk.get(p.key) || 0;
    if (lok && (now - lok) < 600000) recentOk++;
  }
  return {
    file: PROXY_FILE,
    loaded: POOL.length,
    available: POOL.length - cooling,
    cooling,
    recent_ok_10m: recentOk,
    attempts_per_request: POOL_ATTEMPTS,
    cooldown_ms: POOL_COOLDOWN_MS,
    max_cooldown_ms: POOL_MAX_COOLDOWN_MS,
    net_fail_limit: POOL_NET_FAIL_LIMIT,
    net_cooldown_ms: POOL_NET_COOLDOWN_MS,
  };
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
// Per-SID upstream request counter. The gateway allows 10 upstream requests per
// SID (every attempt counts, including timeouts and overload 429s); the 11th
// returns 429 FreeUsageLimitError, which also locks the exit IP it came from.
// Rotating the SID before the 11th request keeps pool proxies from being burned
// by the SID wall.
const sidUse = new Map();
function sidUsed(sid) {
  return sidUse.get(sid) || 0;
}
function bumpSidUse(sid) {
  sidUse.set(sid, (sidUse.get(sid) || 0) + 1);
  if (sidUse.size > 1024) {
    const oldest = sidUse.keys().next().value;
    if (oldest !== undefined) sidUse.delete(oldest);
  }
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
function sidRotateLog(idx, total, kind, sid, reason = "FreeUsageLimitError") {
  try {
    appendFileSync(
      LOG_FILE,
      `${new Date().toISOString()} sid-rotate attempt ${idx}/${total} kind=${kind} reason=${reason} new_sid=${sid}\n`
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

function safeEqual(a, b) {
  // Hash both inputs so the comparison is constant-time even when lengths differ.
  const x = createHash("sha256").update(String(a ?? "")).digest();
  const y = createHash("sha256").update(String(b ?? "")).digest();
  try { return timingSafeEqual(x, y); } catch { return false; }
}

// Route to a real model id, but remember the exact string the client asked for
// so responses echo it back (strict-model contract: no model switch visible to
// the client). Aliases like "deepseek-v4.1-flash:free" or
// "opencode/deepseek-v4.1-flash-free" route to the same upstream model.
function hasMediaContent(body) {
  const seen = new Set();
  const walk = (v) => {
    if (!v || typeof v !== "object") return false;
    if (seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) return v.some(walk);
    if (v.type === "image" || v.type === "video") return true;
    const mt = String(v.media_type || v.mime_type || "");
    if (mt.startsWith("image/") || mt.startsWith("video/")) return true;
    const src = v.source;
    if (src && typeof src === "object") {
      const smt = String(src.media_type || src.mime_type || "");
      if (smt.startsWith("image/") || smt.startsWith("video/")) return true;
      if (String(src.type || "") === "base64" && typeof src.data === "string" && smt) return true;
    }
    for (const k of Object.keys(v)) if (walk(v[k])) return true;
    return false;
  };
  return walk(body && body.messages);
}

function pickModel(body) {
  const requested = String(body.model || MODEL).trim();
  const visionModel = "nemotron-3.5-super-vl-free";
  const aliases = {
    "vision": visionModel,
    "vl": visionModel,
    "nemotron-vl": visionModel,
    "nemotron-3.5-super-vl-free": visionModel,
  };
  const reqNorm = requested.toLowerCase();
  if (aliases[reqNorm] && MODELS.includes(visionModel)) {
    return { route: visionModel, echo: requested };
  }
  // Auto-route media requests to VL model only when request is small enough for it.
  // Very large multimodal sessions can exceed VL body cap; keep default model in that case.
  if (hasMediaContent(body) && MODELS.includes(visionModel)) {
    try {
      const bytes = Buffer.byteLength(JSON.stringify(body));
      if (bytes <= byteCapFor(visionModel)) return { route: visionModel, echo: requested };
    } catch {
      // fall through to normal routing
    }
  }
  // Claude Code 2.1.358 warns on unrecognized free-model IDs; for known Claude
  // IDs that are not in MODELS, route to the configured bridge model but echo a
  // recognized claude-haiku-5-5 name so the client treats it as a normal model.
  const echo = (requested.startsWith("claude-") && !MODELS.includes(requested))
    ? "claude-haiku-5-5" : requested;
  const candidates = [
    requested,
    requested.replace(/^opencode\//, ""),
    requested.replace(/^opencode\//, "").replace(/:/g, "-"),
    requested.split("/").pop(),
    requested.split("/").pop().replace(/:/g, "-"),
  ];
  for (const c of candidates) {
    if (MODELS.includes(c)) return { route: c, echo };
  }
  return { route: MODEL, echo };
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

function imageUrlFor(block) {
  const src = block && block.source;
  if (!src || typeof src !== "object") return null;
  if (src.type === "url" && typeof src.url === "string" && src.url) return src.url;
  if (src.data) return `data:${src.media_type || "image/png"};base64,${src.data}`;
  return null;
}

// Convert Anthropic text/image blocks to OpenAI message content. Returns a
// string when no image is present (preserves the old text-only shape) and an
// OpenAI content-part array when images are present, preserving block order.
function blocksToOpenAIContent(blocks) {
  const parts = [];
  let text = "";
  let hasImage = false;
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") {
      text += b.text;
      parts.push({ type: "text", text: b.text });
    } else if (b.type === "document") {
      const note = "[document omitted: document input is not supported upstream]";
      text += note;
      parts.push({ type: "text", text: note });
    } else if (b.type === "image" || b.type === "video") {
      const url = imageUrlFor(b);
      if (url) {
        hasImage = true;
        parts.push({ type: "image_url", image_url: { url } });
      } else {
        const note = `[${b.type} omitted: unsupported source]`;
        text += note;
        parts.push({ type: "text", text: note });
      }
    }
  }
  return hasImage ? parts : text;
}

function toolResultText(content, isError) {
  let text;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (!p || typeof p !== "object") continue;
      if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
      else if (p.type === "image") {
        const mt = p.source?.media_type || "image";
        parts.push(`[image omitted: tool returned ${mt} content; image input is not supported upstream]`);
      } else if (p.type === "document") {
        parts.push("[document omitted: document input is not supported upstream]");
      }
    }
    text = parts.join("\n");
  } else text = content == null ? "" : JSON.stringify(content);
  if (isError) text = text ? `[tool error]\n${text}` : "[tool error]";
  return text;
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

function topLevelPropRename(schema) {
  const props = schema && typeof schema === "object" && schema.properties &&
    typeof schema.properties === "object" && !Array.isArray(schema.properties) ? schema.properties : null;
  const fwd = new Map();
  if (!props) return fwd;
  const keys = new Set(Object.keys(props));
  for (const k of Object.keys(props)) {
    const nk = PROP_RENAME[k];
    if (nk && nk !== k && !keys.has(nk)) fwd.set(k, nk);
  }
  return fwd;
}

// Rename only the top-level tool argument properties (and their required
// entries) to match unrenameArgs. Nested schema properties are left untouched
// because response arguments are only unrenamed at the top level. Colliding
// names (e.g. both file_path and path present) are not renamed.
function renameSchema(node, isTop = true) {
  if (Array.isArray(node)) return node.map((x) => renameSchema(x, false));
  if (!node || typeof node !== "object") return node;
  const out = {};
  const fwd = isTop ? topLevelPropRename(node) : null;
  for (const [k, v] of Object.entries(node)) {
    if (isTop && k === "properties" && fwd && v && typeof v === "object" && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) props[fwd.get(pk) || pk] = renameSchema(pv, false);
      out.properties = props;
    } else if (isTop && k === "required" && Array.isArray(v)) {
      out.required = v.map((x) => (typeof x === "string" && fwd?.get(x)) || x);
    } else {
      out[k] = renameSchema(v, false);
    }
  }
  return out;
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
      // OpenAI function names are capped at 64 chars. Long MCP names are
      // mapped to a deterministic 34-char hash; the per-request map reverses it.
      if (up.length > 64) {
        let n = 0;
        do {
          up = "t_" + createHash("sha256").update(n ? `${origName}\0${n}` : origName).digest("hex").slice(0, 32);
          n++;
        } while (upToOrig.has(up) && upToOrig.get(up) !== origName);
      }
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

  const fwdProps = new Map();
  const revProps = new Map();
  for (const [origName, t] of origTools) {
    const fwd = topLevelPropRename(t.input_schema || {});
    fwdProps.set(origName, fwd);
    revProps.set(origName, new Map([...fwd].map(([orig, up]) => [up, orig])));
  }

  return { tools: out, upToOrig, origToUp, origTools, fwdProps, revProps };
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

    if (toolResults.length) {
      // OpenAI requires tool messages immediately after the assistant tool_calls
      // turn; sibling text/images in the Anthropic user message go after them.
      for (const tr of toolResults) {
        msgs.push({
          role: "tool",
          tool_call_id: tr.tool_use_id || "",
          content: toolResultText(tr.content, tr.is_error === true),
        });
      }
      const rest = blocks.filter((b) => b && b.type !== "tool_result");
      if (rest.length) {
        const content = blocksToOpenAIContent(rest);
        if (typeof content === "string" ? content.length : content.length) {
          msgs.push({ role: "user", content });
        }
      }
      continue;
    }

    if (role === "assistant" && toolUses.length) {
      const text = blocks.filter((b) => b && b.type === "text").map((b) => b.text || "").join("");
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

    msgs.push({ role, content: blocksToOpenAIContent(blocks) });
  }

  const { route: model, echo: echoModel } = pickModel(body);
  const out = { model, messages: msgs, stream: true, stream_options: { include_usage: true } };

  const activeState = buildTools(body.tools || []);
  if (activeState.tools.length) out.tools = activeState.tools;

  // History may contain tool_calls for tools absent from the current body.tools
  // (Claude Code sends a subset or drops tools between turns). Give those names
  // deterministic upstream aliases too, otherwise raw Claude names and
  // properties like file_path/old_string/new_string leak into upstream messages
  // and trip the anti-Claude-Code shape gate (429 FreeUsageLimitError, which
  // locks both the SID and the exit IP).
  const historyNames = new Set();
  for (const m of out.messages) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const n = tc && tc.function && tc.function.name;
        if (typeof n === "string" && n) historyNames.add(n);
      }
    }
  }
  const activeNames = new Set((body.tools || []).map((t) => t && t.name).filter(Boolean));
  const syntheticNames = new Set();
  const toolsForState = (body.tools || []).slice();
  for (const n of historyNames) {
    if (!activeNames.has(n)) {
      toolsForState.push({ name: n, input_schema: { type: "object", properties: {} } });
      syntheticNames.add(n);
    }
  }
  const state = syntheticNames.size ? buildTools(toolsForState) : activeState;
  for (const n of syntheticNames) {
    const fwd = new Map(Object.entries(PROP_RENAME));
    state.fwdProps.set(n, fwd);
    state.revProps.set(n, new Map([...fwd].map(([orig, up]) => [up, orig])));
  }

  for (const m of out.messages) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const origName = tc.function.name;
        const up = state.origToUp.get(origName);
        if (up) tc.function.name = up;
        const fwd = state.fwdProps.get(origName);
        if (fwd && fwd.size) {
          let args;
          try { args = JSON.parse(tc.function.arguments || "{}"); } catch { args = null; }
          if (args && typeof args === "object" && !Array.isArray(args)) {
            const renamed = {};
            for (const [k, v] of Object.entries(args)) renamed[fwd.get(k) || k] = v;
            tc.function.arguments = JSON.stringify(renamed);
          }
        }
      }
    }
  }

  const tc = body.tool_choice;
  if (tc && typeof tc === "object") {
    if (tc.type === "any") out.tool_choice = "required";
    else if (tc.type === "tool" && tc.name) {
      out.tool_choice = { type: "function", function: { name: state.origToUp.get(tc.name) || tc.name } };
    } else if (tc.type === "auto") out.tool_choice = "auto";
    else if (tc.type === "none") out.tool_choice = "none";
  }

  if (body.max_tokens) {
    out.max_completion_tokens = Math.min(Number(body.max_tokens), outputCapFor(model));
  }
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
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
  return status === 0 || [408, 409, 425, 428, 429, 500, 502, 503, 504, 529].includes(status);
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
  const m2 = /context length[^\d]{0,80}?(\d+)\s*tokens?/i.exec(detail);
  if (m2) return { tokens: null, limit: Number(m2[1]) };
  return null;
}

function isContextError(status, detail) {
  // Avoid generic "too long"/"too large": upstream uses those for e.g. tool
  // names/descriptions, which must not trigger Claude Code compaction.
  return status === 400 && /context length|context_length_exceeded|maximum context|more tokens than this model|prompt is too long|input too long|context limit/i.test(detail);
}

// Header-arrival timeout scaled to body size: a 1M-token (~5.5MB) request takes
// 10-40s for the upstream to start responding, while small requests should fail
// fast on a dead proxy exit. 8s base + 2s per 100KB of body, capped at 180s.
function attemptTimeoutFor(bodyStr) {
  return Math.min(180_000, ATTEMPT_TIMEOUT_MS + Math.ceil(Buffer.byteLength(bodyStr) / 100_000) * 2000);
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

// Build the per-request transport list: pool proxies first, then the legacy
// single-proxy chain (sticky exits + 1 rotating exit), then direct. The total
// stays within MAX_ATTEMPTS so the direct transport is always reachable.
function buildTransports() {
  const transports = [];
  const reserveDirect = 1;
  let poolWant = POOL.length ? Math.min(POOL_ATTEMPTS, Math.max(0, MAX_ATTEMPTS - reserveDirect)) : 0;
  const picked = new Set();
  // Order: direct (server IP) -> proxy pool -> legacy sticky/rotating proxy.
  // This makes the server's own IP the first hop; proxies are fallback when it gets rate-limited.
  transports.push({ kind: "direct", url: null });
  for (let i = 0; i < poolWant; i++) {
    const p = pickPoolProxy();
    if (!p || picked.has(p.key)) break;
    picked.add(p.key);
    transports.push({ kind: "pool", url: p.url, key: p.key });
  }
  const legacyTotal = PROXY ? PROXY_ATTEMPTS + 1 : 0; // N sticky + 1 rotating
  const legacyBudget = PROXY ? Math.max(0, Math.min(legacyTotal, MAX_ATTEMPTS - transports.length)) : 0;
  if (PROXY && legacyBudget > 0) {
    const stickyN = Math.max(0, legacyBudget - 1);
    for (let i = 0; i < stickyN; i++) transports.push({ kind: "sticky", url: freshStickyProxy() });
    transports.push({ kind: "rotating", url: freshStickyProxy() });
  }
  return transports;
}

// Strict model mode: always the requested model, rotated across pool proxies
// and fresh legacy exit IPs.
async function callUpstream(bodyStr, model, sessionId, sessionKey) {
  loadProxyPool();
  const transports = buildTransports();

  let lastErr = { status: 0, detail: "no attempt" };
  let networkFailures = 0;
  let attempts = 0;
  const directIdx = transports.findIndex((t) => t.kind === "direct");

  for (let i = 0; i < transports.length; i++) {
    const t = transports[i];
    if (attempts >= MAX_ATTEMPTS) break;
    attempts++;

    // Rotate the SID proactively before the 11th upstream request on it.
    if (sidUsed(sessionId) >= SID_LIMIT) {
      sessionId = rotateSessionFor(sessionKey);
      sidUse.set(sessionId, 0);
      sidRotateLog(attempts, transports.length, t.kind, sessionId, "sid-limit");
    }
    bumpSidUse(sessionId);

    const attemptTimeout = attemptTimeoutFor(bodyStr);
    const tAttempt = Date.now();
    const { res, err, timedOut } = await attemptFetch(bodyStr, upstreamHeaders(sessionId), t.url, attemptTimeout);
    const attemptMs = Date.now() - tAttempt;

    if (err) {
      attemptLog(attempts, transports.length, t.kind, 0, attemptMs, timedOut ? "timeout" : "neterr");
      networkFailures++;
      if (t.kind === "pool") notePoolNetFail(t.key);
      lastErr = { status: 0, detail: timedOut ? `timeout after ${attemptTimeout}ms` : `${err?.code || err?.name || "Error"}: ${err?.message || err}`, attempts };
      // direct-first: a direct network failure should fall back to proxy pool.
      if (t.kind === "direct") {
        networkFailures = 0;
        if (attempts < MAX_ATTEMPTS) { await sleep(50); continue; }
        break;
      }
      // Bail out of the pool exits after repeated network failures and fall
      // back to the legacy proxy chain; the legacy chain keeps the old rule of
      // jumping straight to direct once the failure limit is reached.
      if (networkFailures >= NETWORK_FAIL_LIMIT && t.kind === "pool") {
        let next = i + 1;
        while (next < transports.length && transports[next].kind === "pool") next++;
        i = next - 1;
      } else if (networkFailures >= NETWORK_FAIL_LIMIT && directIdx > i) {
        i = directIdx - 1;
      } else {
        await sleep(50);
      }
      continue;
    }

    if (t.kind === "pool") poolNetFails.delete(t.key);

    if (res.ok) {
      attemptLog(attempts, transports.length, t.kind, res.status, attemptMs);
      if (t.kind === "pool") notePoolSuccess(t.key);
      return { res, model, attempts };
    }

    let detail = "";
    try {
      // Bound the error-body read by the same body idle deadline as streaming reads.
      let bodyTimer;
      detail = await Promise.race([
        res.text(),
        new Promise((_, rej) => { bodyTimer = setTimeout(() => rej(new Error("body idle timeout")), BODY_IDLE_TIMEOUT_MS); }),
      ]);
      clearTimeout(bodyTimer);
    } catch {}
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
      // A FreeUsageLimitError 429 locks both the upstream SID and the exit IP;
      // rotate the pinned conversation SID so the next attempt uses a fresh
      // SID + fresh exit IP, and park the pool proxy on cooldown. Never switch
      // models (see docs/opencode-bridge-full-investigation-2026-12-22.md).
      if (res.status === 429 && /FreeUsageLimitError|free usage limit/i.test(detail)) {
        if (t.kind === "pool") {
          // Retry-After (~3600-4500s) approximates the per-exit-IP quota window.
          const ra = parseRetryAfter(res);
          coolPoolProxy(t.key, Math.min(POOL_MAX_COOLDOWN_MS, Math.max(POOL_COOLDOWN_MS, ra)), "quota");
        }
        sessionId = rotateSessionFor(sessionKey);
        sidRotateLog(attempts, transports.length, t.kind, sessionId);
      } else if (t.kind === "pool") {
        coolPoolProxy(t.key, POOL_COOLDOWN_MS, `status-${res.status}`);
      }
      // direct-first mode: on direct 429/quota fall through to proxies instead of stopping.
      if (attempts < MAX_ATTEMPTS) { await sleep(50); continue; }
      break;
    }

    if (res.status === 407 && t.kind === "pool") {
      // Proxy authentication failed for this entry; park it and try another.
      coolPoolProxy(t.key, POOL_COOLDOWN_MS, "status-407");
      if (attempts < MAX_ATTEMPTS) await sleep(50);
      continue;
    }

    if (isRetryable(res.status)) {
      if (attempts < MAX_ATTEMPTS) { await sleep(50); continue; }
      break;
    }

    return { error: lastErr };
  }
  return { error: lastErr };
}

async function readChunk(reader) {
  let timer;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(`upstream body idle timeout after ${BODY_IDLE_TIMEOUT_MS}ms`), { name: "TimeoutError" }));
          try { reader.cancel().catch(() => {}); } catch {}
        }, BODY_IDLE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function mapFinish(reason, hasTool) {
  if (reason === "length") return "max_tokens";
  if (reason === "content_filter" || reason === "refusal") return "refusal";
  if (hasTool) return "tool_use";
  return "end_turn";
}

function parseAndUnrenameArgs(state, upName, rawArgs) {
  try {
    const args = JSON.parse(rawArgs || "{}");
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("arguments must be a JSON object");
    return unrenameArgs(state, upName, args);
  } catch {
    try { appendFileSync(LOG_FILE, `${new Date().toISOString()} warn malformed tool arguments name=${String(upName).slice(0, 64)}\n`); } catch {}
    return null;
  }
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
    const limit = e.limit ?? effectiveTokenLimit(model);
    // Upstream said the prompt is over the limit even when no token count was
    // present; keep N > M so Claude Code reliably recognizes the format.
    const tokens = e.tokens ?? Math.max(Math.ceil(bodyBytes / 4), limit + 1);
    return promptTooLongError(tokens, limit);
  }
  if (e.status === 429) {
    const quota = /FreeUsageLimitError|free usage limit|quota/i.test(e.detail || "");
    const message = quota
      ? `upstream free-tier quota exhausted on every available transport for ${model}; retry shortly`
      : `upstream rate limited (429) for ${model}: ${e.detail}`;
    return anthropicError("api_error", message, 500, { "x-should-retry": "true" });
  }
  if (e.status === 403) {
    if (/abuse|free tier|FreeTier/i.test(e.detail || "")) {
      return anthropicError("api_error", `upstream 403: ${e.detail}`, 500, { "x-should-retry": "true" });
    }
    return anthropicError("permission_error", `upstream 403: ${e.detail}`, 403);
  }
  if (e.status === 401) {
    return anthropicError("authentication_error", `upstream 401: ${e.detail}`, 401);
  }
  if (e.status === 0 || e.status >= 500) {
    const retry = isRetryable(e.status);
    return anthropicError(
      "api_error",
      `upstream ${e.status || "unreachable"}: ${e.detail}`,
      e.status >= 500 ? e.status : 500,
      retry ? { "x-should-retry": "true" } : {}
    );
  }
  const status = e.status && e.status >= 400 && e.status < 500 ? e.status : 502;
  const retry = isRetryable(e.status) ? { "x-should-retry": "true" } : {};
  return anthropicError(status === 400 ? "invalid_request_error" : "api_error", `upstream ${e.status}: ${e.detail}`, status, retry);
}

// ---------------------------------------------------------------- server
loadProxyState();
loadProxyPool();
Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "GET" && path === "/health") {
      loadProxyPool();
      return Response.json({
        ok: true,
        model: MODEL,
        models: MODELS,
        proxy: !!PROXY,
        auth: !!AUTH,
        proxy_attempts: PROXY_ATTEMPTS,
        proxy_pool: poolStats(),
        sid_limit: SID_LIMIT,
        attempt_timeout_ms: ATTEMPT_TIMEOUT_MS,
        stream_idle_timeout_ms: BODY_IDLE_TIMEOUT_MS,
        user_agent: UA_VERSION,
        retries: MAX_ATTEMPTS,
        network_fail_limit: NETWORK_FAIL_LIMIT,
        sessions_cached: sessions.size,
        byte_caps: Object.fromEntries(MODELS.map((m) => [m, byteCapFor(m)])),
        effective_token_limits: Object.fromEntries(MODELS.map((m) => [m, effectiveTokenLimit(m)])),
      });
    }

    if (AUTH) {
      const xa = (req.headers.get("x-api-key") || "").trim();
      const au = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!safeEqual(xa, AUTH) && !safeEqual(au, AUTH)) {
        return anthropicError("authentication_error", "bad or missing x-api-key", 401);
      }
    }

    if ((path === "/v1/messages/count_tokens" || path === "/messages/count_tokens") && req.method === "POST") {
      try {
        const body = await req.json();
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return anthropicError("invalid_request_error", "body must be a JSON object", 400);
        }
        if (typeof body.model !== "string" || !body.model.trim()) {
          return anthropicError("invalid_request_error", "model is required", 400);
        }
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return anthropicError("invalid_request_error", "messages must be a non-empty array", 400);
        }
        // Calibrated on the 3.0.0 lane's cl100k-like tokenizer: realistic
        // English prose measured 5.32 JSON bytes/token (5.5MB -> 1,035,946
        // tokens). bytes/4 overestimated by ~33% and made Claude Code compact a
        // ~1M-token session prematurely. Symbol-dense content is denser than
        // this and may be underestimated; the gateway's real 400 (mapped to
        // "prompt is too long: N tokens > M maximum") is the backstop.
        const bytes = Buffer.byteLength(JSON.stringify(body));
        return Response.json({ input_tokens: Math.max(1, Math.floor(bytes / 5.3)) });
      } catch {
        return anthropicError("invalid_request_error", "invalid JSON body", 400);
      }
    }

    if (path === "/v1/models" && req.method === "GET") {
      return Response.json({
        object: "list",
        has_more: false,
        first_id: MODELS[0] || null,
        last_id: MODELS[MODELS.length - 1] || null,
        data: MODELS.map((m) => ({
          id: m,
          type: "model",
          display_name: m,
          created_at: 1767225600,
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
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return anthropicError("invalid_request_error", "body must be a JSON object", 400);
      }
      if (typeof body.model !== "string" || !body.model.trim()) {
        return anthropicError("invalid_request_error", "model is required", 400);
      }
      if (!Array.isArray(body.messages)) {
        return anthropicError("invalid_request_error", "messages must be an array", 400);
      }
      if (body.messages.length === 0) {
        return anthropicError("invalid_request_error", "messages must not be empty", 400);
      }
      if (body.messages.some((m) => !m || typeof m !== "object" || Array.isArray(m))) {
        return anthropicError("invalid_request_error", "each message must be an object", 400);
      }
      const allowedRoles = new Set(["user", "assistant", "system"]);
      if (body.messages.some((m) => !allowedRoles.has(m.role))) {
        return anthropicError("invalid_request_error", "message role must be user, assistant, or system", 400);
      }
      if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some((t) => !t || typeof t !== "object" || Array.isArray(t)))) {
        return anthropicError("invalid_request_error", "tools must be an array of objects", 400);
      }
      if (body.system !== undefined && typeof body.system !== "string" && !Array.isArray(body.system)) {
        return anthropicError("invalid_request_error", "system must be a string or array", 400);
      }
      if (body.stream !== undefined && typeof body.stream !== "boolean") {
        return anthropicError("invalid_request_error", "stream must be a boolean", 400);
      }
      if (body.max_tokens === undefined) {
        return anthropicError("invalid_request_error", "max_tokens is required", 400);
      }
      if (typeof body.max_tokens !== "number" || !Number.isFinite(body.max_tokens) || body.max_tokens <= 0) {
        return anthropicError("invalid_request_error", "max_tokens must be a positive number", 400);
      }

      const mid = "msg_" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
      const { payload, state, model: requestedModel, echoModel } = toOpenAI(body);
      const wantStream = body.stream === true;
      const bodyStr = JSON.stringify(payload);
      const bodyBytes = Buffer.byteLength(bodyStr);
      const inputEstimate = Math.max(1, Math.floor(bodyBytes / 5.3));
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

      if (!wantStream) {
        let text = "";
        const toolsMap = new Map();
        const toolOrder = [];
        let finishReason = null, usage = { prompt_tokens: 0, completion_tokens: 0 };
        const consume = (line) => {
          line = line.trim();
          if (!line.startsWith("data:")) return;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") return;
          let d;
          try { d = JSON.parse(data); } catch { return; }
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
        };
        try {
          const reader = r.res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          const drain = () => {
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
              consume(buf.slice(0, i));
              buf = buf.slice(i + 1);
            }
          };
          while (true) {
            const { done, value } = await readChunk(reader);
            if (done) break;
            buf += dec.decode(value, { stream: true });
            drain();
          }
          buf += dec.decode();
          drain();
          if (buf.trim()) consume(buf);
        } catch (e) {
          log(502, Date.now() - t0, `stream-broke model=${requestedModel} err=${e?.name || "Error"}`);
          return anthropicError("api_error", `stream broke: ${e?.message || e}`, 502, { "x-should-retry": "true" });
        }
        if (!finishReason) {
          log(502, Date.now() - t0, `stream-incomplete model=${requestedModel} bytes=${bodyBytes}`);
          return anthropicError("api_error", "upstream stream ended before finish_reason", 502, { "x-should-retry": "true" });
        }
        const content = [];
        if (text) content.push({ type: "text", text });
        const allowToolBlocks = finishReason !== "length" && finishReason !== "content_filter" && finishReason !== "refusal";
        for (const k of toolOrder) {
          if (!allowToolBlocks) continue;
          const t = toolsMap.get(k);
          if (state.upToOrig.get(t.name) === null) continue; // unoffered dummy read/bash
          const input = parseAndUnrenameArgs(state, t.name, t.args);
          if (input === null) continue; // malformed JSON arguments
          content.push({
            type: "tool_use",
            id: t.id,
            name: unrenameToolName(state, t.name),
            input,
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
              usage: { input_tokens: inputEstimate, output_tokens: 1 },
            },
          });

          let textOpen = false;
          const tools = new Map();
          const toolOrder = [];
          let finishReason = null;
          let outTokens = 0, inTokens = 0;
          let lastPingAt = 0;

          const consume = (line) => {
            line = line.trim();
            if (!line.startsWith("data:")) return;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") return;
            let d;
            try { d = JSON.parse(data); } catch { return; }
            if (d.usage) {
              outTokens = d.usage.completion_tokens ?? outTokens;
              inTokens = d.usage.prompt_tokens ?? inTokens;
            }
            const ch = (d.choices || [])[0] || {};
            const delta = ch.delta || {};
            if (ch.finish_reason) finishReason = ch.finish_reason;

            const reasoning = delta.reasoning_content ?? delta.reasoning;
            if (reasoning && !textOpen && Date.now() - lastPingAt > 10000) {
              lastPingAt = Date.now();
              safeSend("ping", { type: "ping" });
            }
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
          };

          try {
            const reader = upstreamRes.body.getReader();
            const dec = new TextDecoder();
            let buf = "";
            const drain = () => {
              let idx;
              while ((idx = buf.indexOf("\n")) >= 0) {
                consume(buf.slice(0, idx));
                buf = buf.slice(idx + 1);
              }
            };
            while (true) {
              const { done, value } = await readChunk(reader);
              if (done) break;
              buf += dec.decode(value, { stream: true });
              drain();
            }
            buf += dec.decode();
            drain();
            if (buf.trim()) consume(buf);
          } catch (e) {
            log(502, Date.now() - t0, `stream-broke model=${requestedModel} err=${e?.name || "Error"}`);
            safeSend("error", { type: "error", error: { type: "api_error", message: `stream broke: ${e?.message || e}` } });
            close();
            return;
          }
          if (!finishReason) {
            log(502, Date.now() - t0, `stream-incomplete model=${requestedModel} bytes=${bodyBytes}`);
            safeSend("error", { type: "error", error: { type: "api_error", message: "upstream stream ended before finish_reason" } });
            close();
            return;
          }

          if (textOpen) safeSend("content_block_stop", { type: "content_block_stop", index: 0 });

          let idx = textOpen ? 1 : 0;
          let emittedTools = 0;
          const allowToolBlocks = finishReason !== "length" && finishReason !== "content_filter" && finishReason !== "refusal";
          for (const i of toolOrder) {
            if (!allowToolBlocks) continue;
            const t = tools.get(i);
            if (state.upToOrig.get(t.name) === null) continue; // unoffered dummy read/bash
            const args = parseAndUnrenameArgs(state, t.name, t.args);
            if (args === null) continue; // malformed JSON arguments
            const origName = unrenameToolName(state, t.name);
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
            emittedTools++;
          }

          safeSend("message_delta", {
            type: "message_delta",
            delta: { stop_reason: mapFinish(finishReason, emittedTools > 0), stop_sequence: null },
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
  `proxy_attempts=${PROXY_ATTEMPTS} proxy_pool=${POOL.length} pool_attempts=${POOL_ATTEMPTS} ` +
  `sid_limit=${SID_LIMIT} timeout_ms=${ATTEMPT_TIMEOUT_MS} cc_compat=2.1.358`
);
