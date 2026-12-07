#!/usr/bin/env node
/**
 * The parameter and value sets `GET /api/v1/issues` accepts (SQ-803).
 *
 * Both directions of this bug were silent. An unknown parameter name
 * (`?state=banana` when the caller meant `status`) used to be ignored, so the
 * full page came back and any count using it read a project short. An unknown
 * VALUE on a known parameter (`?priority=urgent`, `?status_category=running`,
 * `?claimed=maybe`, `?unblocked=maybe`) reached the SQL clause, matched no
 * rows and answered with the empty list, which reads as "no matching tickets"
 * rather than as "no such value". The route now refuses both with 400.
 *
 * The value axes are static enums the database CHECK constraints agree with,
 * so this check pins them against `types.ts` the same way SQ-250's parity
 * check pins ISSUE_TYPES and PRIORITIES to the SQL. Drift one way refuses
 * something the database would accept; drift the other way brings the silent
 * empty page back.
 *
 * The parameter list is pinned against the source of `route.ts` rather than
 * eyeballed: a filter added to the route but not to `ISSUE_FILTER_PARAMS`
 * would be refused on arrival with `unknown_param`, so the two lists have to
 * move together.
 *
 * Offline: reads three files, needs no database and no running instance.
 *
 *   node --experimental-strip-types scripts/issue-filter-check.mjs
 */
import { readFileSync } from 'node:fs';
import {
  BOOLEAN_VALUES, CLAIMED_VALUES, ISSUE_FILTER_ENUMS, ISSUE_FILTER_PARAMS,
  ORDER_VALUES,
  DIR_VALUES, firstUnknownParam, unknownParamMessage, unknownStatusMessage,
} from '../src/lib/issue-filter.ts';
import { ISSUE_TYPES, PRIORITIES, STATUS_CATEGORIES } from '../src/lib/types.ts';

const route = readFileSync(new URL('../src/app/api/v1/issues/route.ts', import.meta.url), 'utf8');
const model = readFileSync(new URL('../src/lib/model.ts', import.meta.url), 'utf8');

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// --- the parameter list is complete ----------------------------------------
// A parameter that the route reads and this file does not list would still be
// refused with `unknown_param`, so drift here is a shipped defect rather than
// a stale test. Every name the route reads must appear in ISSUE_FILTER_PARAMS.
const READ = new Set(
  [...route.matchAll(/p\.get\(['"]([a-z_]+)['"]\)/g)].map((m) => m[1])
);
const filterParams = new Set(ISSUE_FILTER_PARAMS);
check('every parameter the route reads is listed as allowed',
  [...READ].every((k) => filterParams.has(k)),
  `(missing: ${[...READ].filter((k) => !filterParams.has(k)).join(', ') || 'none'})`);
check('every listed parameter is actually read by the route',
  [...filterParams].every((k) => READ.has(k)),
  `(unread: ${[...filterParams].filter((k) => !READ.has(k)).join(', ') || 'none'})`);

// --- unknown parameter refusal is exact -------------------------------------
check('a stray name is caught', firstUnknownParam(['state']) === 'state');
check('the ticket-example typo is caught (`state` vs `status`)',
  firstUnknownParam(['project', 'state']) === 'state');
check('a known param on its own is fine', firstUnknownParam(['status']) === null);
check('the first unknown wins, so the caller fixes one at a time',
  firstUnknownParam(['status', 'foo', 'bar']) === 'foo');
check('no params is not an unknown', firstUnknownParam([]) === null);

// The message names the parameter, says nothing was returned, and lists the
// allowed set. A shorter refusal is what shipped before this and cost a
// project's worth of tickets from a count.
const stateMsg = unknownParamMessage('state');
check('the refusal quotes the offending name', stateMsg.includes('`state`'));
check('the refusal says nothing was returned', /nothing was returned/i.test(stateMsg));
check('the refusal names the allowed set', stateMsg.includes('status') && stateMsg.includes('priority'));

// --- the enum table is complete --------------------------------------------
const enumFields = new Set(ISSUE_FILTER_ENUMS.map((e) => e.field));
// `status` is not in the table because its values live in the database; the
// route checks it against squareup.statuses. Everything else that had a fixed
// value set must be in the table, or its unknown values slip through again.
const STATIC_ENUMS = ['type', 'status_category', 'priority', 'claimed', 'unblocked', 'backlog', 'order'];
for (const f of STATIC_ENUMS) {
  check(`\`${f}\` has a value set the route pins`, enumFields.has(f));
}
check('`status` has no static enum, because its values are database rows',
  !enumFields.has('status'));

// --- the value sets are the ones the code and database agree on -------------
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const byField = Object.fromEntries(ISSUE_FILTER_ENUMS.map((e) => [e.field, e.allowed]));

check('`type` matches ISSUE_TYPES', same(byField.type, ISSUE_TYPES));
check('`priority` matches PRIORITIES', same(byField.priority, PRIORITIES));
check('`status_category` matches STATUS_CATEGORIES', same(byField.status_category, STATUS_CATEGORIES));
check('`claimed` is `yes`/`no` and matches CLAIMED_VALUES',
  same(byField.claimed, ['yes', 'no']) && same(byField.claimed, CLAIMED_VALUES));
check('`unblocked` is a boolean-shaped pair and matches BOOLEAN_VALUES',
  same(byField.unblocked, ['true', 'false']) && same(byField.unblocked, BOOLEAN_VALUES));
check('`backlog` is a boolean-shaped pair too',
  same(byField.backlog, ['true', 'false']));
check('`order` is the set the route already renders and matches ORDER_VALUES',
  same(byField.order, ['rank', 'created', 'updated', 'activity', 'priority', 'points', 'status', 'key'])
    && same(byField.order, ORDER_VALUES));
check('`dir` is asc/desc and matches DIR_VALUES',
  same(byField.dir, ['asc', 'desc']) && same(byField.dir, DIR_VALUES));

// The list flag decides whether the route splits on commas. Getting it wrong
// would refuse `type=bug,epic` (a valid multi-select) or accept `claimed=yes,no`
// (a value pair the SQL predicate cannot honour), so it is pinned per field.
const LIST = { type: true, status_category: true, priority: true,
               claimed: false, unblocked: false, backlog: false, order: false };
for (const [f, expected] of Object.entries(LIST)) {
  const entry = ISSUE_FILTER_ENUMS.find((e) => e.field === f);
  check(`\`${f}\` is ${expected ? 'a comma-list' : 'a single value'} on the wire`,
    entry?.list === expected);
}

// --- database enums agree with the value sets -------------------------------
// Same anti-drift as `enum-parity-check.mjs`, extended to StatusCategory.
const sql = readFileSync(new URL('../db/001_init.sql', import.meta.url), 'utf8');
const constraintValues = (table, column) => {
  const bodyMatch = sql.match(new RegExp(`create table if not exists ${table} \\(([\\s\\S]*?)\\n\\);`));
  if (!bodyMatch) return null;
  const colMatch = bodyMatch[1].match(new RegExp(`^\\s+${column}\\s+text[^\\n]*check \\(${column} in \\(([^)]*)\\)\\)`, 'm'));
  if (!colMatch) return null;
  return [...colMatch[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
};
const dbCategories = constraintValues('statuses', 'category');
check('the schema pins the status categories',
  Array.isArray(dbCategories) && dbCategories.length > 0,
  `(${dbCategories?.join(', ') ?? 'not found'})`);
check('STATUS_CATEGORIES matches the database CHECK on statuses.category',
  Array.isArray(dbCategories) && same([...STATUS_CATEGORIES].sort(), [...dbCategories].sort()),
  `(app: ${STATUS_CATEGORIES.join(', ')}; db: ${dbCategories?.join(', ')})`);

// --- the unknown-status refusal reads correctly -----------------------------
const bananaMsg = unknownStatusMessage('banana');
check('the status refusal quotes the value that was sent',
  bananaMsg.includes('"banana"'),
  '(a refusal that names no value is one an agent cannot fix on the second try)');
check('the status refusal says `status` takes the NAME, not the category',
  /status.*NAME/.test(bananaMsg) && /category/i.test(bananaMsg),
  '(the reported second shape was `status=in_progress`, which is a category)');
check('the status refusal points the caller at `status_category` for the open-ish shape',
  bananaMsg.includes('status_category=todo,in_progress'),
  '(the ticket example is `status=open`: `Open` IS a status name so the query is accepted and answers with just the Open column, dropping In Progress, Blocked and the Waiting stages. Callers who wanted the categorised set are pointed at `status_category` on every neighbouring refusal.)');

// --- the model helper lives where the route imports from --------------------
// A rename that broke the import would fail at build, but a rename that kept
// the export and quietly stopped filtering by scope would not. Pin the shape.
check('statusNamesInScope filters by the visible project set',
  /export async function statusNamesInScope/.test(model)
  && /project_id = any\(\$2::uuid\[\]\)/.test(model),
  '(without the scope clause, an out-of-scope status name would answer 200 empty rather than 400)');

check('the route imports the model helper it uses',
  route.includes(`from '@/lib/model'`) && route.includes('statusNamesInScope'));

// --- the route wiring reads as it should ------------------------------------
check('the route refuses `unknown_param` before running the query',
  route.indexOf(`unknown_param`) < route.indexOf(`listIssues(`),
  '(a query first, then a refusal, means the refusal ran the SQL for nothing)');
check('the route refuses `invalid_enum` before running the query',
  route.indexOf(`invalid_enum`) < route.indexOf(`listIssues(`));
check('the route refuses `status_not_found` before running the query',
  route.indexOf(`status_not_found`) < route.indexOf(`listIssues(`));

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
