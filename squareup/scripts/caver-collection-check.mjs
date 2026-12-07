#!/usr/bin/env node
/**
 * The Caver index, sourcetype and retention rules for SquareUP's logs, checked
 * deterministically (SQ-487).
 *
 * Every rule asserted here breaks quietly. Records land in a shared lake and
 * searches still return rows. An index nobody declared is auto-created on first
 * ingest, so the write succeeds and the policy applies to a name the data is not
 * under. A window below Caver's floor is clamped up and enforced at the floor,
 * so what the repo says and what the lake does differ with nothing to read. None
 * of it needs a gateway, a token or a lake, so none of it waits for one.
 *
 *   node scripts/caver-collection-check.mjs
 */
import { backups } from '../infra/backups-config.mjs';
import { caver, indexes, streams } from '../infra/caver-config.mjs';
import {
  appRecord, effectiveRetentionDays, eventRecord, indexNames, lakeOverrides, levelFromSeverity,
  policyEnvLines, postgresRecord, retentionOverrides, routeFor, streamNames,
} from './lib/caver-collection.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/**
 * The HELD envelope, which is the receiver's shape and not ours.
 *
 * EVERY ONE OF THESE WOULD HAVE CAUGHT A YEAR OF SILENCE. `appRecord` and
 * `postgresRecord` nested their payload under `log`, on sound reasoning about
 * wanting shared field names across `squareup_ops`, applied to the one key in
 * the record that is not ours to name. `DecodeHEC` in caver-go
 * `internal/ingest/event.go` reads exactly these six keys and refuses a body
 * whose `event` is absent with `400 held envelope missing 'event'`. Both
 * streams were unshippable and nothing said so (#205).
 *
 * Nothing here caught it, and the reason is worth keeping: every other check in
 * this file asserts that a record agrees with the declaration it was built
 * from, which is a real property and the wrong one to stop at. A record can
 * agree perfectly with this repo and still be refused by the only thing that
 * ever reads it.
 *
 * Called the moment each record is built, before anything indexes into its
 * payload, so a regression reports itself by name instead of as a TypeError
 * from whichever field assertion happened to dereference it first.
 */
const HELD_ENVELOPE_KEYS = ['time', 'index', 'sourcetype', 'source', 'host', 'event'];
const checkEnvelope = (name, rec) => {
  check(`the ${name} record carries its payload under HELD's \`event\` key`,
    Object.hasOwn(rec, 'event') && rec.event !== null && typeof rec.event === 'object',
    "(absent is refused outright: 400 held envelope missing 'event')");
  // A payload parked under any other key is the exact bug, and in a diff it
  // reads as a naming preference rather than as a record the collector will
  // not take.
  check(`the ${name} record parks nothing outside the envelope HELD reads`,
    Object.keys(rec).every((k) => HELD_ENVELOPE_KEYS.includes(k)),
    `(${Object.keys(rec).join(', ')})`);
  // `event.event` is legal and unreadable: the envelope key is already `event`,
  // so an action belongs under a name that does not collide with it.
  // `eventRecord` settled this with `action` and the other two now agree.
  check(`the ${name} record names no payload field \`event\` inside the \`event\` envelope`,
    !(rec.event && typeof rec.event === 'object' && Object.hasOwn(rec.event, 'event')),
    '(`action` is the name)');
};

const names = indexNames();
const routes = streamNames().map(routeFor);

// --- the index is SquareUP's own ---------------------------------------------
// The regression this ticket exists to stop, and the one that looks most like
// success: a stream pointed back at the shared demo lake keeps shipping, keeps
// being searchable, and quietly loses the retention policy on the way.
check('no stream routes back into the shared lake',
  routes.every((r) => r.index !== caver.sharedIndexBefore),
  `(not ${caver.sharedIndexBefore})`);
check('every index name is SquareUP-owned',
  names.every((n) => n.startsWith('squareup')), `(${names.join(', ')})`);
check('every stream routes to a declared index',
  routes.every((r) => names.includes(r.index)));
check('every record carries the one source',
  routes.every((r) => r.source === caver.source), `(source=${caver.source})`);

// --- the sourcetype selects SquareUP and nothing else -------------------------
const sourcetypes = routes.map((r) => r.sourcetype);
check('every sourcetype is under the squareup: namespace',
  sourcetypes.every((s) => s.startsWith('squareup:')), `(${sourcetypes.join(', ')})`);
check('no two streams share a sourcetype',
  new Set(sourcetypes).size === sourcetypes.length);
check('the epic\'s three streams are all declared',
  streamNames().join(',') === 'app,event,postgres', `(${streamNames().join(', ')})`);

// A name that is not declared must throw. Falling back to a default would put a
// misspelled stream in a real index under a plausible sourcetype, which reads
// as working.
let threw = false;
try { routeFor('evnet'); } catch { threw = true; }
check('an undeclared stream is refused rather than defaulted', threw);

// --- retention ----------------------------------------------------------------
// Unlimited is Caver's default and the wrong answer for a stream that grows
// forever: it is not an error, it is a bill and a lake that never shrinks.
check('no index is left on the unlimited default',
  names.every((n) => indexes[n].retentionDays > 0),
  names.map((n) => `${n}=${indexes[n].retentionDays}d`).join(' '));
check('no window is quietly clamped up by Caver\'s floor',
  names.every((n) => indexes[n].retentionDays === effectiveRetentionDays(n)),
  `(floor ${caver.retentionMinDays}d)`);

// The trail and the database it describes should cover the same window. A trail
// that expires first leaves a restorable database nobody can explain.
check('the audit trail outlives the monthly backups that could replay it',
  indexes.squareup_audit.retentionDays >= backups.retentionDays.monthly,
  `(audit ${indexes.squareup_audit.retentionDays}d, monthly backups ${backups.retentionDays.monthly}d)`);

// Two indexes are only worth having if they hold different windows. If these
// ever converge, one index is the simpler answer and this should say so.
check('the ops window is shorter than the audit window, which is why they are two indexes',
  indexes.squareup_ops.retentionDays < indexes.squareup_audit.retentionDays,
  `(${indexes.squareup_ops.retentionDays}d vs ${indexes.squareup_audit.retentionDays}d)`);

// --- what the operator is told to set -----------------------------------------
// The collector carries other sources' indexes in the same two variables. A map
// that named one of theirs would rewrite somebody else's retention from this
// repo, so the rendered policy must mention SquareUP's indexes and only those.
const lake = lakeOverrides();
const legacy = retentionOverrides();
check('the rendered policy names SquareUP\'s indexes and no others',
  Object.keys(lake).join(',') === names.join(',') && Object.keys(legacy).join(',') === names.join(','));
check('the indexes.conf layer and the legacy day map agree',
  names.every((n) => lake[n].retentionDays === legacy[n]));
check('the indexes.conf layer sets retention and nothing else',
  names.every((n) => Object.keys(lake[n]).join(',') === 'retentionDays'));

// A malformed override map is discarded best-effort with a log line, leaving
// every index unlimited. So the value handed to an operator has to parse.
const lines = policyEnvLines();
check('both policy values are valid JSON',
  lines.every((l) => { try { JSON.parse(l.value); return true; } catch { return false; } }),
  `(${lines.map((l) => l.name).join(', ')})`);
check('the policy names the two Caver variables',
  lines.map((l) => l.name).join(',') === `${caver.policyEnv.lakeOverrides},${caver.policyEnv.retentionOverrides}`);

// --- the record that actually goes over the wire ------------------------------
// Asserting the declaration against itself would pass for whatever routing the
// shipper happened to use, so this checks the record the shipper builds.
const rec = eventRecord({
  id: '41', kind: 'issue.claimed', created_at: '2026-08-29T12:14:08.412Z',
  actor_handle: 'worker-02', actor_kind: 'agent', project_key: 'SQ', issue_key: 'SQ-487',
  issue_type: 'task', field: null, from_value: null, to_value: null, payload: { lease_minutes: 120 },
}, 'squareup.etairos.ai');
checkEnvelope('event', rec);
const want = routeFor('event');
check('a shipped event carries the declared index and sourcetype',
  rec.index === want.index && rec.sourcetype === want.sourcetype && rec.source === want.source,
  `(index=${rec.index} sourcetype=${rec.sourcetype})`);
check('a shipped event keeps its searchable fields flat',
  rec.event.action === 'issue.claimed' && rec.event.category === 'issue' &&
  rec.event.actor === 'worker-02' && rec.event.issue === 'SQ-487' && rec.event.detail.lease_minutes === 120);
check('the record time is the event time, in seconds',
  rec.time === Math.floor(Date.parse('2026-08-29T12:14:08.412Z') / 1000), `(${rec.time})`);

// An event with nothing in its payload should not carry an empty detail object:
// `detail=*` is how a search asks whether there was any.
const bare = eventRecord({ id: '42', kind: 'issue.transitioned', created_at: '2026-08-29T12:15:00.000Z', payload: {} }, 'h');
check('an event with no payload carries no detail key', !('detail' in bare.event));
check('an event with no actor is attributed to the system',
  bare.event.actor === 'system' && bare.event.actor_kind === 'system');

// --- Postgres severity, mapped onto app_logs' four levels (SQ-486) -----------
check('every Postgres severity maps onto debug, info, warn or error',
  ['debug1', 'log', 'info', 'notice', 'warning', 'error', 'fatal', 'panic']
    .every((s) => ['debug', 'info', 'warn', 'error'].includes(levelFromSeverity(s))));
check('LOG (routine) and NOTICE read as info, not a level named after them',
  levelFromSeverity('log') === 'info' && levelFromSeverity('notice') === 'info');
check('WARNING reads as warn', levelFromSeverity('warning') === 'warn');
check('FATAL and PANIC read as error, same as ERROR',
  levelFromSeverity('fatal') === 'error' && levelFromSeverity('panic') === 'error');
check('severity is read case insensitively', levelFromSeverity('ERROR') === 'error');
check('an unrecognised or missing severity reads as info, not dropped',
  levelFromSeverity('made-up') === 'info' && levelFromSeverity(undefined) === 'info' && levelFromSeverity(null) === 'info');

// --- the Postgres record that actually goes over the wire (SQ-486) -----------
const pgRow = {
  id: 'abc123', timestamp: 1798200000000000, event_message: 'duplicate key value violates unique constraint',
  error_severity: 'ERROR', sql_state_code: '23505', user_name: 'squareup_app', database_name: 'postgres',
  application_name: 'squareup', query: 'insert into squareup.actors (handle) values ($1)',
};
const pgWant = routeFor('postgres');
const pgRec = postgresRecord(pgRow, 'squareup.etairos.ai');
checkEnvelope('postgres', pgRec);
check('a shipped Postgres row carries the declared index and sourcetype',
  pgRec.index === pgWant.index && pgRec.sourcetype === pgWant.sourcetype && pgRec.source === pgWant.source,
  `(index=${pgRec.index} sourcetype=${pgRec.sourcetype})`);
check('a shipped Postgres row keeps its searchable fields flat',
  pgRec.event.level === 'error' && pgRec.event.severity === 'ERROR' && pgRec.event.sql_state === '23505' &&
  pgRec.event.database === 'postgres' && pgRec.event.user === 'squareup_app');
check('the Postgres record time comes from microseconds, not milliseconds',
  pgRec.time === Math.floor(1798200000000000 / 1_000_000), `(${pgRec.time})`);
const barePgRec = postgresRecord({ ...pgRow, query: undefined }, 'h');
check('a row with no query, detail or hint carries none of those keys',
  !('query' in barePgRec.event) && !('detail' in barePgRec.event) && !('hint' in barePgRec.event));

// --- redaction on the way into the Postgres record (SQ-486) -------------------
const withSecrets = postgresRecord({
  ...pgRow,
  event_message: 'connection refused for su_live_abc123def456',
  query: "select * from t where token = 'Bearer sekrit-value-here'",
  detail: 'dsn was postgresql://squareup_app:hunter2@aws-1-us-east-1.pooler.supabase.com:6543/postgres',
}, 'h');
check('an su_live_ key in the message is redacted', !withSecrets.event.message.includes('abc123def456'));
check('a bearer value in the query is redacted', !withSecrets.event.query.includes('sekrit-value-here'));
check('a password in a connection string is redacted, the user name is not',
  !withSecrets.event.detail.includes('hunter2') && withSecrets.event.detail.includes('squareup_app'));

// --- the app log record that actually goes over the wire (SQ-485) ------------
// One row from GET /api/v1/logs. The names are deliberately the ones
// postgresRecord uses for the same things: both land in squareup_ops, and a
// search that has to know the sourcetype before it can name a field is a search
// nobody writes twice.
const appRow = {
  id: '9142', ts: '2026-08-29T14:31:02.118Z', wrote_at: '2026-08-29T14:31:02.402Z',
  level: 'warn', event: 'request.finished', message: null,
  request_id: '3f2b8c10-9d4e-4a11-8a2f-77c3d9e51b60',
  method: 'POST', path: '/api/v1/issues/SQ-485/claim', status: 409, duration_ms: 41,
  actor_handle: 'worker-01', fields: { code: 'already_claimed' },
};
const appWant = routeFor('app');
const appRec = appRecord(appRow, 'squareup.etairos.ai');
checkEnvelope('app', appRec);
check('a shipped app log record carries the declared index and sourcetype',
  appRec.index === appWant.index && appRec.sourcetype === appWant.sourcetype && appRec.source === appWant.source,
  `(index=${appRec.index} sourcetype=${appRec.sourcetype})`);
check('the app and Postgres streams share an index and do not share a sourcetype',
  appWant.index === routeFor('postgres').index && appWant.sourcetype !== routeFor('postgres').sourcetype);
check('a shipped app log record keeps its searchable fields flat',
  appRec.event.level === 'warn' && appRec.event.status === 409 && appRec.event.duration_ms === 41 &&
  appRec.event.method === 'POST' && appRec.event.actor === 'worker-01');
check('the request id survives into the lake',
  appRec.event.request_id === appRow.request_id,
  '(it is the only thing that turns a line found in a search back into a story)');
check('the record time is when the thing happened, not when the row was written',
  appRec.time === Math.floor(Date.parse(appRow.ts) / 1000) && appRec.event.written_at === appRow.wrote_at,
  '(the row is inserted after the response, so the two differ by design)');
check('the event name is also carried as a category',
  appRec.event.action === 'request.finished' && appRec.event.category === 'request');
check('extra fields ship as detail',
  appRec.event.detail.code === 'already_claimed');
const bareApp = appRecord({ ...appRow, fields: {}, actor_handle: null }, 'h');
check('a record with no fields carries no detail key', !('detail' in bareApp.event),
  '(`detail=*` is how a search asks whether there was any)');
check('a record raised outside any request is attributed to the system',
  bareApp.event.actor === 'system');

console.log(failures ? `\n${failures} check(s) failed` : '\nall caver collection checks passed');
process.exit(failures ? 1 : 0);
