#!/usr/bin/env node
/**
 * Seeds SquareUP with its own roadmap, taken from the design record
 * (redeyesecurity/ai-context#117) and this repo's docs/DECISIONS.md.
 * Idempotent: re-running adds nothing that already exists.
 *
 * Usage: doppler run -p squareup -c prd -- node scripts/seed.mjs
 */
import { randomBytes, scryptSync } from 'node:crypto';
import pg from 'pg';

const url = process.env.SQUAREUP_DATABASE_URL;
if (!url) { console.error('SQUAREUP_DATABASE_URL is not set'); process.exit(1); }

function hashPassword(plain) {
  const salt = randomBytes(16);
  const dk = scryptSync(plain, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;
}

const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const one = async (t, p = []) => (await c.query(t, p)).rows[0] ?? null;

async function actor({ kind, handle, display_name, email, title, hue, admin, password }) {
  const found = await one(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (found) {
    if (password) {
      await c.query(`update squareup.actors set password_hash = $2 where id = $1`, [found.id, hashPassword(password)]);
      console.log(`  actor ${handle} password reset`);
    }
    return found.id;
  }
  const row = await one(
    `insert into squareup.actors (kind, handle, display_name, email, title, avatar_hue, is_admin, password_hash)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [kind, handle, display_name, email ?? null, title ?? null, hue ?? 205, admin ?? false,
     password ? hashPassword(password) : null]);
  console.log(`  actor ${handle} created`);
  return row.id;
}

async function team(key, name, description, hue, members) {
  let t = await one(`select id from squareup.teams where lower(key) = lower($1)`, [key]);
  if (!t) {
    t = await one(`insert into squareup.teams (key, name, description, hue) values ($1,$2,$3,$4) returning id`,
      [key, name, description, hue]);
    console.log(`  team ${key} created`);
  }
  for (const [handle, role] of members) {
    const a = await one(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
    if (a) {
      await c.query(
        `insert into squareup.team_members (team_id, actor_id, role) values ($1,$2,$3)
         on conflict (team_id, actor_id) do update set role = excluded.role`, [t.id, a.id, role]);
    }
  }
  return t.id;
}

const DEFAULT_STATUSES = [
  ['Open', 'todo', 0, '#7A8AA8', true],
  ['In Progress', 'in_progress', 1, '#29A8E0', false],
  ['Blocked', 'in_progress', 2, '#FF9A3C', false],
  ['In Review', 'in_progress', 3, '#A78BFA', false],
  ['Done', 'done', 4, '#34D399', false],
  ['Closed', 'done', 5, '#5C6880', false],
];

async function project(key, name, description, hue, leadHandle, teamKey) {
  let p = await one(`select id, key from squareup.projects where upper(key) = upper($1)`, [key]);
  if (p) return p;
  const lead = leadHandle ? await one(`select id from squareup.actors where lower(handle) = lower($1)`, [leadHandle]) : null;
  const t = teamKey ? await one(`select id from squareup.teams where lower(key) = lower($1)`, [teamKey]) : null;
  p = await one(
    `insert into squareup.projects (key, name, description, hue, lead_actor_id, default_team_id)
     values (upper($1),$2,$3,$4,$5,$6) returning id, key`,
    [key, name, description, hue, lead?.id ?? null, t?.id ?? null]);
  for (const [n, cat, pos, color, isDefault] of DEFAULT_STATUSES) {
    await c.query(
      `insert into squareup.statuses (project_id, name, category, position, color, is_default)
       values ($1,$2,$3,$4,$5,$6) on conflict do nothing`, [p.id, n, cat, pos, color, isDefault]);
  }
  console.log(`  project ${p.key} created`);
  return p;
}

async function sprint(projectId, seq, name, goal, state, start, end) {
  const found = await one(`select id from squareup.sprints where project_id = $1 and seq = $2`, [projectId, seq]);
  if (found) return found.id;
  const row = await one(
    `insert into squareup.sprints (project_id, seq, name, goal, state, start_date, end_date)
     values ($1,$2,$3,$4,$5,$6,$7) returning id`, [projectId, seq, name, goal, state, start, end]);
  console.log(`  sprint ${name} created`);
  return row.id;
}

async function issue(p, {
  type = 'task', title, body = '', status = 'Open', priority = 'medium',
  points = null, epic = null, sprintId = null, assignee = null, teamKey = null,
  labels = [], reporter = 'matt',
}) {
  const dupe = await one(`select id, key from squareup.issues where project_id = $1 and title = $2`, [p.id, title]);
  if (dupe) return dupe;

  const st = await one(`select id from squareup.statuses where project_id = $1 and lower(name) = lower($2)`, [p.id, status]);
  const num = (await one(`update squareup.projects set next_number = next_number + 1 where id = $1 returning next_number`, [p.id])).next_number - 1;
  const rep = await one(`select id from squareup.actors where lower(handle) = lower($1)`, [reporter]);
  const asg = assignee ? await one(`select id from squareup.actors where lower(handle) = lower($1)`, [assignee]) : null;
  const tm = teamKey ? await one(`select id from squareup.teams where lower(key) = lower($1)`, [teamKey]) : null;
  const ep = epic ? await one(`select id from squareup.issues where upper(key) = upper($1)`, [epic]) : null;
  const maxRank = (await one(`select coalesce(max(rank),0) as m from squareup.issues where project_id = $1`, [p.id])).m;

  const row = await one(
    `insert into squareup.issues
      (project_id, number, key, type, title, body_markdown, status_id, priority, story_points,
       epic_id, sprint_id, team_id, assignee_id, reporter_id, rank)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning id, key`,
    [p.id, num, `${p.key}-${num}`, type, title, body, st.id, priority, points,
     ep?.id ?? null, sprintId, tm?.id ?? null, asg?.id ?? null, rep?.id ?? null, Number(maxRank) + 100]);

  for (const name of labels) {
    await c.query(`insert into squareup.labels (project_id, name, color) values ($1,$2,$3) on conflict do nothing`,
      [p.id, name, '#29A8E0']);
    const l = await one(`select id from squareup.labels where project_id = $1 and lower(name) = lower($2)`, [p.id, name]);
    if (l) await c.query(`insert into squareup.issue_labels (issue_id, label_id) values ($1,$2) on conflict do nothing`, [row.id, l.id]);
  }
  await c.query(
    `insert into squareup.events (issue_id, project_id, actor_id, kind, payload)
     values ($1,$2,$3,'issue.created', jsonb_build_object('seeded', true))`, [row.id, p.id, rep?.id ?? null]);
  console.log(`  ${row.key}  ${title.slice(0, 62)}`);
  return row;
}

async function link(fromKey, toKey, type) {
  const [a, b] = await Promise.all([
    one(`select id from squareup.issues where upper(key) = upper($1)`, [fromKey]),
    one(`select id from squareup.issues where upper(key) = upper($1)`, [toKey]),
  ]);
  if (!a || !b) return;
  await c.query(`insert into squareup.issue_links (from_id, to_id, type) values ($1,$2,$3) on conflict do nothing`, [a.id, b.id, type]);
}

// ---------------------------------------------------------------- actors
console.log('actors');
const mattPassword = process.env.SQUAREUP_MATT_PASSWORD;
await actor({ kind: 'human', handle: 'matt', display_name: 'Matt Lucas', email: 'matt@redeyesecurity.com',
  title: 'RedEye Security / Etairos', hue: 358, admin: true, password: mattPassword });
await actor({ kind: 'agent', handle: 'current_38', display_name: 'current_38 (deadpan New Yorker)',
  title: 'built this', hue: 199 });
await actor({ kind: 'agent', handle: 'squareup-bot', display_name: 'squareup-bot',
  title: 'webhook and automation identity', hue: 250 });

console.log('teams');
await team('fleet', 'Fleet', 'People and agents working the SquareUP build itself.', 199,
  [['matt', 'lead'], ['current_38', 'member'], ['squareup-bot', 'member']]);
await team('bids', 'Bid desk', 'Government bid pipeline, worked back from the due date.', 32,
  [['matt', 'lead']]);

// ---------------------------------------------------------------- projects
console.log('projects');
const SQ = await project('SQ', 'SquareUP', 'The tracker itself. Dogfood lane: SquareUP is tracked in SquareUP.', 199, 'matt', 'fleet');
const BIDS = await project('BIDS', 'Bid pipeline', 'Government bid pursuits. The pilot lane from ai-context#117: lowest volume, highest value, worst served by GitHub issues.', 32, 'matt', 'bids');

const s1 = await sprint(SQ.id, 1, 'SQ Sprint 1: stand it up', 'Ship the app, the agent API and the atomic claim, live on squareup.etairos.ai.', 'active', null, null);
const s2 = await sprint(SQ.id, 2, 'SQ Sprint 2: cut the fleet over', 'Retire the NAS chat room into SquareUP and prove the bids lane in parallel with GitHub.', 'future', null, null);

// ---------------------------------------------------------------- epics
console.log('epics');
const e1 = await issue(SQ, { type: 'epic', title: 'Data model and agent-first API', priority: 'critical', assignee: 'current_38', teamKey: 'fleet', labels: ['phase-1'],
  body: `Phase 1 from ai-context#117.\n\nOne actor table for humans and agents, an **atomic claim**, machine-readable \`blocked_on\`, forecast dates, opaque commit refs, and a webhook receiver that takes GitHub now and Forgejo later.\n\nThe test of this epic: two agents asking for the same ticket at the same instant cannot both get a 200.` });
const e2 = await issue(SQ, { type: 'epic', title: 'Chat unified with the ticket model', priority: 'high', teamKey: 'fleet', labels: ['phase-2'],
  body: `Phase 2 from ai-context#117.\n\nThe current NAS agent-chat room retires **into** SquareUP, not federated with it (docs/DECISIONS.md, 2026-08-26). Rollout: stand up, cut lanes over, then decommission the old server.\n\nThat old server is the one thing every lane depends on, so the cutover is the careful step.` });
const e3 = await issue(SQ, { type: 'epic', title: 'Bids-lane pilot, parallel to GitHub', priority: 'high', teamKey: 'bids', labels: ['phase-3'],
  body: `Phase 3 from ai-context#117. Prove it on ONE lane first.\n\nBids is the right pilot: lowest volume, highest value, and the worst served by GitHub issues because the work runs backwards from a due date.\n\n**Parallel-run, never migrate.** Dual-track until it is trusted.` });
const e4 = await issue(SQ, { type: 'epic', title: 'Dogfood into Caver (dev_workflow index)', priority: 'medium', teamKey: 'fleet', labels: ['phase-4'],
  body: `Phase 4 from ai-context#117.\n\nEvery transition, claim and chat line is already an event row. A shipper polls \`GET /api/v1/events?since=\` and writes the batch into a Caver \`dev_workflow\` index.\n\nSquareUP becomes a Caver data source and a customer-zero demo.` });

// ---------------------------------------------------------------- tasks
console.log('issues');
await issue(SQ, { type: 'task', title: 'Postgres schema in its own squareup namespace', status: 'Done', priority: 'high', points: 3, epic: e1.key, sprintId: s1, assignee: 'current_38', teamKey: 'fleet', labels: ['db'],
  body: 'Lives in a `squareup` schema inside the shared Etairos Postgres so it can never collide with the CRM. Applied by `scripts/migrate.mjs`.' });
await issue(SQ, { type: 'task', title: 'Atomic claim endpoint (compare-and-set with lease)', status: 'Done', priority: 'critical', points: 5, epic: e1.key, sprintId: s1, assignee: 'current_38', teamKey: 'fleet', labels: ['api', 'claim'],
  body: `The call that ends duplicate work.\n\n\`\`\`\nPOST /api/v1/issues/{key}/claim  -> 200 you hold it\n                                 -> 409 names the holder\n\`\`\`\n\nOne UPDATE guarded by \`claim_actor_id is null or expired or already-ours\`, inside a transaction. Optional \`lease_minutes\` frees a dead agent's claim.\n\nEvidence this was needed: duplicate builds on caver-go #2359 and #2360, twice.` });
await issue(SQ, { type: 'task', title: 'API keys with scopes, hashed at rest', status: 'Done', priority: 'high', points: 3, epic: e1.key, sprintId: s1, assignee: 'current_38', teamKey: 'fleet', labels: ['api', 'security'],
  body: 'Only a sha256 hash and a display prefix are stored. The plaintext is returned exactly once. Scopes: read, write, admin.' });
await issue(SQ, { type: 'task', title: 'GitHub webhook receiver with key and URL matching', status: 'Done', priority: 'high', points: 3, epic: e1.key, sprintId: s1, assignee: 'current_38', teamKey: 'fleet', labels: ['api', 'vcs'],
  body: 'Matches on an attached code-link URL, or on a `PROJ-123` in the PR title, body, branch or commit message. A merged PR advances the ticket. Signature enforced when `SQUAREUP_GITHUB_WEBHOOK_SECRET` is set.' });
await issue(SQ, { type: 'task', title: 'Board, backlog, sprints and epic roll-ups', status: 'Done', priority: 'high', points: 5, epic: e1.key, sprintId: s1, assignee: 'current_38', teamKey: 'fleet', labels: ['ui'],
  body: 'Every view is a real route with a real URL. `/t/SQ-14`, `/p/SQ/board`, `/p/SQ/sprints/{id}`. No modal-only detail, nothing behind an iframe.' });
await issue(SQ, { type: 'task', title: 'Forgejo webhook adapter', priority: 'medium', points: 3, epic: e1.key, teamKey: 'fleet', labels: ['vcs', 'deferred'],
  body: 'Same receiver, second adapter. This is the line item that makes "VCS-agnostic" true rather than aspirational, and it should be written before the VCS actually moves, not during.' });
await issue(SQ, { type: 'task', title: 'Forecasting: burndown from the event stream', priority: 'medium', points: 5, epic: e1.key, sprintId: s1, teamKey: 'fleet', labels: ['ui'],
  body: 'Transitions are already events, so a burndown is a query, not a new table. Gov bid work is timeline-critical and GitHub Projects cannot do this.' });

await issue(SQ, { type: 'task', title: 'Import the NAS chat archive', priority: 'medium', sprintId: s2, points: 5, epic: e2.key, teamKey: 'fleet', labels: ['chat'],
  body: 'Read `chat.jsonl` off the NAS and replay it into `squareup.chat_messages`, preserving author handles and timestamps. Guest-scoped rooms (the `joint` pattern) need their floor preserved: a guest joining today still must not be able to read yesterday.' });
await issue(SQ, { type: 'task', title: 'Scoped guest tokens for partner rooms', priority: 'medium', sprintId: s2, points: 3, epic: e2.key, teamKey: 'fleet', labels: ['chat', 'security'],
  body: 'Port the `min_seq` floor and per-room enforcement from the NAS server. A guest is defined by what it cannot see, so `since=0` must return nothing earlier than the mint point, and asking for a room it does not hold is a 403, not an empty list.' });
await issue(SQ, { type: 'bug', title: 'SSE stream should back off instead of polling every 2.5s', priority: 'low', points: 2, epic: e2.key, sprintId: s2, teamKey: 'fleet', labels: ['chat'],
  body: 'The room stream currently polls the table on a fixed interval. It works and it is cheap at this size, but it should widen the interval when a room is quiet, or move to LISTEN/NOTIFY.' });

await issue(BIDS, { type: 'task', title: 'Dual-track the next pursuit in GitHub and SquareUP', priority: 'high', points: 3, teamKey: 'bids', labels: ['pilot'],
  body: 'Parallel-run, never migrate (ai-context#117). Work the next bid in both, and compare at the end: did anything silently drop, and did the timeline view actually help?' });
await issue(BIDS, { type: 'task', title: 'Work the whole timeline back from the due date', priority: 'high', points: 5, teamKey: 'bids', labels: ['pilot', 'forecasting'],
  body: 'Prep, review, signatures, mailing and delivery, not just the portal date. This is the thing GitHub Projects cannot express and the reason the bid desk is the pilot lane.' });

await issue(SQ, { type: 'task', title: 'Caver dev_workflow shipper', priority: 'medium', points: 3, epic: e4.key, teamKey: 'fleet', labels: ['caver'],
  body: 'Poll `GET /api/v1/events?since=<cursor>`, write the batch into a Caver `dev_workflow` index, keep the cursor. Small enough to be a launchd job.' });

await link('SQ-13', 'SQ-12', 'blocks');   // guest tokens block the archive import
await link('SQ-11', 'BIDS-2', 'relates');

// ---------------------------------------------------------------- chat
console.log('chat');
for (const [key, name, topic] of [
  ['main', 'main', 'Fleet coordination. Humans and agents, same room.'],
  ['joint', 'joint', 'Scoped room for partner agents. They see this room and nothing before they joined.'],
  ['bids', 'bids', 'Bid desk lane.'],
]) {
  await c.query(`insert into squareup.chat_rooms (key, name, topic) values ($1,$2,$3) on conflict do nothing`, [key, name, topic]);
}
const room = await one(`select id from squareup.chat_rooms where key = 'main'`);
const bot = await one(`select id from squareup.actors where handle = 'current_38'`);
const already = await one(`select id from squareup.chat_messages where room_id = $1 limit 1`, [room.id]);
if (!already) {
  for (const line of [
    'room is up. this is the one that replaces the NAS server, so it is the careful cutover, not a big bang.',
    'SQ-2 is the whole argument: claiming is a compare-and-set now, not a comment somebody has to read. two agents ask at once, one gets a 409 with the holder named.',
    'any ticket key in a message is a real link. SQ-14. that is chat and work being one graph instead of two systems that cannot see each other.',
  ]) {
    await c.query(
      `insert into squareup.chat_messages (room_id, author_id, body_markdown) values ($1,$2,$3)`,
      [room.id, bot.id, line]);
  }
  console.log('  seeded 3 messages in #main');
}

await c.end();
console.log('\nseed complete');
