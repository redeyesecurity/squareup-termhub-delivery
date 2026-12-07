// Etairos TermHub — frontend. Tabs of live PTY sessions; xterm.js per tab,
// chat-style input box, live WebSocket I/O. Token-gated.
const $ = (s) => document.querySelector(s);
let TOKEN = localStorage.getItem("hub-token") || "";
const panes = new Map(); // id -> { term, fit, ws, el, info }
let activeId = null;

// ---------- auth gate ----------
function showGate(show) { $("#gate").style.display = show ? "grid" : "none"; }
async function tryToken(t) {
  const r = await fetch("/api/health", { headers: { Authorization: `Bearer ${t}` } });
  return r.ok;
}
$("#tokenBtn").onclick = async () => {
  const t = $("#tokenInput").value.trim();
  if (await tryToken(t)) { TOKEN = t; localStorage.setItem("hub-token", t); showGate(false); init(); }
  else { $("#tokenInput").value = ""; $("#tokenInput").placeholder = "invalid — try again"; }
};
$("#tokenInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#tokenBtn").click(); });

// ---------- api ----------
const api = (path, opts = {}) =>
  fetch(`/api${path}`, { ...opts, headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, ...(opts.headers || {}) } });

// ---------- tabs ----------
function renderTabs(list) {
  const tabs = $("#tabs"); tabs.innerHTML = "";
  for (const s of list) {
    const el = document.createElement("div");
    el.className = "tab" + (s.id === activeId ? " active" : "");
    el.innerHTML = `<span class="dot ${s.status}"></span><span>${s.name}</span><span class="x">✕</span>`;
    el.onclick = (e) => { if (e.target.classList.contains("x")) { terminate(s.id); } else { activate(s.id); } };
    tabs.appendChild(el);
  }
  $("#empty").style.display = list.length ? "none" : "grid";
}

async function refresh() {
  const { sessions } = await (await api("/sessions")).json();
  // open panes for any session we don't have yet
  for (const s of sessions) if (!panes.has(s.id)) openPane(s);
  // drop panes for sessions that no longer exist
  for (const id of [...panes.keys()]) if (!sessions.find((s) => s.id === id)) closePane(id);
  if (!activeId && sessions.length) activate(sessions[0].id);
  renderTabs(sessions);
}

// ---------- a pane = one terminal ----------
function openPane(s) {
  const el = document.createElement("div");
  el.className = "pane"; el.dataset.id = s.id;
  el.innerHTML = `<div class="termwrap"><div class="term"></div></div>
    <div class="composer">
      <input type="text" placeholder="type a command and press Enter → goes to this shell's stdin" />
    </div>`;
  $("#stage").appendChild(el);

  const term = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace",
    theme: { background: "#0a1322", foreground: "#e7eefb", cursor: "#e1b759" } });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el.querySelector(".term"));

  // WebSocket to this session
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?id=${s.id}&token=${encodeURIComponent(TOKEN)}`);
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === "output") term.write(m.data);
    else if (m.type === "exit") term.write(`\r\n\x1b[33m[session exited: code ${m.code}]\x1b[0m\r\n`);
  };
  // raw keystrokes from the terminal → stdin
  term.onData((d) => ws.readyState === 1 && ws.send(JSON.stringify({ type: "input", data: d, enter: false })));
  const doFit = () => { try { fit.fit(); ws.readyState === 1 && ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows })); } catch {} };
  term.onResize(doFit);

  // chat-style composer → send a line + Enter
  const input = el.querySelector("input");
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { ws.readyState === 1 && ws.send(JSON.stringify({ type: "input", data: input.value, enter: true })); input.value = ""; }
  });

  panes.set(s.id, { term, fit, ws, el, doFit });
}

function closePane(id) {
  const p = panes.get(id); if (!p) return;
  try { p.ws.close(); } catch {} try { p.term.dispose(); } catch {}
  p.el.remove(); panes.delete(id);
  if (activeId === id) activeId = null;
}

async function activate(id) {
  activeId = id;
  for (const [pid, p] of panes) p.el.classList.toggle("active", pid === id);
  const p = panes.get(id);
  if (p) setTimeout(() => { p.doFit(); p.term.focus(); }, 30);
  const { sessions } = await (await api("/sessions")).json();
  renderTabs(sessions);
}

async function newSession() {
  const name = prompt("Session name? (optional)") || undefined;
  const cmd = prompt("Run a command on start? (optional)") || undefined;
  const s = await (await api("/sessions", { method: "POST", body: JSON.stringify({ name, cmd, cols: 100, rows: 30 }) })).json();
  await refresh(); activate(s.id);
}
async function terminate(id) {
  if (!confirm("Terminate this session?")) return;
  await api(`/sessions/${id}`, { method: "DELETE" });
  closePane(id); await refresh();
}

$("#newBtn").onclick = newSession;
window.addEventListener("resize", () => { const p = panes.get(activeId); if (p) p.doFit(); });

function init() { refresh(); setInterval(refresh, 5000); }

// boot
(async () => {
  if (TOKEN && (await tryToken(TOKEN))) { showGate(false); init(); }
  else showGate(true);
})();
