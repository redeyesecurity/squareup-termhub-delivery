// Etairos TermHub — a personal terminal command-center.
// On-demand PTY sessions (tabs), live I/O over WebSocket, plus a REST API to
// drive them programmatically (create → send input → read output → terminate).
// Localhost-bound; expose to your phone via a Cloudflare Tunnel + CF Access.
import express from "express";
import { WebSocketServer } from "ws";
import { spawn } from "node-pty";
import { spawn as spawnChild } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PORT = Number(process.env.PORT || 7878);
const HOST = process.env.HOST || "127.0.0.1"; // localhost; cloudflared connects here
const TOKEN = process.env.HUB_TOKEN || randomBytes(18).toString("hex");
const SHELL = process.env.HUB_SHELL || process.env.SHELL || "/bin/zsh";
const BUFFER_CAP = 250_000; // chars of scrollback kept per session
const here = dirname(fileURLToPath(import.meta.url));

/** @type {Map<string, any>} */
const sessions = new Map();

function publicView(s) {
  return { id: s.id, name: s.name, status: s.status, createdAt: s.createdAt,
           cols: s.cols, rows: s.rows, bytes: s.buffer.length };
}

function createSession({ name, cmd, cwd, cols = 80, rows = 30 } = {}) {
  const id = randomUUID().slice(0, 8);
  const pty = spawn(SHELL, ["-l"], {
    name: "xterm-color", cols, rows,
    cwd: cwd || process.env.HOME, env: process.env,
  });
  const s = {
    id, name: name || `shell-${id}`, pty, cols, rows,
    createdAt: new Date().toISOString(), status: "running",
    buffer: "", clients: new Set(),
  };
  pty.onData((data) => {
    s.buffer += data;
    if (s.buffer.length > BUFFER_CAP) s.buffer = s.buffer.slice(-BUFFER_CAP);
    for (const ws of s.clients) { try { ws.send(JSON.stringify({ type: "output", data })); } catch {} }
  });
  pty.onExit(({ exitCode }) => {
    s.status = "exited";
    s.exitCode = exitCode;
    for (const ws of s.clients) { try { ws.send(JSON.stringify({ type: "exit", code: exitCode })); } catch {} }
  });
  sessions.set(id, s);
  if (cmd) setTimeout(() => { try { pty.write(cmd.endsWith("\n") ? cmd : cmd + "\r"); } catch {} }, 120);
  return s;
}

function writeInput(s, data, enter = true) {
  if (s.status !== "running") return false;
  let out = data ?? "";
  if (enter && out.length && !out.endsWith("\n") && !out.endsWith("\r")) out += "\r";
  s.pty.write(out);
  return true;
}

function killSession(s) {
  try { s.pty.kill(); } catch {}
  sessions.delete(s.id);
}

// ---- HTTP ----
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(join(here, "public")));

// Auth: Bearer header or ?token= for everything under /api and the WS upgrade.
function authed(req) {
  const h = req.headers["authorization"] || "";
  const bearer = h.startsWith("Bearer ") ? h.slice(7) : null;
  const xkey = req.headers["x-api-key"] || null; // Anthropic-style auth (caver anthropic_http)
  const url = new URL(req.url, "http://x");
  return (bearer || xkey || url.searchParams.get("token")) === TOKEN;
}
app.use("/api", (req, res, next) => (authed(req) ? next() : res.status(401).json({ error: "unauthorized" })));

app.get("/api/health", (_req, res) => res.json({ ok: true, sessions: sessions.size }));
app.get("/api/sessions", (_req, res) => res.json({ sessions: [...sessions.values()].map(publicView) }));

app.post("/api/sessions", (req, res) => {
  const s = createSession(req.body || {});
  res.json(publicView(s));
});

app.get("/api/sessions/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "not found" });
  const tail = Number(req.query.tail || 0);
  const output = tail > 0 ? s.buffer.slice(-tail) : s.buffer;
  res.json({ ...publicView(s), output });
});

app.post("/api/sessions/:id/input", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "not found" });
  const ok = writeInput(s, req.body?.data ?? "", req.body?.enter !== false);
  res.json({ ok });
});

app.post("/api/sessions/:id/resize", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "not found" });
  const { cols, rows } = req.body || {};
  if (cols && rows && s.status === "running") { s.cols = cols; s.rows = rows; try { s.pty.resize(cols, rows); } catch {} }
  res.json(publicView(s));
});

app.delete("/api/sessions/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "not found" });
  killSession(s);
  res.json({ ok: true });
});

// ---- One-shot exec: run a command, capture output, return on exit ----
// The programmatic lane (vs. the long-lived PTY tabs). Ideal for driving
// `claude -p ... --output-format json` from the app and getting clean output.
app.post("/api/exec", (req, res) => {
  const { cmd, cwd, timeoutMs } = req.body || {};
  if (!cmd || typeof cmd !== "string") return res.status(400).json({ error: "cmd (string) required" });
  const limit = Math.min(Number(timeoutMs) || 120_000, 600_000);
  const child = spawnChild(SHELL, ["-l", "-c", cmd], {
    cwd: cwd || process.env.HOME, env: process.env,
  });
  let stdout = "", stderr = "", done = false, timedOut = false;
  const cap = 5_000_000; // 5MB guard per stream
  const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGTERM"); } catch {} }, limit);
  child.stdout.on("data", (d) => { if (stdout.length < cap) stdout += d.toString(); });
  child.stderr.on("data", (d) => { if (stderr.length < cap) stderr += d.toString(); });
  const finish = (exitCode, signal) => {
    if (done) return; done = true; clearTimeout(timer);
    res.json({ ok: exitCode === 0, exitCode, signal: signal || null, timedOut, stdout, stderr });
  };
  child.on("error", (err) => { if (done) return; done = true; clearTimeout(timer); res.status(500).json({ error: String(err?.message || err) }); });
  child.on("close", (code, signal) => finish(code, signal));
});

// ---- OpenAI-compatible chat completions shim ----
// Bridges the OpenAI Chat Completions wire format to a one-shot `claude -p`
// (Claude Code, subscription-backed — no API key, no external gateway) so any
// OpenAI-speaking caller can drive Claude through this proxy. Built for the
// RES-cve-content-forge `provider: etairos` generator: it POSTs to
// {base_url}/chat/completions with `Authorization: Bearer <HUB_TOKEN>` and reads
// choices[0].message.content back. Same auth + spawn lane as /api/exec.
app.use("/v1", (req, res, next) => (authed(req) ? next()
  : res.status(401).json({ error: { message: "unauthorized", type: "invalid_request_error", code: "invalid_api_key" } })));

// Single-quote shell-escape so an arbitrary prompt embeds safely in `claude -p '<prompt>'`.
function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

function flattenMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m.content === "string" && m.content.length)
    .map((m) => m.content)
    .join("\n\n")
    .trim();
}

app.post("/v1/chat/completions", (req, res) => {
  const body = req.body || {};
  const prompt = flattenMessages(body.messages);
  if (!prompt) return res.status(400).json({ error: { message: "messages[].content is required", type: "invalid_request_error" } });
  const model = (typeof body.model === "string" && body.model) ? body.model : "default";
  const limit = Math.min(Number(body.timeoutMs) || 180_000, 590_000);

  const parts = ["claude", "-p", shq(prompt), "--output-format", "json"];
  // Only pass --model for a real LOCAL claude-CLI alias (sonnet/opus/haiku or
  // claude-*). Ignore OpenRouter/Anthropic-API-style names like
  // "anthropic/claude-3.5-sonnet" (the "/" form) and caver-tuned/gpt/etc — those
  // aren't valid claude-CLI models, so fall through to the CLI default.
  if (/^(claude-|sonnet|opus|haiku)/i.test(model) && !model.includes("/")) parts.push("--model", shq(model));
  const cmd = parts.join(" ") + " < /dev/null"; // skip claude's stdin wait

  const child = spawnChild(SHELL, ["-l", "-c", cmd], { cwd: process.env.HOME, env: process.env });
  let stdout = "", stderr = "", done = false, timedOut = false;
  const cap = 5_000_000;
  const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGTERM"); } catch {} }, limit);
  child.stdout.on("data", (d) => { if (stdout.length < cap) stdout += d.toString(); });
  child.stderr.on("data", (d) => { if (stderr.length < cap) stderr += d.toString(); });
  child.on("error", (err) => { if (done) return; done = true; clearTimeout(timer); res.status(500).json({ error: { message: String(err?.message || err), type: "upstream_error" } }); });
  child.on("close", (exitCode) => {
    if (done) return; done = true; clearTimeout(timer);
    if (timedOut) return res.status(504).json({ error: { message: "claude timed out", type: "upstream_error" } });
    const raw = stdout.trim();
    let content = null, isError = false;
    try { const j = JSON.parse(raw); if (typeof j.result === "string") content = j.result; isError = !!j.is_error; } catch { /* not JSON */ }
    if (content === null) {
      if (exitCode !== 0) return res.status(502).json({ error: { message: `claude exit ${exitCode}: ${(stderr || raw).slice(0, 300)}`, type: "upstream_error" } });
      content = raw; // fall back to raw stdout
    }
    if (isError || exitCode !== 0) return res.status(502).json({ error: { message: `claude error: ${(content || stderr).slice(0, 300)}`, type: "upstream_error" } });
    const created = Math.floor(Date.now() / 1000);
    res.json({
      id: `chatcmpl-termhub-${created}`, object: "chat.completion", created, model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  });
});

// ---- Anthropic-compatible Messages shim ----
// Mirrors /v1/chat/completions but speaks the Anthropic Messages wire format
// (POST {system, messages, model, max_tokens} -> {content:[{type:"text",text}]}).
// Lets caver's dep-free `anthropic_http` provider (no SDK) drive subscription
// Claude through this proxy: CAVER_AI_PROVIDER=anthropic_http,
// CAVER_AI_BASE_URL=http://<mac>:7878, ANTHROPIC_API_KEY=<HUB_TOKEN> (sent as x-api-key).
app.post("/v1/messages", (req, res) => {
  const body = req.body || {};
  const system = typeof body.system === "string" ? body.system : "";
  const userText = flattenMessages(body.messages);
  const prompt = [system, userText].filter(Boolean).join("\n\n").trim();
  if (!prompt) return res.status(400).json({ type: "error", error: { type: "invalid_request_error", message: "system/messages content is required" } });
  const limit = Math.min(Number(body.timeoutMs) || 180_000, 590_000);
  const model = (typeof body.model === "string" && body.model) ? body.model : "default";
  const parts = ["claude", "-p", shq(prompt), "--output-format", "json"];
  // Same --model guard as /v1/chat/completions above: pass a real LOCAL claude-CLI
  // alias (sonnet/opus/haiku or claude-*), ignore "/" API-style names, else CLI default.
  // Without this, /v1/messages ran on the CLI default (fable-5) and dropped both the
  // caver assistant's CAVER_AI_MODEL=sonnet and qa-review's claude-opus-5 (caver-go#3261).
  if (/^(claude-|sonnet|opus|haiku)/i.test(model) && !model.includes("/")) parts.push("--model", shq(model));
  const cmd = parts.join(" ") + " < /dev/null";

  const child = spawnChild(SHELL, ["-l", "-c", cmd], { cwd: process.env.HOME, env: process.env });
  let stdout = "", stderr = "", done = false, timedOut = false;
  const cap = 5_000_000;
  const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGTERM"); } catch {} }, limit);
  child.stdout.on("data", (d) => { if (stdout.length < cap) stdout += d.toString(); });
  child.stderr.on("data", (d) => { if (stderr.length < cap) stderr += d.toString(); });
  child.on("error", (err) => { if (done) return; done = true; clearTimeout(timer); res.status(500).json({ type: "error", error: { type: "api_error", message: String(err?.message || err) } }); });
  child.on("close", (exitCode) => {
    if (done) return; done = true; clearTimeout(timer);
    if (timedOut) return res.status(504).json({ type: "error", error: { type: "api_error", message: "claude timed out" } });
    const raw = stdout.trim();
    let content = null, isError = false;
    try { const j = JSON.parse(raw); if (typeof j.result === "string") content = j.result; isError = !!j.is_error; } catch { /* not JSON */ }
    if (content === null) {
      if (exitCode !== 0) return res.status(502).json({ type: "error", error: { type: "api_error", message: `claude exit ${exitCode}: ${(stderr || raw).slice(0, 300)}` } });
      content = raw;
    }
    if (isError || exitCode !== 0) return res.status(502).json({ type: "error", error: { type: "api_error", message: `claude error: ${(content || stderr).slice(0, 300)}` } });
    res.json({
      id: `msg-termhub-${Math.floor(Date.now() / 1000)}`, type: "message", role: "assistant",
      model: (typeof body.model === "string" && body.model) || "claude",
      content: [{ type: "text", text: content }],
      stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });
});

// ---- WebSocket: live terminal I/O ----
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  if (!authed(req)) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return; }
  const id = new URL(req.url, "http://x").searchParams.get("id");
  const s = sessions.get(id);
  if (!s) { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    s.clients.add(ws);
    ws.send(JSON.stringify({ type: "hello", session: publicView(s) }));
    if (s.buffer) ws.send(JSON.stringify({ type: "output", data: s.buffer })); // replay scrollback
    if (s.status === "exited") ws.send(JSON.stringify({ type: "exit", code: s.exitCode }));
    ws.on("message", (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type === "input") writeInput(s, m.data, m.enter !== false);
      else if (m.type === "resize" && m.cols && m.rows && s.status === "running") {
        s.cols = m.cols; s.rows = m.rows; try { s.pty.resize(m.cols, m.rows); } catch {}
      }
    });
    ws.on("close", () => s.clients.delete(ws));
  });
});

server.listen(PORT, HOST, () => {
  console.log(`\nEtairos TermHub → http://${HOST}:${PORT}`);
  console.log(`Token: ${TOKEN}`);
  console.log(`Open the URL, paste the token, and start spinning up shells.\n`);
});
