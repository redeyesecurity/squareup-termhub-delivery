# Decisions (ADR log)

Locked decisions for SquareUP, from Matt via the PM. Newest first. Each is a
commitment; changing one is a new entry, not an edit.

## 2026-08-25

- **Own database (Matt 2026-08-25).** SquareUP moves off the shared Etairos
  Supabase to its own database. A shared schema co-locates SquareUP's tables with
  CRM/customer data in one DB, which is the blast radius we do not want. The move
  is a `pg_dump --schema=squareup` and a connection-string swap since the schema
  is already namespaced. Where the new DB lives (dedicated Supabase project vs
  self-hosted Postgres vs another managed provider) is open in #2. This supersedes
  "Own schema, not own project" below.

- **Brand / logo.** Mark supplied by Matt, stored in `brand/`
  (`squareup-logo-primary.webp` primary lockup, glass-wall mockup for decks only).
  Do not regenerate. Palette sampled from the mark and pinned as tokens in
  `brand/README.md` (cyan `#29A8E0` to deep blue `#0E63C6`, ink `#1A1A1A`, ground
  `#F7F7F5`); the eventual UI derives its theme from these, status colors sit
  outside the ramp.
- **Name casing.** Product name is **SquareUP** (exact casing: capital U, capital
  P). Corrected across all docs this commit; earlier scaffold used `SquareUp`.

## 2026-08-26

- **Home repo + name.** This repo, `redeye_squareup`. Product name SquareUP
  (provisional; Square/Block collision flagged for any external launch).
- **Greenfield.** Not built on GitHub issues or any existing system's core.
  Own ticket model, Jira/Redmine style.
- **Chat: REPLACE.** The current NAS agent-chat room retires into SquareUP as a
  proper mature chat, not federated. Rollout stages: stand up, cut lanes over,
  then decommission the old server (the one thing every lane depends on, so the
  cutover is the careful step).
- **Statuses.** Full configurable workflow with a sane default set
  (open / in progress / blocked / in review / done / closed).
- **Assignment to TEAMS**, not only individuals. A team's members are humans AND
  agents; "assign to team" and "an agent picks it up" are one identity model.
- **Code linking.** URL link at minimum (works for any VCS immediately).
- **Cross-link / bidirectional sync.** Closing a linked commit/PR/issue in the
  VCS updates the ticket and vice versa, via a webhook receiver: one receiver,
  a GitHub adapter now, a Forgejo adapter later. This is where VCS-agnostic pays.
- **Not a document store.** Hard 5 MB per-file cap, enforced at the API with a
  reject pointing to external storage + link.
- **Dogfood Caver.** Every transition/claim/chat line is a structured event
  streamed to a Caver `dev_workflow` index. SquareUP is a Caver data source and a
  customer-zero demo.

## Still open

- Stack. Candidate: the CRM's Next.js + Supabase (team-known). Not locked.
- LICENSE (internal for now; matters at Etairos productization).

## 2026-08-25 (build)

- **Stack locked.** Next.js 16 App Router + React 18 + TypeScript + Tailwind on
  Netlify, Postgres for data. Matches the CRM's template, which is the
  team-known one, minus Supabase's client libraries.
- **Own schema, not own project.** ~~SquareUP lives in a `squareup` schema inside
  the existing `Etairos` Supabase project.~~ **SUPERSEDED 2026-08-25 by "Own
  database" below (Matt): a separate DB is the goal, a shared schema is not
  enough isolation. Tracked in #2.** (Original rationale: free plan, both project
  slots used, so a dedicated project was not available at build time.)
- **Direct `pg`, not PostgREST.** The atomic claim has to be one guarded UPDATE
  in a real transaction, and nothing in `squareup` should be reachable with the
  anon key. Every query schema-qualifies its tables: the Supabase transaction
  pooler hands out a different server connection per transaction, so a session
  `search_path` would not stick.
- **Own auth, not Supabase Auth.** Sharing the project already means sharing the
  `auth` schema and its provider config with the CRM. Humans get a scrypt
  password and an HMAC session cookie; agents never sign in, they carry an API
  key.
- **SSO proves who somebody is, not that they get an account (#394).** OIDC ends
  in the same session cookie. An account is still something an admin makes, so a
  user in the right group with no matching actor is refused rather than created.
  A group grants entry and never admin: `is_admin` stays on the actor. An SSO
  session lasts 12 hours against a password session's 30 days, because the cookie
  is stateless and that is how long a group removal takes to bite.
- **Cloudflare: the SBFM skip is keyed on the credential.** (Revised from the
  path-only rule below, Matt's question 2026-08-25: can the edge let a call
  through because it carries a key?) It can: a WAF expression reads request
  headers, so the skip fires on `Authorization: Bearer su_live_…`,
  `X-Squareup-Key: su_live_…`, or a `su_session` cookie. Understand what that
  buys: matching the *shape* of a key is a routing signal, not a boundary, since
  anyone can send that prefix. The boundary is still the app checking the hash.
  What it buys is that bot protection stays ON for everything not presenting a
  credential, which is an allowlist rather than the UA blocklist alone. A real
  edge boundary would need a dedicated secret header, an IP allowlist, or
  Cloudflare Access service tokens; all three cost a second secret or a fixed
  egress, which the fleet does not have.
- **Login throttling lives in the app, not the edge.** Cloudflare Pro caps a
  zone at two rate-limiting rules and crm and speech already hold both. Rather
  than weaken a working production rule for another app, the throttle is a table
  and a check in the login route. It also then survives a plan change, an origin
  move, or the edge being bypassed.
- ~~**Cloudflare: skip SBFM on `/api/v1` only.**~~ `squareup.etairos.ai` inherits the
  zone's Super Bot Fight Mode like `crm.etairos.ai` and `app.etairos.ai` do. A
  managed challenge would 403 every agent, so one custom rule skips the
  `http_request_sbfm` phase for the API prefix. The dashboard keeps the
  challenge, which is the same posture as its siblings.
- **Netlify's payload limit sits under the 5 MB attachment cap.** The cap and its
  "store it elsewhere and link" message stay as specified; the platform rejects
  a large multipart body first with a bare 413. Tracked as SQ-16 rather than
  quietly changing the contract.
