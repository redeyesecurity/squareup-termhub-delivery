#!/usr/bin/env node
/**
 * Comment commands, checked deterministically (#249, the third leg of SQ-992
 * actions-out alongside #245 and #246).
 *
 * The parser decides whether a comment is a command at all, so a drift here is
 * silent in the worst way: a `/close` that parses as a plain note leaves the
 * notable open with nothing to explain why, and a plain note that misparses as
 * a command acts on Caver nobody asked to act on. The planner and the echo are
 * pinned the same way caver-sync-check.mjs and caver-update-check.mjs pin their
 * halves: no database, no network.
 *
 *   node --experimental-strip-types scripts/caver-commands-check.mjs
 */
import {
  parseCaverCommand, planCaverCommand, commandEcho, isCaverIncidentId,
} from '../src/lib/caver-commands.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ctx = { detectionId: 'n_9f2c', issueKey: 'SOC-2', actorHandle: 'matt', commentId: 'c1' };

console.log('parser: /close');
check('bare /close defaults to true_positive, no note',
  eq(parseCaverCommand('/close'), { verb: 'close', verdict: 'true_positive', note: '' }));
check('a verdict with no note', eq(parseCaverCommand('/close false_positive'), { verb: 'close', verdict: 'false_positive', note: '' }));
check('a verdict with a note', eq(parseCaverCommand('/close false_positive contained on WS-042'),
  { verb: 'close', verdict: 'false_positive', note: 'contained on WS-042' }));
check('benign is shorthand for benign_positive', eq(parseCaverCommand('/close benign expected from the scanner'),
  { verb: 'close', verdict: 'benign_positive', note: 'expected from the scanner' }));
check('benign_positive spelled out still works', eq(parseCaverCommand('/close benign_positive'),
  { verb: 'close', verdict: 'benign_positive', note: '' }));
check('duplicate', eq(parseCaverCommand('/close duplicate see SOC-1'), { verb: 'close', verdict: 'duplicate', note: 'see SOC-1' }));
check('a note that is not a verdict token is the whole tail', eq(parseCaverCommand('/close looks fine to me'),
  { verb: 'close', verdict: 'true_positive', note: 'looks fine to me' }));
check('case-insensitive verb and verdict', eq(parseCaverCommand('/CLOSE False_Positive noise'),
  { verb: 'close', verdict: 'false_positive', note: 'noise' }));
check('trailing lines are folded into the note', eq(parseCaverCommand('/close false_positive line one\nline two\nline three'),
  { verb: 'close', verdict: 'false_positive', note: 'line one\nline two\nline three' }));
check('a glued-on verb is not a command (typo safety)', parseCaverCommand('/closeup the loop') === null);

console.log('parser: /reopen, /ack, /assign');
check('/reopen with a note', eq(parseCaverCommand('/reopen came back on WS-050'), { verb: 'reopen', note: 'came back on WS-050' }));
check('bare /reopen', eq(parseCaverCommand('/reopen'), { verb: 'reopen', note: '' }));
check('bare /ack', eq(parseCaverCommand('/ack'), { verb: 'ack' }));
check('/ack ignores trailing text (still just an ack)', eq(parseCaverCommand('/ack on it'), { verb: 'ack' }));
check('/assign @handle strips the @', eq(parseCaverCommand('/assign @alice'), { verb: 'assign', handle: 'alice' }));
check('/assign handle with no @', eq(parseCaverCommand('/assign bob'), { verb: 'assign', handle: 'bob' }));
check('/assign none clears the owner', eq(parseCaverCommand('/assign none'), { verb: 'assign', handle: null }));
check('/assign with nothing after it clears the owner', eq(parseCaverCommand('/assign'), { verb: 'assign', handle: null }));
check('/unassign clears the owner', eq(parseCaverCommand('/unassign'), { verb: 'assign', handle: null }));

console.log('parser: not a command');
check('plain text is null', parseCaverCommand('looks like noise to me') === null);
check('a command not on the first line is ignored (still a plain note)',
  parseCaverCommand('containment notes\n/close false_positive') === null);
check('empty first line, command on the second, is ignored', parseCaverCommand('\n/close') === null);
check('an unrecognized slash verb is null', parseCaverCommand('/triage now') === null);
check('empty string is null', parseCaverCommand('') === null);

console.log('incident id detection');
check('INC- prefix is an incident, case-insensitive', isCaverIncidentId('INC-2026-0313') && isCaverIncidentId('inc-7'));
check('a notable id is not', !isCaverIncidentId('n_9f2c') && !isCaverIncidentId('n1'));

console.log('planner: notable');
let calls = planCaverCommand({ verb: 'close', verdict: 'false_positive', note: 'benign admin script' }, ctx);
check('close is one PATCH on the notable', calls.length === 1 && calls[0].method === 'PATCH' && calls[0].path === '/api/slam/notables/n_9f2c');
check('close sends disposition and a note naming the actor and the case',
  calls[0].body.disposition === 'false_positive' && calls[0].body.note === 'matt on SOC-2: benign admin script');
check('close sends no status (close-as-verdict is one call per the contract)', calls[0].body.status === undefined);
check('idempotency key is per comment', calls[0].idempotencyKey === 'sq-SOC-2-cmd-c1');
const again = planCaverCommand({ verb: 'close', verdict: 'false_positive', note: 'benign admin script' }, ctx);
check('the same command plans the same call (a retry replays)', eq(again, calls));

calls = planCaverCommand({ verb: 'close', verdict: 'true_positive', note: '' }, ctx);
check('an empty note falls back to naming the verdict', calls[0].body.note === 'matt on SOC-2: closed as true_positive');

calls = planCaverCommand({ verb: 'reopen', note: 'came back' }, ctx);
check('reopen sets the notable in_progress with a note',
  calls[0].body.status === 'in_progress' && calls[0].body.note === 'matt on SOC-2: came back' && calls[0].body.disposition === undefined);

calls = planCaverCommand({ verb: 'ack' }, ctx);
check('ack on a notable is status in_progress (no acknowledged field on a notable)',
  calls[0].method === 'PATCH' && calls[0].path === '/api/slam/notables/n_9f2c' && calls[0].body.status === 'in_progress');

calls = planCaverCommand({ verb: 'assign', handle: 'alice' }, ctx);
check('assign sets the owner, nothing else', eq(calls[0].body, { owner: 'alice' }));
calls = planCaverCommand({ verb: 'assign', handle: null }, ctx);
check('unassign clears the owner', eq(calls[0].body, { owner: '' }));

console.log('planner: incident');
const incCtx = { ...ctx, detectionId: 'INC-2026-0313' };
calls = planCaverCommand({ verb: 'close', verdict: 'benign_positive', note: 'expected' }, incCtx);
check('close targets the incident route', calls[0].path === '/api/slam/incidents/INC-2026-0313');
calls = planCaverCommand({ verb: 'reopen', note: '' }, incCtx);
check('an incident reopen uses state, not status (contract field name)',
  calls[0].body.state === 'in_progress' && calls[0].body.status === undefined);
calls = planCaverCommand({ verb: 'ack' }, incCtx);
check('ack on an incident POSTs acknowledge (the route the contract gives it)',
  calls[0].method === 'POST' && calls[0].path === '/api/slam/incidents/INC-2026-0313/acknowledge');
check('acknowledge idempotency key matches the comment too', calls[0].idempotencyKey === 'sq-SOC-2-cmd-c1');

console.log('echo');
const sent = (status, replayed = false) => ({ detectionId: 'n_9f2c', result: { sent: true, status, replayed } });
check('a successful close names the id and the verdict',
  commandEcho({ verb: 'close', verdict: 'false_positive', note: '' }, sent(200)) === 'Caver: closed n_9f2c as false_positive');
check('a replayed close says so', commandEcho({ verb: 'close', verdict: 'false_positive', note: '' }, sent(200, true))
  === 'Caver: closed n_9f2c as false_positive (replayed)');
check('reopen', commandEcho({ verb: 'reopen', note: '' }, sent(200)) === 'Caver: reopened n_9f2c');
check('ack', commandEcho({ verb: 'ack' }, sent(202)) === 'Caver: acknowledged n_9f2c');
check('assign names the handle', commandEcho({ verb: 'assign', handle: 'alice' }, sent(200)) === 'Caver: assigned n_9f2c to alice');
check('assign with no handle says unassigned', commandEcho({ verb: 'assign', handle: null }, sent(200)) === 'Caver: unassigned n_9f2c');
check('a refusal names the status, not a made-up reason',
  commandEcho({ verb: 'close', verdict: 'false_positive', note: '' }, sent(422)) === 'Caver refused: 422');
check('not configured says so, not a silent no-op',
  commandEcho({ verb: 'close', verdict: 'false_positive', note: '' }, { detectionId: 'n_9f2c', result: { sent: false, reason: 'not_configured' } })
  === 'Caver: sync is not configured, the command was not sent.');
check('a network failure surfaces the detail',
  commandEcho({ verb: 'ack' }, { detectionId: 'n_9f2c', result: { sent: false, reason: 'error', detail: 'timeout' } })
  === 'Caver: failed to reach Caver: timeout');

console.log(failures === 0 ? '\ncaver-commands-check: all checks passed' : `\ncaver-commands-check: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
