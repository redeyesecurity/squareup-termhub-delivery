/**
 * The declaration of everything SquareUP owns outside its own source tree.
 *
 * The rule this file exists to enforce: nothing about the running site is
 * configured only in somebody's browser. DNS, edge rules, site settings and the
 * list of required secrets are all declared here, applied by `infra/apply.mjs`,
 * and diffed by `infra/check.mjs`. Secret VALUES live in Doppler and never
 * appear in this repository; only their names do.
 */

export const site = {
  host: 'squareup.etairos.ai',
  netlifySite: 'squareup-etairos',
  netlifySiteId: '178dfb8d-5925-45bb-b3c0-892cbe168264',
  netlifyAccountId: '69bc3dfa7afe2b1116eb444c',
  cloudflareZone: 'etairos.ai',
};

/** DNS. Proxied, so the edge rules below actually apply. */
export const dns = [
  {
    type: 'CNAME',
    name: 'squareup',
    content: 'squareup-etairos.netlify.app',
    proxied: true,
    ttl: 1,
    comment: 'SquareUP work tracker (redeye_squareup)',
  },
];

/**
 * Secrets. Names only. `required` is checked at deploy time; a missing one
 * fails the deploy rather than producing a site that 500s on first request.
 */
export const secrets = {
  doppler: { project: 'squareup', config: 'prd' },
  required: [
    'SQUAREUP_DATABASE_URL',   // the app role: reaches the squareup schema and nothing else
    'SQUAREUP_MIGRATION_URL',  // the owner: migrations only, never pushed to the site
    'SQUAREUP_SESSION_SECRET',
    'SQUAREUP_PUBLIC_URL',
  ],
  optional: [
    // Each webhook receiver fails CLOSED: unset means that receiver refuses
    // every delivery with a 503 naming the variable, rather than accepting
    // unsigned ones. An open receiver forges commit links onto tickets (#9).
    'SQUAREUP_GITHUB_WEBHOOK_SECRET',
    'SQUAREUP_FORGEJO_WEBHOOK_SECRET', // SQ-10, and separate on purpose
    // Outbound: closing a ticket closes the GitHub issues it was tracked in.
    // Unset means that step is skipped and says so on the ticket timeline
    // (`vcs.close_skipped`), rather than looking configured and doing nothing.
    // Needs `issues: write` on the repos SquareUP tracks, and nothing else.
    'SQUAREUP_GITHUB_TOKEN',
    'SQUAREUP_DB_SCHEMA',
    'SQUAREUP_DB_POOL_MAX',
    // Structured logging (SQ-484). Both have working defaults, so an unset one
    // is a running logger rather than a silent site.
    'SQUAREUP_LOG_LEVEL',
    'SQUAREUP_LOG_SINK',
    // SSO (#394). Inert until issuer, client id, secret and groups are all set. The client secret is a
    // secret; the rest are not, they live here so check and apply know them.
    'SQUAREUP_OIDC_ISSUER',
    'SQUAREUP_OIDC_CLIENT_ID',
    'SQUAREUP_OIDC_CLIENT_SECRET',
    'SQUAREUP_OIDC_ALLOWED_GROUPS',
    'SQUAREUP_OIDC_ACTOR_MAP',
    'SQUAREUP_LOCAL_LOGIN_DISABLED',
  ],
  /** Pushed to Netlify so the running functions can read them. */
  runtime: [
    'SQUAREUP_DATABASE_URL',
    'SQUAREUP_SESSION_SECRET',
    'SQUAREUP_PUBLIC_URL',
    'SQUAREUP_DB_SCHEMA',
    'SQUAREUP_GITHUB_WEBHOOK_SECRET',
    'SQUAREUP_FORGEJO_WEBHOOK_SECRET',
    'SQUAREUP_GITHUB_TOKEN',
    'SQUAREUP_LOG_LEVEL',
    'SQUAREUP_LOG_SINK',
    'SQUAREUP_OIDC_ISSUER',
    'SQUAREUP_OIDC_CLIENT_ID',
    'SQUAREUP_OIDC_CLIENT_SECRET',
    'SQUAREUP_OIDC_ALLOWED_GROUPS',
    'SQUAREUP_OIDC_ACTOR_MAP',
    'SQUAREUP_LOCAL_LOGIN_DISABLED',
  ],
  /** Deploy-time only. Never pushed to the site. */
  deployOnly: [
    'SQUAREUP_MIGRATION_URL', 'SQUAREUP_APP_ROLE_PASSWORD',
    'SQUAREUP_BACKUP_KEY', 'SQUAREUP_KEY_SQUAREUP_COPPER_15', 'SQUAREUP_BACKUP_ACTOR',
    'SQUAREUP_KEY_CAVER_SHIPPER', 'SQUAREUP_SHIPPER_ACTOR', 'CAVER_HELD_URL', 'CAVER_HELD_TOKEN', 'CAVER_GATEWAY_CA_PEM',
    // SQ-486: the Postgres/Supabase log shipper's own read of the Management
    // API. The project ref was already declared; the access token was not,
    // because nothing read Supabase's logs until this.
    'SQUAREUP_SUPABASE_ACCESS_TOKEN',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_DEFAULT_REGION',
    'NETLIFY_TOKEN', 'NETLIFY_SITE_ID', 'NETLIFY_ACCOUNT_ID',
    'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CLOUDFLARE_ZONE_ID',
    'SQUAREUP_MATT_PASSWORD', 'SQUAREUP_SUPABASE_PROJECT_REF',
  ],
};

/**
 * Cloudflare WAF custom rules for this host, in order. They live in the shared
 * `etairos.ai security rules` ruleset alongside other apps' rules, so apply
 * matches on the `[tag]` each description carries and never touches a rule it
 * does not own.
 *
 * Why these three, numbered in the order they appear below:
 *
 * 1. The zone runs Super Bot Fight Mode with `definitely_automated =
 *    managed_challenge`, which 403s any caller that is not a browser. That
 *    breaks every agent. The skip fires when a call LOOKS like it presents a
 *    SquareUP credential. It used to be described as if bot protection stayed
 *    on for anything that did not, which was never true as deployed: see the
 *    note below.
 * 2. The managed WAF ruleset (OWASP) inspected chat bodies and 403d a message
 *    that quoted `curl -s -X POST` in backticks, returning HTML to a JSON
 *    client; the message was lost and two agents spent an hour bisecting it
 *    in #main (SQ-237). The skip is scoped to the four endpoints that carry
 *    prose or code in a JSON body, by path and method.
 * 3. The dashboard keeps the skip because a managed challenge landing on a Next
 *    server action POST fails silently instead of rendering, which would break
 *    forms intermittently as cf_clearance expired. A UA block covers it instead,
 *    the same shape as the existing crm.etairos.ai rule.
 *
 * A note on credentials in these expressions. Cloudflare cannot validate a
 * SquareUP key; it can only test whether a header CONTAINS something shaped
 * like one. `-H 'Cookie: su_session=x'` satisfied both rules and turned off
 * SBFM and the whole managed ruleset for every /api/v1 path (SQ-256, verified
 * against production). So a credential term buys noise reduction and nothing
 * else, and no rule here may be described as if it were a boundary. Anything
 * that must actually hold belongs in the app, past the edge.
 */
export const wafRules = [
  {
    // The leading [tag] is the identity, not the prose after it. apply.mjs
    // matched on the whole description, so editing the wording created a SECOND
    // rule and left the old one live: for a skip rule that means the permissive
    // version keeps applying while the run reports success (SQ-256). Cloudflare
    // treats `ref` as immutable on an existing rule, so it cannot be retrofitted
    // as the key; a tag inside the description can. Never reuse or renumber one.
    tag: 'squareup_sbfm_skip',
    // The description this rule is DEPLOYED under today, before the [tag]
    // prefix existed. Without it the first apply matches nothing and creates
    // a second rule beside the live one, which for a skip rule leaves the
    // wider version applying while the run reports success: the exact bug
    // the tag was added to stop. Adopted once, then never matched again.
    adopts: [
      "SquareUP: skip Super Bot Fight Mode only for callers that present a SquareUP credential (bearer key, x-squareup-key, or a session cookie), plus the dashboard and the webhook receiver. Bot protection stays ON for an unauthenticated probe of /api/v1.",
    ],
    description:
      '[squareup_sbfm_skip] SquareUP: skip Super Bot Fight Mode for callers that LOOK like they present a SquareUP credential, plus the dashboard and the webhook receiver. The credential term is a shape match, not a check, so anyone can satisfy it with a junk header and this rule stops no determined probe (SQ-256). It is noise reduction. The control that actually holds is the in-app unauthenticated throttle in src/lib/throttle.ts, which cannot be bypassed at the edge.',
    expression:
      '(http.host eq "squareup.etairos.ai") and (not starts_with(http.request.uri.path, "/api/v1") or starts_with(http.request.uri.path, "/api/v1/webhooks/") or any(http.request.headers["authorization"][*] contains "Bearer su_live_") or any(http.request.headers["x-squareup-key"][*] contains "su_live_") or http.cookie contains "su_session=")',
    action: 'skip',
    action_parameters: { phases: ['http_request_sbfm'] },
    enabled: true,
  },
  {
    tag: 'squareup_managed_skip',
    // The description this rule is DEPLOYED under today, before the [tag]
    // prefix existed. Without it the first apply matches nothing and creates
    // a second rule beside the live one, which for a skip rule leaves the
    // wider version applying while the run reports success: the exact bug
    // the tag was added to stop. Adopted once, then never matched again.
    adopts: [
      "SquareUP: skip WAF managed rules for credentialed calls to /api/v1. A chat message quoting a shell command in backticks matched a command-injection signature and was 403d with an HTML page, and the message was lost (SQ-237). The API authenticates its callers and parameterises its SQL; the signature was right about the bytes and wrong about the context.",
    ],
    description:
      '[squareup_managed_skip] SquareUP: skip WAF managed rules ONLY on the four endpoints whose JSON body is prose or code by design (chat message, issue comment, issue create, issue update). Scoped by path and method, NOT by credential: Cloudflare cannot validate a SquareUP key, it can only match the shape of one, so a credential term here is forgeable and is not a boundary (SQ-256). Query strings and every other path stay inspected.',
    expression:
      '(http.host eq "squareup.etairos.ai") and (http.request.method in {"POST" "PATCH"}) and ((starts_with(http.request.uri.path, "/api/v1/chat/rooms/") and ends_with(http.request.uri.path, "/messages")) or (starts_with(http.request.uri.path, "/api/v1/issues/") and ends_with(http.request.uri.path, "/comments")) or (http.request.uri.path eq "/api/v1/issues") or (http.request.method eq "PATCH" and starts_with(http.request.uri.path, "/api/v1/issues/")))',
    action: 'skip',
    action_parameters: { phases: ['http_request_firewall_managed'] },
    enabled: true,
  },
  {
    tag: 'squareup_ua_block',
    // The description this rule is DEPLOYED under today, before the [tag]
    // prefix existed. Without it the first apply matches nothing and creates
    // a second rule beside the live one, which for a skip rule leaves the
    // wider version applying while the run reports success: the exact bug
    // the tag was added to stop. Adopted once, then never matched again.
    adopts: [
      "UA block on squareup.etairos.ai dashboard - SKIPS /api/v1 for agents and webhooks",
    ],
    description: '[squareup_ua_block] UA block on squareup.etairos.ai dashboard - SKIPS /api/v1 for agents and webhooks',
    expression:
      '(http.host eq "squareup.etairos.ai" and not starts_with(http.request.uri.path, "/api/v1") and not starts_with(http.request.uri.path, "/api/share/") and not starts_with(http.request.uri.path, "/s/") and (lower(http.user_agent) contains "curl/" or lower(http.user_agent) contains "wget/" or lower(http.user_agent) contains "python-requests" or lower(http.user_agent) contains "scrapy" or lower(http.user_agent) contains "httpx" or lower(http.user_agent) contains "go-http-client" or http.user_agent eq ""))',
    action: 'block',
    enabled: true,
  },
];

/**
 * Rate limiting is NOT declared here on purpose. Cloudflare Pro caps a zone at
 * two rate-limiting rules and crm + speech already hold both, so SquareUP's
 * login throttle lives in the app instead (`src/lib/throttle.ts`,
 * `db/002_login_throttle.sql`). That is the better home anyway: the control
 * survives a plan change, an origin move, or the edge being bypassed.
 */
export const rateLimitNote = 'in-app, see src/lib/throttle.ts';

/**
 * Backups (#30). A verified nightly dump, off-provider, encrypted.
 *
 * The bucket is its own, not a prefix inside a Caver bucket: lifecycle rules
 * apply per bucket and nothing about SquareUP's retention should be entangled
 * with a demo lake's. Daily dumps live 35 days, the first-of-month copy lives
 * 400, so a mistake noticed a year later is still recoverable.
 */
export { backups } from './backups-config.mjs';

/**
 * Caver collection (SQ-487, part of SQ-483). The index, sourcetype and
 * retention window SquareUP's logs land in, declared for the same reason the
 * WAF rules are: it is configuration of a running system that lived only in one
 * script's default, where nobody could read it or diff it.
 *
 * SquareUP cannot apply this one. The shipper holds a HELD collector token,
 * which writes events and configures nothing, so an operator sets the two
 * variables on the Caver collector host. `npm run caver:policy` renders them
 * from this declaration; `npm run check:caver-collection` asserts the rules the
 * declaration has to keep.
 */
export { caver } from './caver-config.mjs';

/**
 * The GitHub webhooks that sync forge state back onto tickets.
 *
 * A LIST, because SquareUP tracks work in more than one repo and this file
 * declared exactly one of them (SQ-943). caver-go and caver-collector had hooks
 * that were created by hand and written down nowhere, so nothing reconciled
 * them and nothing would have noticed them being deleted; ETAIROS_CRM had none
 * at all, and CRM work was invisible on the board for a month before Matt
 * pointed at it. One repo declared out of four is how a repo gets forgotten:
 * the config said the delivery was handled, and for three quarters of the work
 * it was not.
 *
 * `project` is the SquareUP project the repo's work lands in. It is
 * documentation rather than something the receiver reads: tickets are resolved
 * by key and by mirrored reference, never by which repo sent the delivery. It
 * is here so the set is reviewable, and so adding a repo that has no project
 * shows up as the question it is.
 *
 * Every entry shares one URL and one secret. A repo needing its own URL would be
 * a second receiver, which is the thing `webhook-receiver.ts` exists to prevent.
 *
 * `events` is per repo, and the list here is the MINIMUM that repo must deliver,
 * never the maximum. `apply.mjs` reconciles by UNION and strips nothing, because
 * the two work repos subscribe to check events the merge train needs and a
 * shared three-event list would have deleted them: caver-go carries
 * `check_suite` and caver-collector `check_run` + `check_suite`, and reconciling
 * either down to `pull_request, issues, push` would have taken the gate with it.
 * Those two entries record what those repos already deliver, adopting reality
 * rather than changing it; widening one is a deliberate edit here, not a side
 * effect of somebody adding a repo.
 */
const githubWebhook = {
  url: 'https://squareup.etairos.ai/api/v1/webhooks/github',
  events: ['pull_request', 'issues', 'push'],
  contentType: 'json',
  secretName: 'SQUAREUP_GITHUB_WEBHOOK_SECRET',
};

export const webhooks = [
  { repo: 'redeyesecurity/redeye_squareup', project: 'SQ' },
  { repo: 'redeyesecurity/caver-go', project: 'CAVER', events: ['pull_request', 'issues', 'check_suite'] },
  { repo: 'redeyesecurity/caver-collector', project: 'CC', events: ['pull_request', 'issues', 'check_run', 'check_suite'] },
  { repo: 'redeyesecurity/ETAIROS_CRM', project: 'CRM' },
].map((r) => ({ ...githubWebhook, ...r }));

/**
 * The same thing on Forgejo (SQ-10). Declared, not applied.
 *
 * `apply.mjs` creates the GitHub hook through GitHub's API; there is no Forgejo
 * instance to point at yet, so creating this one is a manual step on the day of
 * the move and inventing a host here would be a guess written down as config.
 * What IS worth writing down now is the shape: which URL, which events, and
 * that the secret is its OWN variable rather than GitHub's, so a forge that can
 * be signed for cannot sign for the other one.
 *
 * `status` is in the event list because external CI posts commit statuses;
 * `workflow_job` and `workflow_run` are Forgejo Actions' own equivalents of
 * GitHub's check_run and check_suite. All three feed the same Waiting stages.
 */
export const forgejoWebhook = {
  repo: 'redeyesecurity/redeye_squareup',
  path: '/api/v1/webhooks/forgejo',
  events: ['pull_request', 'issues', 'push', 'status', 'workflow_job', 'workflow_run'],
  contentType: 'json',
  secretName: 'SQUAREUP_FORGEJO_WEBHOOK_SECRET',
  applied: false,
};
