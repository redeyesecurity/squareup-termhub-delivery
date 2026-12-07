# Etairos TermHub

A personal terminal command-center. Spin up on-demand shells as tabs in your
browser, type chat-style into any of them (goes straight to that shell's stdin),
read the live output — and drive the whole thing over a REST/WebSocket API so you
can automate sessions too. Not Claude-specific; it's just shells.

- **Tabs = live PTY sessions** on your Mac (real `node-pty` shells, not tmux).
- **Two ways to type:** a real terminal (xterm.js, raw keystrokes) *and* a
  chat-style composer that sends a whole line + Enter.
- **REST/WS API** to create → send input → read output → terminate
  programmatically. Sessions last minutes or days; terminate when done.
- **Token-gated**, localhost-bound. Reach it from your phone via a Cloudflare
  Tunnel + CF Access.

## Run

```sh
npm install
npm start           # prints the URL + token
```

Open the printed `http://127.0.0.1:7878`, paste the token, hit **+ New shell**.

### Config (env)

| Var          | Default                  | Notes                                  |
|--------------|--------------------------|----------------------------------------|
| `PORT`       | `7878`                   |                                        |
| `HOST`       | `127.0.0.1`              | localhost; cloudflared connects here   |
| `HUB_TOKEN`  | random per boot          | set it to keep a stable token          |
| `HUB_SHELL`  | `$SHELL` or `/bin/zsh`   | login shell spawned per session        |

## API

All `/api/*` and the WS upgrade require the token (`Authorization: Bearer <t>` or
`?token=<t>`).

| Method | Path                       | Body / query                  | Does                          |
|--------|----------------------------|-------------------------------|-------------------------------|
| GET    | `/api/health`              |                               | liveness + session count      |
| GET    | `/api/sessions`            |                               | list sessions                 |
| POST   | `/api/sessions`            | `{name?,cmd?,cwd?,cols?,rows?}` | spawn a shell               |
| GET    | `/api/sessions/:id`        | `?tail=<n>`                   | metadata + buffered output    |
| POST   | `/api/sessions/:id/input`  | `{data, enter?}`              | write to stdin (enter≠false → append CR) |
| POST   | `/api/sessions/:id/resize` | `{cols, rows}`                | resize the PTY                |
| DELETE | `/api/sessions/:id`        |                               | terminate                     |

WebSocket: `GET /ws?id=<id>&token=<t>` — replays scrollback on connect, then
streams `{type:"output"|"exit"}`; send `{type:"input",data,enter}` or
`{type:"resize",cols,rows}`.

### Drive it from a script

```sh
TOKEN=...; BASE=http://127.0.0.1:7878
id=$(curl -s -X POST $BASE/api/sessions -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"name":"build"}' | jq -r .id)
curl -s -X POST $BASE/api/sessions/$id/input -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"data":"npm run build"}'
curl -s "$BASE/api/sessions/$id?tail=2000" -H "Authorization: Bearer $TOKEN" | jq -r .output
```

## Phone access (Cloudflare Tunnel)

The server binds localhost only. To reach it from your phone, point a Cloudflare
Tunnel at `http://127.0.0.1:7878` and gate the hostname with CF Access. The token
gate is a second layer behind Access.
