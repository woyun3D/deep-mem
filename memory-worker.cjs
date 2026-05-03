"use strict";

// ─── deep-mem: Auto-memory worker for Claude Code + DeepSeek ──────────
// Zero external dependencies. Node 22+ built-in sqlite + fetch.
//
// Usage:
//   node memory-worker.cjs             Start daemon (HTTP + AI processor)
//   node memory-worker.cjs --ingest    Hook mode: read stdin, POST to daemon

const { DatabaseSync } = require("node:sqlite");
const http = require("node:http");
const { join } = require("node:path");
const { homedir } = require("node:os");
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");

// ─── Config ──────────────────────────────────────────────────────────

const DATA_DIR = join(homedir(), ".deep-mem");
const CONFIG_PATH = join(DATA_DIR, "config.json");
const DB_PATH = join(DATA_DIR, "db.sqlite");
const PID_FILE = join(DATA_DIR, "worker.pid");
const LOG_FILE = join(DATA_DIR, "worker.log");

// Load config.json (env vars take priority)
let fileConfig = {};
try { fileConfig = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")); } catch {}

const PORT = parseInt(process.env.DEEP_MEM_PORT || fileConfig.port || "37779");
const API_KEY = process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || fileConfig.apiKey || "";
const API_BASE = (process.env.ANTHROPIC_BASE_URL || fileConfig.baseUrl || "https://api.deepseek.com/anthropic").replace(/\/$/, "");
const API_MODEL = process.env.ANTHROPIC_MODEL || fileConfig.model || "deepseek-v4-pro";
const MAX_BATCH = 3;

// ─── Logging ─────────────────────────────────────────────────────────

function log(msg) {
  const ts = new Date().toISOString();
  const line = `[${ts}] ${msg}`;
  console.error(line);
  try { writeFileSync(LOG_FILE, line + "\n", { flag: "a" }); } catch {}
}

// ─── Database ────────────────────────────────────────────────────────

let db;
function initDB() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    title TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    summary TEXT,
    processed INTEGER DEFAULT 0
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT REFERENCES sessions(id),
    project TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    tool_summary TEXT,
    user_intent TEXT,
    key_learnings TEXT,
    importance INTEGER DEFAULT 0,
    raw_input TEXT,
    raw_output TEXT,
    created_at INTEGER NOT NULL,
    processed INTEGER DEFAULT 0
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_obs_session ON observations(session_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_obs_created ON observations(created_at DESC)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_obs_importance ON observations(importance DESC)`);
}

// ─── DeepSeek API ────────────────────────────────────────────────────

async function callDeepSeek(systemPrompt, userMessage) {
  const url = `${API_BASE}/v1/messages`;
  const body = JSON.stringify({
    model: API_MODEL,
    max_tokens: 800,
    temperature: 0.3,
    system: systemPrompt,
    messages: [{ role: "user", content: userMessage }],
  });

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body,
  });

  if (!resp.ok) {
    const err = await resp.text().catch(() => resp.statusText);
    throw new Error(`API ${resp.status}: ${err.slice(0, 300)}`);
  }

  const json = await resp.json();
  // DeepSeek may return thinking + text blocks; find the text one
  const contents = json?.content || [];
  const textBlock = contents.find(c => c.type === "text");
  const text = textBlock?.text || "";
  return text;
}

function extractJSON(text) {
  // Try to find JSON block in response
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

// ─── Observation analysis prompt ─────────────────────────────────────

const OBS_SYSTEM = `你是一个编程助手记忆系统。分析用户的工具调用，判断是否值得长期记忆。

返回纯 JSON（不要 Markdown 代码块）：
{
  "shouldRemember": true或false,
  "toolSummary": "一句话概括这次工具调用做了什么（中文，不超过30字）",
  "userIntent": "推测用户想达到什么目的（中文，不超过50字）",
  "keyLearnings": "值得记住的信息，如配置、决策、约定、踩坑等。如果没有关键信息则为空字符串",
  "importance": 0到2的整数
}

重要性判断：
0 - 不需要记忆（读文件、查看状态、临时调试命令）
1 - 值得注意（小改动、常规操作）
2 - 很重要（配置变更、重要决策、关键修复、新的约定）

注意：
- 只记录对未来会话有帮助的信息
- 不要记录临时的、一次性的操作
- 中文输出`;

// ─── Session summary prompt ──────────────────────────────────────────

const SUMMARY_SYSTEM = `你是一个编程助手记忆系统。根据会话中所有的工具调用记录，生成会话总结。

返回纯 JSON（不要 Markdown 代码块）：
{
  "title": "会话标题（中文，不超过20字）",
  "summary": "会话总结：完成了什么、做了什么重要决策、学到了什么（中文，不超过200字）"
}`;

// ─── AI Processing ───────────────────────────────────────────────────

let processing = false;

async function processObservations() {
  if (processing) return;
  processing = true;

  try {
    const pending = db.prepare(
      "SELECT id, session_id, project, tool_name, raw_input, raw_output FROM observations WHERE processed = 0 ORDER BY id ASC LIMIT ?"
    ).all(MAX_BATCH);

    for (const obs of pending) {
      try {
        const rawIn = JSON.parse(obs.raw_input || "{}");
        const rawOut = obs.raw_output ? obs.raw_output.slice(0, 500) : "";

        const userMsg = `工具: ${obs.tool_name}
输入: ${JSON.stringify(rawIn, null, 2).slice(0, 1000)}
输出: ${rawOut.slice(0, 500)}`;

        const aiText = await callDeepSeek(OBS_SYSTEM, userMsg);
        const result = extractJSON(aiText);

        if (result) {
          db.prepare(`UPDATE observations SET
            tool_summary = ?, user_intent = ?, key_learnings = ?,
            importance = ?, processed = 1
            WHERE id = ?`).run(
            result.toolSummary || "",
            result.userIntent || "",
            result.keyLearnings || "",
            result.shouldRemember === false ? 0 : (result.importance ?? 0),
            obs.id
          );

          // Delete trivial (importance 0 + shouldRemember false)
          if (result.shouldRemember === false || result.importance === 0) {
            db.prepare("DELETE FROM observations WHERE id = ?").run(obs.id);
          }

          log(`AI: ${obs.tool_name} → importance=${result.importance} "${result.toolSummary}"`);
        } else {
          // Couldn't parse, mark as processed with low importance
          db.prepare("UPDATE observations SET processed = 1, importance = 0 WHERE id = ?").run(obs.id);
          db.prepare("DELETE FROM observations WHERE id = ? AND importance = 0").run(obs.id);
          log(`AI: ${obs.tool_name} → unparseable, skipped`);
        }

        // Rate limiting between API calls
        await new Promise(r => setTimeout(r, 500));
      } catch (err) {
        log(`AI error for obs #${obs.id}: ${err.message}`);
        db.prepare("UPDATE observations SET processed = 1, importance = 0 WHERE id = ?").run(obs.id);
        db.prepare("DELETE FROM observations WHERE id = ? AND importance = 0").run(obs.id);
      }
    }
  } finally {
    processing = false;
  }
}

async function processSessionSummary(sessionId) {
  try {
    const obs = db.prepare(
      "SELECT tool_name, tool_summary, user_intent, key_learnings FROM observations WHERE session_id = ? AND processed = 1 ORDER BY id ASC LIMIT 50"
    ).all(sessionId);

    if (obs.length === 0) return;

    const userMsg = obs.map(o =>
      `- [${o.tool_name}] ${o.tool_summary || ""} | 目的: ${o.user_intent || ""} | 关键: ${o.key_learnings || ""}`
    ).join("\n");

    const aiText = await callDeepSeek(SUMMARY_SYSTEM, userMsg);
    const result = extractJSON(aiText);

    if (result) {
      db.prepare("UPDATE sessions SET title = ?, summary = ?, processed = 1, ended_at = ? WHERE id = ?").run(
        result.title || "",
        result.summary || "",
        Math.floor(Date.now() / 1000),
        sessionId
      );
      log(`Summary: session ${sessionId.slice(0, 8)} → "${result.title}"`);
    }
  } catch (err) {
    log(`Summary error: ${err.message}`);
  }
}

// ─── Processing loop ─────────────────────────────────────────────────

let pollTimer = null;
function startProcessor() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      const pending = db.prepare("SELECT COUNT(*) as c FROM observations WHERE processed = 0").get();
      if (pending.c > 0) await processObservations();
      const unsummarized = db.prepare(
        "SELECT id FROM sessions WHERE processed = 0 AND summary IS NULL LIMIT 1"
      ).get();
      if (unsummarized) await processSessionSummary(unsummarized.id);
    } catch (err) {
      log(`Processor error: ${err.message}`);
    }
  }, 3000);
}

// ─── HTTP Server ─────────────────────────────────────────────────────

const VIEWER_HTML = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>deep-mem viewer</title>
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Segoe UI', system-ui, sans-serif; background: #0d1117; color: #c9d1d9; padding: 24px; max-width: 900px; margin: 0 auto; }
h1 { font-size: 20px; margin-bottom: 20px; color: #58a6ff; }
.stats { display: flex; gap: 16px; margin-bottom: 24px; }
.stat { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 12px 16px; flex: 1; }
.stat .num { font-size: 28px; font-weight: 700; color: #58a6ff; }
.stat .label { font-size: 12px; color: #8b949e; margin-top: 4px; }
.card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 16px; margin-bottom: 12px; }
.card .tool { display: inline-block; background: rgba(88,166,255,0.15); color: #58a6ff; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; margin-bottom: 8px; }
.card .importance { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 12px; margin-left: 8px; }
.card .imp-2 { background: rgba(248,81,73,0.15); color: #f85149; }
.card .imp-1 { background: rgba(210,153,34,0.15); color: #d29922; }
.card .summary { font-size: 15px; margin-bottom: 6px; color: #e6edf3; }
.card .intent { font-size: 13px; color: #8b949e; margin-bottom: 4px; }
.card .learnings { font-size: 13px; color: #7ee787; background: rgba(126,231,135,0.08); padding: 8px 10px; border-radius: 4px; margin-top: 8px; }
.card .meta { font-size: 11px; color: #484f58; margin-top: 8px; }
.session-card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
.session-card h3 { color: #e6edf3; font-size: 16px; margin-bottom: 4px; }
.session-card .summary-text { color: #8b949e; font-size: 13px; margin-bottom: 12px; }
.session-card .time { font-size: 11px; color: #484f58; }
.empty { text-align: center; color: #484f58; padding: 60px 20px; font-size: 14px; }
.tabs { display: flex; gap: 8px; margin-bottom: 20px; }
.tab { padding: 6px 16px; border-radius: 6px; cursor: pointer; font-size: 14px; background: #161b22; border: 1px solid #30363d; color: #8b949e; }
.tab.active { background: #1f6feb; border-color: #1f6feb; color: #fff; }
.refresh { font-size: 12px; color: #8b949e; cursor: pointer; float: right; margin-top: 8px; }
.refresh:hover { color: #58a6ff; }
</style>
</head>
<body>
<h1>deep-mem</h1>
<div class="stats" id="stats"></div>
<div class="tabs">
  <div class="tab active" onclick="switchTab('obs')">观察记录</div>
  <div class="tab" onclick="switchTab('sessions')">会话总结</div>
</div>
<div id="content"></div>
<script>
let tab = 'obs';
async function load() {
  const stats = await fetch('/api/stats').then(r => r.json());
  document.getElementById('stats').innerHTML =
    '<div class="stat"><div class="num">' + stats.observations + '</div><div class="label">观察记录</div></div>' +
    '<div class="stat"><div class="num">' + stats.sessions + '</div><div class="label">会话</div></div>' +
    '<div class="stat"><div class="num">' + (stats.important || 0) + '</div><div class="label">重要记录</div></div>';

  if (tab === 'obs') {
    const data = await fetch('/api/observations?limit=100').then(r => r.json());
    const el = document.getElementById('content');
    if (!data.length) { el.innerHTML = '<div class="empty">暂无记录。使用工具后 AI 会自动分析并记录。</div>'; return; }
    el.innerHTML = data.map(o =>
      '<div class="card">' +
        '<span class="tool">' + esc(o.tool_name) + '</span>' +
        (o.importance > 0 ? '<span class="importance imp-' + o.importance + '">' + ['','值得注意','重要'][o.importance] + '</span>' : '') +
        (o.tool_summary ? '<div class="summary">' + esc(o.tool_summary) + '</div>' : '') +
        (o.user_intent ? '<div class="intent">意图: ' + esc(o.user_intent) + '</div>' : '') +
        (o.key_learnings ? '<div class="learnings">' + esc(o.key_learnings) + '</div>' : '') +
        '<div class="meta">' + timeAgo(o.created_at) + '</div>' +
      '</div>'
    ).join('');
  } else {
    const data = await fetch('/api/sessions?limit=50').then(r => r.json());
    const el = document.getElementById('content');
    if (!data.length) { el.innerHTML = '<div class="empty">暂无会话总结。</div>'; return; }
    el.innerHTML = data.map(s =>
      '<div class="session-card">' +
        '<h3>' + (esc(s.title) || '未命名会话') + '</h3>' +
        '<div class="time">' + new Date(s.started_at * 1000).toLocaleString('zh') + '</div>' +
        (s.summary ? '<div class="summary-text">' + esc(s.summary) + '</div>' : '<div class="summary-text" style="color:#484f58">等待 AI 总结...</div>') +
      '</div>'
    ).join('');
  }
}
function switchTab(t) { tab = t; document.querySelectorAll('.tab').forEach((e,i) => e.classList.toggle('active', i === (t==='obs'?0:1))); load(); }
function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function timeAgo(ts) { const s = Math.floor(Date.now()/1000) - ts; if (s < 60) return '刚刚'; if (s < 3600) return Math.floor(s/60) + ' 分钟前'; if (s < 86400) return Math.floor(s/3600) + ' 小时前'; return Math.floor(s/86400) + ' 天前'; }
load();
setInterval(load, 10000);
</script>
</body>
</html>`;

function apiResponse(res, data, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
}

function parseCWD(rawCWD) {
  // --cwd is provided by the hook for project detection
  if (rawCWD) {
    const parts = rawCWD.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || "unknown";
  }
  return "unknown";
}

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");

    // CORS
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST", "Access-Control-Allow-Headers": "Content-Type" });
      return res.end();
    }

    try {
      // GET / - viewer page
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(VIEWER_HTML);
      }

      // GET /api/stats
      if (req.method === "GET" && url.pathname === "/api/stats") {
        const obsCount = db.prepare("SELECT COUNT(*) as c FROM observations").get().c;
        const sessCount = db.prepare("SELECT COUNT(*) as c FROM sessions").get().c;
        const impCount = db.prepare("SELECT COUNT(*) as c FROM observations WHERE importance >= 2").get().c;
        return apiResponse(res, { observations: obsCount, sessions: sessCount, important: impCount });
      }

      // GET /api/observations
      if (req.method === "GET" && url.pathname === "/api/observations") {
        const limit = parseInt(url.searchParams.get("limit") || "50");
        const rows = db.prepare(
          "SELECT id, session_id, project, tool_name, tool_summary, user_intent, key_learnings, importance, created_at FROM observations WHERE importance > 0 ORDER BY created_at DESC LIMIT ?"
        ).all(limit);
        return apiResponse(res, rows);
      }

      // GET /api/sessions
      if (req.method === "GET" && url.pathname === "/api/sessions") {
        const limit = parseInt(url.searchParams.get("limit") || "50");
        const rows = db.prepare(
          "SELECT id, project, title, summary, started_at, ended_at FROM sessions ORDER BY started_at DESC LIMIT ?"
        ).all(limit);
        return apiResponse(res, rows);
      }

      // POST /api/ingest
      if (req.method === "POST" && url.pathname === "/api/ingest") {
        const body = await readBody(req);
        let data;
        try { data = JSON.parse(body); } catch {
          return apiResponse(res, { error: "invalid JSON" }, 400);
        }

        const toolName = data.tool_name || "unknown";
        const project = parseCWD(data.cwd);
        const sessionId = data.session_id || "default";
        const now = Math.floor(Date.now() / 1000);

        // Ensure session exists
        db.prepare(
          "INSERT OR IGNORE INTO sessions (id, project, started_at) VALUES (?, ?, ?)"
        ).run(sessionId, project, now);

        // Insert observation
        db.prepare(`INSERT INTO observations
          (session_id, project, tool_name, raw_input, raw_output, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`).run(
          sessionId, project, toolName,
          data.tool_input ? JSON.stringify(data.tool_input) : "{}",
          data.tool_response ? String(data.tool_response).slice(0, 2000) : "",
          now
        );

        return apiResponse(res, { status: "queued" });
      }

      // POST /api/sessions/init
      if (req.method === "POST" && url.pathname === "/api/sessions/init") {
        const body = await readBody(req);
        let data;
        try { data = JSON.parse(body); } catch {
          return apiResponse(res, { error: "invalid JSON" }, 400);
        }

        if (!data.sessionId) return apiResponse(res, { error: "missing sessionId" }, 400);

        const project = data.project || parseCWD(data.cwd) || "unknown";
        const now = Math.floor(Date.now() / 1000);

        db.prepare(
          "INSERT OR IGNORE INTO sessions (id, project, started_at) VALUES (?, ?, ?)"
        ).run(data.sessionId, project, now);

        return apiResponse(res, { status: "ok" });
      }

      // POST /api/sessions/summarize
      if (req.method === "POST" && url.pathname === "/api/sessions/summarize") {
        const body = await readBody(req);
        let data;
        try { data = JSON.parse(body); } catch {
          return apiResponse(res, { error: "invalid JSON" }, 400);
        }

        const sessionId = data.sessionId || data.session_id;
        if (!sessionId) return apiResponse(res, { error: "missing sessionId" }, 400);

        // Trigger async summary
        processSessionSummary(sessionId).catch(err => log(`Summary error: ${err.message}`));

        return apiResponse(res, { status: "queued" });
      }

      // GET /api/context?project=xxx
      if (req.method === "GET" && url.pathname === "/api/context") {
        const project = url.searchParams.get("project") || "";
        const rows = db.prepare(
          "SELECT tool_summary, user_intent, key_learnings, importance, created_at FROM observations WHERE importance > 0 AND (? = '' OR project = ?) ORDER BY created_at DESC LIMIT 20"
        ).all(project, project);
        const sessions = db.prepare(
          "SELECT title, summary FROM sessions WHERE summary IS NOT NULL AND (? = '' OR project = ?) ORDER BY started_at DESC LIMIT 5"
        ).all(project, project);

        let md = "## deep-mem 最近记忆\n\n";
        if (sessions.length > 0) {
          for (const s of sessions) {
            if (s.title) md += `### 会话: ${s.title}\n${s.summary}\n\n`;
          }
        }
        if (rows.length > 0) {
          md += "### 关键操作\n";
          for (const r of rows) {
            const imp = r.importance >= 2 ? "重要" : "值得注意";
            const date = new Date(r.created_at * 1000).toLocaleDateString("zh");
            md += `- [${imp}] ${date}: **${r.tool_summary || "未知操作"}**`;
            if (r.user_intent) md += ` — ${r.user_intent}`;
            if (r.key_learnings) md += `\n  > ${r.key_learnings}`;
            md += "\n";
          }
        }
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" });
        return res.end(md);
      }

      // 404
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    } catch (err) {
      log(`Server error: ${err.message}`);
      apiResponse(res, { error: err.message }, 500);
    }
  });
}

// ─── Ingest mode (called from hooks via stdin) ───────────────────────

async function ingestMode() {
  // Read stdin (JSON from Claude Code hook)
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  await new Promise((resolve) => {
    process.stdin.on("end", resolve);
    process.stdin.on("error", resolve);
    // Safety timeout
    setTimeout(resolve, 3000);
  });

  let data = {};
  try {
    const raw = Buffer.concat(chunks).toString("utf-8").trim();
    if (raw) data = JSON.parse(raw);
  } catch {
    // If no stdin data, try env vars (some hooks pass data via env)
  }

  // If still no data, this was likely called without hook context
  if (!data.tool_name && !data.session_id) {
    log("ingest: no data received");
    process.exit(0);
  }

  // Ensure daemon is running, send data
  const body = JSON.stringify(data);
  try {
    const resp = await fetch(`http://localhost:${PORT}/api/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (resp.ok) {
      log(`ingest: ${data.tool_name || "session-event"} → queued`);
    } else {
      log(`ingest: daemon returned ${resp.status}`);
    }
  } catch {
    // Daemon not running, start it and retry
    log("ingest: daemon not running, starting...");
    await ensureDaemon();
    await new Promise(r => setTimeout(r, 1000));
    try {
      await fetch(`http://localhost:${PORT}/api/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      log("ingest: started daemon and queued");
    } catch (err2) {
      log(`ingest: failed: ${err2.message}`);
    }
  }
  process.exit(0);
}

// ─── Daemon mode ─────────────────────────────────────────────────────

async function daemonMode() {
  // Check if already running
  try {
    await fetch(`http://localhost:${PORT}/api/stats`);
    log("Daemon already running");
    process.exit(0);
  } catch {}

  initDB();

  // Write PID
  writeFileSync(PID_FILE, String(process.pid));

  const server = createServer();
  server.listen(PORT, "127.0.0.1", () => {
    log(`deep-mem daemon started on http://localhost:${PORT}`);
  });

  startProcessor();

  // Graceful shutdown
  const shutdown = () => {
    log("Shutting down...");
    clearInterval(pollTimer);
    server.close();
    try { db.close(); } catch {}
    try { require("fs").unlinkSync(PID_FILE); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// ─── Context mode ────────────────────────────────────────────────────

async function contextMode() {
  const cwd = process.cwd();
  const project = cwd.replace(/\\/g, "/").split("/").pop() || "";

  // Try daemon first
  try {
    const resp = await fetch(`http://localhost:${PORT}/api/context?project=${encodeURIComponent(project)}`);
    if (resp.ok) {
      const text = await resp.text();
      process.stdout.write(text);
      process.exit(0);
    }
  } catch {}

  // Daemon not running, query DB directly
  initDB();
  const rows = db.prepare(
    "SELECT tool_summary, user_intent, key_learnings, importance, created_at FROM observations WHERE importance > 0 AND (? = '' OR project = ?) ORDER BY created_at DESC LIMIT 20"
  ).all(project, project);
  const sessions = db.prepare(
    "SELECT title, summary FROM sessions WHERE summary IS NOT NULL AND (? = '' OR project = ?) ORDER BY started_at DESC LIMIT 5"
  ).all(project, project);

  let md = "## deep-mem 最近记忆\n\n";
  if (sessions.length > 0) {
    for (const s of sessions) {
      if (s.title) md += `### 会话: ${s.title}\n${s.summary}\n\n`;
    }
  }
  if (rows.length > 0) {
    md += "### 关键操作\n";
    for (const r of rows) {
      const imp = r.importance >= 2 ? "重要" : "值得注意";
      const date = new Date(r.created_at * 1000).toLocaleDateString("zh");
      md += `- [${imp}] ${date}: **${r.tool_summary || "未知操作"}**`;
      if (r.user_intent) md += ` — ${r.user_intent}`;
      if (r.key_learnings) md += `\n  > ${r.key_learnings}`;
      md += "\n";
    }
  }

  process.stdout.write(md);
  db.close();
  process.exit(0);
}

// ─── Context write mode ──────────────────────────────────────────────

async function ensureDaemon() {
  try {
    const resp = await fetch(`http://localhost:${PORT}/api/stats`);
    if (resp.ok) return true;
  } catch {}
  // Start daemon
  const { spawn } = require("node:child_process");
  const sub = spawn(process.execPath, [__filename], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  sub.unref();
  await new Promise(r => setTimeout(r, 3000));
  try {
    const resp = await fetch(`http://localhost:${PORT}/api/stats`);
    if (resp.ok) return true;
  } catch {}
  return false;
}

async function contextWriteMode() {
  // Auto-start daemon if not running
  await ensureDaemon();
  const cwd = process.cwd();
  const project = cwd.replace(/\\/g, "/").split("/").pop() || "";
  const claudeMdPath = join(cwd, "CLAUDE.md");

  let contextText = "";
  try {
    const resp = await fetch(`http://localhost:${PORT}/api/context?project=${encodeURIComponent(project)}`);
    if (resp.ok) contextText = await resp.text();
  } catch {}

  if (!contextText) {
    // Fallback: query DB directly
    initDB();
    const rows = db.prepare(
      "SELECT tool_summary, user_intent, key_learnings, importance, created_at FROM observations WHERE importance > 0 AND (? = '' OR project = ?) ORDER BY created_at DESC LIMIT 20"
    ).all(project, project);
    if (rows.length === 0) { process.exit(0); }
    let md = "## deep-mem 最近记忆\n\n";
    for (const r of rows) {
      const imp = r.importance >= 2 ? "重要" : "值得注意";
      const date = new Date(r.created_at * 1000).toLocaleDateString("zh");
      md += `- [${imp}] ${date}: **${r.tool_summary || "未知操作"}**`;
      if (r.user_intent) md += ` — ${r.user_intent}`;
      if (r.key_learnings) md += `\n  > ${r.key_learnings}`;
      md += "\n";
    }
    contextText = md;
    db.close();
  }

  // Read existing CLAUDE.md and replace/append the deep-mem section
  const marker = "<!-- deep-mem-context -->";
  let existing = "";
  try { existing = readFileSync(claudeMdPath, "utf-8"); } catch {}

  const newSection = `${marker}\n${contextText}\n${marker}`;
  let newContent;
  if (existing.includes(marker)) {
    // Replace existing section
    const start = existing.indexOf(marker);
    const end = existing.lastIndexOf(marker) + marker.length;
    newContent = existing.slice(0, start) + newSection + existing.slice(end);
  } else {
    // Append
    newContent = (existing ? existing + "\n\n" : "") + newSection;
  }

  writeFileSync(claudeMdPath, newContent, "utf-8");
  log(`Context written to CLAUDE.md for project "${project}"`);
  process.exit(0);
}

// ─── Entry ───────────────────────────────────────────────────────────

const arg = process.argv[2];
if (arg === "--ingest") {
  ingestMode();
} else if (arg === "--context") {
  contextMode();
} else if (arg === "--context-write") {
  contextWriteMode();
} else {
  daemonMode();
}
