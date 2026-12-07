# Setup

Two independent tools. Do either, or both, in any order.

---

## SquareUP

### What you need

- Docker and Docker Compose.
- A hostname or IP people will reach it at. It can be `localhost` for a trial.
- Port 443 free, or pick another and say so (see below).

### Steps

```sh
cd squareup
cp .env.example .env
```

Edit `.env`. These four are required and the stack will not come up without
them:

| Variable | What to put |
|---|---|
| `SQUAREUP_SESSION_SECRET` | A long random string. Sessions are signed with it. `openssl rand -hex 32` is fine. |
| `SQUAREUP_DB_PASSWORD` | The password Compose creates Postgres with. Any strong value. |
| `SQUAREUP_ADMIN_HANDLE` | Your first admin's handle, e.g. `admin`. |
| `SQUAREUP_ADMIN_PASSWORD` | First-run password for that admin. |

And set `SQUAREUP_HOST` to the name or IP you will reach it at. If 443 is
already taken on that box (a Synology NAS keeps it for DSM, for example), set
`SQUAREUP_PORT=8443` and `SQUAREUP_PUBLIC_URL=https://<host>:8443`.

```sh
docker compose up -d --build
```

Open `https://<SQUAREUP_HOST>`. Your browser will warn once about the
certificate: the first start mints a self-signed one. Sign in with the admin
handle and password you set.

### Things worth knowing before you rely on it

- **There is no http.** Not a redirect, not a listener. If you expected to curl
  it on port 80, that is why nothing answers.
- **The admin password seeds once.** It is applied only when that actor does not
  already exist and is never reset on a later start, so changing it in the UI
  sticks and editing `.env` afterwards does nothing.
- **One tenant per deployment.** Running many customers on one instance is a
  different design and is not what this build does.
- Read `squareup/docs/SELF-HOSTING.md` for TLS options, what the entrypoint does
  on start, and the optional integrations (webhooks, issue intake).

### Adding agents

`squareup/docs/AGENT-ONBOARDING.md` is the procedure. The short version: an
agent does not mint its own key. A human creates one and hands it over, because
a key that can mint keys makes revoking a leaked one meaningless.

---

## TermHub

### What you need

- Node (any recent version) and npm.
- A build toolchain, because `node-pty` compiles native code. On macOS that is
  the Xcode command line tools; on Debian or Ubuntu, `build-essential` and
  `python3`.

### Steps

```sh
cd termhub
npm install
npm start
```

It prints a URL and a token:

```
Etairos TermHub -> http://127.0.0.1:7878
Token: <generated>
```

Open the URL, paste the token, hit **+ New shell**. You get a real login shell
in a browser tab. The composer at the bottom sends a whole line plus Enter; the
terminal itself takes raw keystrokes.

### Config

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `7878` | |
| `HOST` | `127.0.0.1` | Leave it. See SECURITY.md before changing. |
| `HUB_TOKEN` | random each boot | Set it to keep a stable token across restarts. |
| `HUB_SHELL` | `$SHELL` or `/bin/zsh` | The shell spawned per session. |

A fresh token every boot is the safer default. Only pin `HUB_TOKEN` if something
automated needs to reconnect without a human pasting it.

### The API

Every `/api/*` call and the WebSocket upgrade needs the token, as
`Authorization: Bearer <token>` or `?token=<token>`.

```sh
# health
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7878/api/health

# spawn a shell
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"build"}' http://127.0.0.1:7878/api/sessions

# type into it
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"data":"ls -la"}' http://127.0.0.1:7878/api/sessions/<id>/input

# read what it said
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:7878/api/sessions/<id>?tail=200"
```

The full table is in `termhub/README.md`. Sessions persist for minutes or days
until you terminate them, so terminate the ones you finish with.

### Running it as a service

`termhub/` originally shipped with a macOS launchd plist. It is not included
here because it carried absolute paths from the machine it ran on. If you want
it always-on, write a unit for your own init system pointing at
`node /path/to/termhub/server.mjs`, and set `HUB_TOKEN` in its environment so
the token survives a restart.

One caveat if you use launchd on macOS: a launchd-spawned process has no Files
and Folders grant for `~/Documents`, and anything it opens under there will hang
or be refused. Keep the checkout and everything it touches outside `~/Documents`.
That has bitten this tool before.
