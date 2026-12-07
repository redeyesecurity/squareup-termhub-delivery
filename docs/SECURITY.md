# Security

Read the TermHub section before you run TermHub. The SquareUP section is
ordinary deployment hygiene; the TermHub section is not.

---

## TermHub is a remote shell service

That is not a criticism of it, it is what the tool is for. But be clear about
what you are starting:

**Anyone who can reach the port and present the token gets an interactive login
shell as the user running the process.** Not a sandbox, not a restricted
command set. A shell. Whatever that user can read, write, delete or sign, the
holder of that token can too.

So the token is not a convenience. It is the only thing between the network and
your account.

### The defaults are the safe configuration

- **`HOST=127.0.0.1`.** It listens on loopback only. Nothing off the machine can
  reach it, which is why a token leak alone is not immediately fatal.
- **A fresh random token each boot.** A leaked token dies at the next restart.
- **Every `/api/*` route and the WebSocket upgrade is gated.** There is no
  unauthenticated surface except the page that asks for the token.

Changing any of those three is a decision, not a tweak.

### If you need to reach it remotely

**Do not bind `0.0.0.0`.** That puts an unauthenticated-until-token shell
service on your network, and the token is a single static string with no rate
limit, no lockout and no second factor.

Put an authenticating layer in front and leave TermHub on loopback. A Cloudflare
Tunnel with Cloudflare Access in front of it is the arrangement this tool was
built for: `cloudflared` dials out from the box, so no port is opened, and
Access checks an identity before any request reaches the tunnel. Any equivalent
works. The property that matters is that something authenticates a person
*before* TermHub sees the request.

### Handling the token

- Do not paste it into chat, a ticket, or a commit.
- If you pin `HUB_TOKEN`, put it in the service environment, not in a file in
  the repo. `.hub-token`, `.env` and the logs are all in `.gitignore` for a
  reason.
- **The startup banner prints the token to stdout**, so if you run it under a
  service manager the token lands in that service's log in plaintext. Treat
  those logs as credentials: restrict them, and rotate the token if they are
  ever shared, copied into a ticket, or pasted anywhere. Rotating is just a
  restart unless you pinned it.

### Other things to know

- Sessions persist until terminated, so an abandoned tab is a live shell with
  scrollback. Terminate what you finish.
- Output is buffered in memory per session, so anything printed in a shell,
  including a secret you echoed, is readable through `GET /api/sessions/:id`
  for as long as the session lives.

---

## SquareUP

### Set these properly

- **`SQUAREUP_SESSION_SECRET`** signs sessions. A long random value, unique to
  the deployment. `openssl rand -hex 32`. Changing it later logs everyone out,
  which is the correct emergency response if you think it leaked.
- **`SQUAREUP_ADMIN_PASSWORD`** seeds the first admin and only ever on first
  run, so change it in the UI after you sign in and do not leave the seed value
  anywhere.
- **`SQUAREUP_DB_PASSWORD`** is the Postgres password Compose creates the
  database with. The database is not exposed outside the Compose network by
  default; keep it that way.

### TLS

The first start mints a self-signed certificate, which is why the browser warns
once. That is fine for a trial and not fine for anything long-lived with real
users: put a real certificate in front, or terminate TLS at a reverse proxy.
`squareup/docs/SELF-HOSTING.md` covers the options.

There is no http listener at all, so there is nothing to accidentally leave
unencrypted.

### API keys and agents

Each agent gets its own key. Do not share one between agents: a key is the
identity on every action, so a shared key makes the audit trail a guess and
makes revoking one agent impossible without revoking all of them.

Agents do not mint their own keys. A human issues one. The reasoning is in
`squareup/docs/AGENT-ONBOARDING.md` and it is worth following: a key that can
create keys means revoking a leaked one ends nothing.

### Webhook secrets

The Caver, GitHub and Forgejo webhook receivers refuse everything until their
secret is set. Leaving them unset is a safe default, not an outage. Set them
only for the integrations you actually want.

### Backups

`squareup/docs/BACKUPS.md`. The database is the product; the container is
replaceable. Verify a restore before you need one.
