#!/usr/bin/env node
/**
 * The issue-move planner, checked deterministically (#285, SQ-885, SQ-1298).
 *
 * This decides whether a move is allowed, which status the ticket lands on,
 * and what gets dropped, so every failure mode is a quiet one: a permission
 * check that is too loose moves work into a project the caller cannot write
 * to, a status mapping that is wrong strands the ticket outside its new
 * project's workflow, and a field that should have been cleared but was not
 * carries a foreign sprint/epic/parent id nothing else can resolve. None of
 * that shows up as an error anywhere, so it is asserted here.
 *
 *   node --experimental-strip-types scripts/issue-move-check.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { callerMayMove, pickTargetStatus, planIssueMove } from '../src/lib/issue-move-plan.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const TODO = { id: 's-todo', name: 'Open', category: 'todo', position: 0, isDefault: true };
const IN_PROGRESS = { id: 's-ip', name: 'In Progress', category: 'in_progress', position: 1, isDefault: false };
const DONE = { id: 's-done', name: 'Done', category: 'done', position: 2, isDefault: false };
const CAVER_STATUSES = [TODO, IN_PROGRESS, { id: 's-closed', name: 'Closed', category: 'done', position: 3, isDefault: false }];

const source = (extra = {}) => ({
  id: 'issue-1', key: 'BIDS-48', projectId: 'proj-bids', projectKey: 'BIDS',
  statusCategory: 'todo', statusName: 'Open',
  epicKey: null, parentKey: null, sprintId: null,
  claimActorId: null, claimHandle: null,
  ...extra,
});
const target = (extra = {}) => ({
  id: 'proj-caver', key: 'CAVER', nextNumber: 233, statuses: CAVER_STATUSES,
  ...extra,
});
const admin = { actorId: 'me', isAdmin: true, sourceRole: null, targetRole: null };
const noTeamChange = { requested: false };

// --- status mapping ---------------------------------------------------------
check('same category maps to the target status in that category',
  pickTargetStatus('in_progress', CAVER_STATUSES)?.name === 'In Progress');

check('no matching category falls back to the target default',
  pickTargetStatus('done', [TODO, IN_PROGRESS])?.name === 'Open',
  '(no done status in the target workflow at all)');

check('a category tie breaks on the lower position',
  pickTargetStatus('done', [DONE, { id: 's-done2', name: 'Archived', category: 'done', position: 9, isDefault: false }])?.name === 'Done');

check('empty target workflow has no status to pick',
  pickTargetStatus('todo', []) === null);

// --- permission --------------------------------------------------------------
check('a global admin may always move',
  callerMayMove({ actorId: 'a', isAdmin: true, sourceRole: null, targetRole: null }) === true);

check('an owner on the SOURCE project may move',
  callerMayMove({ actorId: 'a', isAdmin: false, sourceRole: 'owner', targetRole: null }) === true);

check('an owner on the TARGET project may move',
  callerMayMove({ actorId: 'a', isAdmin: false, sourceRole: null, targetRole: 'owner' }) === true);

check('a maintainer on both projects may NOT move',
  callerMayMove({ actorId: 'a', isAdmin: false, sourceRole: 'maintainer', targetRole: 'maintainer' }) === false,
  '(#285: owner or admin, not maintainer)');

check('no role anywhere may not move',
  callerMayMove({ actorId: 'a', isAdmin: false, sourceRole: null, targetRole: null }) === false);

// --- the full plan: happy path (BIDS-48 -> CAVER, SQ-1298's own example) ----
const happy = planIssueMove({ source: source(), target: target(), caller: admin, team: noTeamChange });
check('a plain move is allowed and re-keys from the target next_number',
  happy.ok === true && happy.toKey === 'CAVER-233' && happy.toProjectKey === 'CAVER');
check('the event carries exactly {from_key, to_key, from_project, to_project}',
  happy.ok === true
  && happy.event.kind === 'issue.moved'
  && Object.keys(happy.event.payload).sort().join(',') === 'from_key,from_project,to_key,to_project'
  && happy.event.payload.from_key === 'BIDS-48' && happy.event.payload.to_key === 'CAVER-233'
  && happy.event.payload.from_project === 'BIDS' && happy.event.payload.to_project === 'CAVER');
check('todo maps to todo (Open in both workflows) with no cleared fields',
  happy.ok === true && happy.targetStatusName === 'Open' && happy.clearedFields.length === 0);
check('team is left alone when the caller did not ask to change it',
  happy.ok === true && happy.teamId === undefined);
check('the comment names both keys and both projects',
  happy.ok === true && happy.commentBody.includes('BIDS-48') && happy.commentBody.includes('CAVER-233')
  && happy.commentBody.includes('BIDS') && happy.commentBody.includes('CAVER'));
check('the echo reuses the board\'s transition shape',
  happy.ok === true && happy.echo.kind === 'transition' && happy.echo.from === 'BIDS-48' && happy.echo.to === 'CAVER-233');

// --- refusals ------------------------------------------------------------
const sameProject = planIssueMove({
  source: source(), target: target({ id: 'proj-bids' }), caller: admin, team: noTeamChange,
});
check('moving into the project it is already in is refused',
  sameProject.ok === false && sameProject.code === 'same_project' && sameProject.status === 400);

const noProject = planIssueMove({
  source: source(), target: target({ id: null }), caller: admin, team: noTeamChange,
});
check('an unknown target project is refused 404',
  noProject.ok === false && noProject.code === 'project_not_found' && noProject.status === 404);

const noRole = planIssueMove({
  source: source(), target: target(), caller: { actorId: 'a', isAdmin: false, sourceRole: 'maintainer', targetRole: 'contributor' },
  team: noTeamChange,
});
check('a caller with no owner role anywhere is refused 403',
  noRole.ok === false && noRole.code === 'insufficient_role' && noRole.status === 403);

const heldByOther = planIssueMove({
  source: source({ claimActorId: 'someone-else', claimHandle: 'otter_47' }), target: target(), caller: admin, team: noTeamChange,
});
check('claimed by someone else is refused 409',
  heldByOther.ok === false && heldByOther.code === 'claim_held' && heldByOther.status === 409
  && heldByOther.message.includes('otter_47'));

const heldByCaller = planIssueMove({
  source: source({ claimActorId: 'me', claimHandle: 'me' }), target: target(), caller: admin, team: noTeamChange,
});
check('a claimant moving their own ticket is allowed',
  heldByCaller.ok === true, '(SQ-1298: "a claimant may move their own")');

const teamMissing = planIssueMove({
  source: source(), target: target(), caller: admin,
  team: { requested: true, key: 'ghost-team', found: false, id: null },
});
check('an unresolvable team is refused, not silently dropped',
  teamMissing.ok === false && teamMissing.code === 'team_not_found' && teamMissing.status === 400);

const teamCleared = planIssueMove({
  source: source(), target: target(), caller: admin,
  team: { requested: true, key: '', found: true, id: null },
});
check('an explicit empty team clears it',
  teamCleared.ok === true && teamCleared.teamId === null);

const teamSet = planIssueMove({
  source: source(), target: target(), caller: admin,
  team: { requested: true, key: 'fleet', found: true, id: 'team-fleet' },
});
check('a found team is applied',
  teamSet.ok === true && teamSet.teamId === 'team-fleet');

// --- project-scoped fields are dropped, not carried (SQ-1298) -------------
const withEverything = planIssueMove({
  source: source({ epicKey: 'BIDS-1', parentKey: 'BIDS-2', sprintId: 'sprint-9' }),
  target: target(), caller: admin, team: noTeamChange,
});
check('epic, parent and sprint are all reported cleared',
  withEverything.ok === true
  && withEverything.clearedFields.slice().sort().join(',') === 'epic,parent,sprint');
check('the comment says what was cleared and why',
  withEverything.ok === true
  && withEverything.commentBody.includes('cleared')
  && withEverything.commentBody.includes('BIDS'));

// --- status mapping across categories in the plan --------------------------
const noMatchingCategory = planIssueMove({
  source: source({ statusCategory: 'done', statusName: 'Closed' }),
  target: target({ statuses: [TODO, IN_PROGRESS] }),
  caller: admin, team: noTeamChange,
});
check('a status category absent from the target falls back to its default, and says so',
  noMatchingCategory.ok === true && noMatchingCategory.targetStatusName === 'Open'
  && noMatchingCategory.commentBody.includes('default'));

const emptyWorkflow = planIssueMove({
  source: source(), target: target({ statuses: [] }), caller: admin, team: noTeamChange,
});
check('a target project with no statuses at all is refused rather than crashing',
  emptyWorkflow.ok === false && emptyWorkflow.code === 'no_target_status');

// --- the alias fallthrough is wired into every issues/[key] route, not just
// planned (#287) -------------------------------------------------------------
//
// A move leaves an alias (`issue_key_aliases`) so the OLD key keeps
// resolving, but only for a reader that goes through it. PR #286 routed
// GET/PATCH/DELETE, transition, claim, comments and grants through
// `issueContext`/`getIssue` (which call `resolveIssueKey`); links,
// attachments and code-links were missed and kept their own raw
// `upper(key) = upper($1)` lookup straight against `squareup.issues`, so a
// moved issue's old key 404s there while every other route still answers.
//
// This has no database and cannot exercise the alias fallthrough end to end
// (that needs a live Postgres; done manually, see #287), but it can pin the
// shape that made the bug possible: no route.ts under issues/[key] queries
// `squareup.issues` by key directly. A raw `upper(key) = upper($1)` or
// `upper(i.key) = upper($1)` reappearing here is exactly the regression.
const ROUTES_DIR = new URL('../src/app/api/v1/issues/', import.meta.url);
/** @type {string[]} */
const routeFiles = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name === 'route.ts') routeFiles.push(p);
  }
})(ROUTES_DIR.pathname);

check('scanned at least one issues/[key] route file', routeFiles.length > 0, `(${routeFiles.length} found)`);

const RAW_KEY_LOOKUP = /upper\(\s*\w+(?:\.\w+)?\s*\)\s*=\s*upper\(\s*\$\d+\s*\)/;
const rawLookups = [];
for (const file of routeFiles) {
  const text = readFileSync(file, 'utf8');
  if (RAW_KEY_LOOKUP.test(text)) rawLookups.push(file.replace(ROUTES_DIR.pathname, ''));
}
check('no issues/[key] route queries squareup.issues by a raw upper(key) lookup any more',
  rawLookups.length === 0,
  rawLookups.length ? `\n${rawLookups.map((f) => `        ${f}`).join('\n')}` : '');

// The three routes #287 named by number, plus the id-scoped code-link
// delete it also touches, each pinned to have actually adopted the
// resolver rather than merely dropped the raw query (e.g. by delegating
// somewhere that forgot to resolve at all).
const RESOLVER_IMPORT = /\b(?:issueContext|getIssue|resolveIssueKey)\b/;
for (const rel of ['[key]/links/route.ts', '[key]/attachments/route.ts', '[key]/code-links/route.ts', '[key]/code-links/[id]/route.ts']) {
  const text = readFileSync(join(ROUTES_DIR.pathname, rel), 'utf8');
  check(`${rel} resolves the key through the shared resolver`, RESOLVER_IMPORT.test(text));
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
