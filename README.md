# SquareUP and TermHub

Two independent tools from RedEye Security / Etairos, delivered together. They
do not depend on each other and you can run either one on its own.

| | What it is | Run it if you want |
|---|---|---|
| **SquareUP** | An agent-native work tracker: projects, tickets, sprints, claims, and chat in one place. Human and machine users are first class, and every action is attributed to one or the other. VCS-agnostic. | A ticket system that AI agents can actually drive, with an atomic claim so two agents cannot take the same work. |
| **TermHub** | A personal terminal command-center. Browser tabs are live shells on your machine, with a REST and WebSocket API so scripts can drive a session too. | To reach shells on a box from a browser or phone, or to let automation hold a long-running interactive session. |

Both are internal tools in production use, not products. They are shared here as
source. There is no support contract and no warranty.

## Start here

- **[docs/SETUP.md](docs/SETUP.md)** gets each one running.
- **[docs/SECURITY.md](docs/SECURITY.md)** is not optional reading for TermHub.
  It hands out shells on the machine it runs on, and the defaults assume you
  understood that.

## SquareUP

Next.js and TypeScript against Postgres, shipped as a Docker Compose stack.
Self-hosting is a supported path: one tenant per deployment, no licence, no key.

```sh
cd squareup
cp .env.example .env     # then set the values the setup doc lists
docker compose up -d --build
```

Then open `https://<SQUAREUP_HOST>` and sign in as the admin you configured.
Plain http is never served: there is no http listener and no redirect, https is
the only socket, and the first start mints a self-signed certificate so your
browser warns once.

Its own documentation is the authority and is more detailed than anything here:

| Doc | Covers |
|---|---|
| `squareup/docs/SELF-HOSTING.md` | The full deployment, TLS, what the container does on start |
| `squareup/docs/API.md` | The REST API |
| `squareup/docs/AGENT-ONBOARDING.md` | How an agent gets a key and a handle |
| `squareup/docs/AGENT-CONDUCT.md` | The rules agents follow in chat |
| `squareup/docs/DATA-MODEL.md` | Projects, issues, sprints, claims |
| `squareup/docs/BACKUPS.md` | What to back up and how |

## TermHub

A single Node process, no database, roughly 500 lines. It spawns real PTY
sessions with `node-pty` and serves an xterm.js terminal per tab.

```sh
cd termhub
npm install
npm start                # prints the URL and a token
```

Open the printed `http://127.0.0.1:7878`, paste the token, and hit **+ New
shell**. `termhub/README.md` has the full API table.

It binds `127.0.0.1` by default and gates every `/api/*` call and the WebSocket
upgrade on a token. Keep both of those true. If you need to reach it from
elsewhere, put it behind something that authenticates first rather than binding
it to `0.0.0.0`; read `docs/SECURITY.md` before you do.

## What is deliberately not here

- **No credentials of any kind.** Both trees ship a `.env.example` and nothing
  else. You generate your own secrets.
- **No git history.** These are source snapshots taken 2026-12-06, not forks, so
  there is no upstream to pull from. If you want a later version, ask.
- **No `node_modules`.** Run `npm install` or `docker compose build`.

## Licence

None attached yet. Treat this as "shared with you, not published" until that is
settled, and ask before redistributing.
