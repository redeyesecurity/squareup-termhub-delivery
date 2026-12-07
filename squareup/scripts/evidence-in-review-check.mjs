#!/usr/bin/env node
/**
 * A [done-evidence] comment moves its ticket to In Review (SQ-1723).
 *
 * The silent failure: a ticket carrying evidence stayed Open and unclaimed
 * until the sidecar's next tick, so `GET /issues?status=Open&claimed=no` kept
 * listing finished work and agents claimed it (seven times in nine hours).
 * Every branch fails quietly (the comment still returns 201), so each is
 * checked here with the database, event log and logger injected.
 *
 *   node --experimental-strip-types scripts/evidence-in-review-check.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startsWithDoneEvidence } from '../src/lib/done-requirement.ts';
import { IN_REVIEW_STATUS, moveToInReview } from '../src/lib/in-review-move.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, '..', p), 'utf8');

// --- the first-token rule ---------------------------------------------------
check('a body starting with the marker is evidence', startsWithDoneEvidence('[done-evidence]\nCriterion 1: PR #1, abcd1234'));
check('leading whitespace is tolerated', startsWithDoneEvidence('  \n[done-evidence] x'));
check('the marker NOT first does nothing', !startsWithDoneEvidence('see [done-evidence] below'));
check('a quoted marker on a later line does nothing', !startsWithDoneEvidence('Reply:\n[done-evidence]\nx'));
check('the marker is case-sensitive', !startsWithDoneEvidence('[Done-Evidence] x'));
check('an empty body is not evidence', !startsWithDoneEvidence(''));

// --- the move, with fakes ---------------------------------------------------
const harness = (hasInReview) => {
  const log = { updates: [], events: [], warns: [] };
  const deps = {
    q1: async () => (hasInReview ? { id: 'status-in-review' } : null),
    q: async (sql, params) => { log.updates.push({ sql, params }); },
    logEvent: async (e) => { log.events.push(e); },
    warn: (code, msg) => { log.warns.push({ code, msg }); },
  };
  return { deps, log };
};
const ticket = { id: 't1', key: 'SQ-1' };
const cur = (name, category = 'todo') => ({ name, category, project_id: 'p1' });
const run = (h, current) => moveToInReview(h.deps, ticket, current, 'done-evidence posted',
  { by: 'done-evidence-comment', comment_id: 'c9' }, 'actor1');

{
  const h = harness(true);
  const r = await run(h, cur('Open'));
  check('evidence on Open moves it to In Review', r === 'moved' && h.log.updates.length === 1
    && h.log.updates[0].params[1] === 'status-in-review');
  const e = h.log.events[0];
  check('it logs issue.transitioned with from, to, why and the comment id',
    h.log.events.length === 1 && e.kind === 'issue.transitioned' && e.from_value === 'Open'
    && e.to_value === IN_REVIEW_STATUS && e.payload.why === 'done-evidence posted'
    && e.payload.comment_id === 'c9' && e.actor_id === 'actor1');
  check('the update touches the status only, never the claim or a resolution',
    /set status_id = \$2, updated_at = now\(\)/.test(h.log.updates[0].sql)
    && !/claim|resolution|resolved_at/.test(h.log.updates[0].sql));
}
{
  const h = harness(true);
  const r = await run(h, cur('In Review', 'in_progress'));
  check('on In Review it stays', r === 'already' && h.log.updates.length === 0 && h.log.events.length === 0);
}
{
  const h = harness(true);
  const r = await run(h, cur('Done', 'done'));
  check('on Done it stays', r === 'done' && h.log.updates.length === 0 && h.log.events.length === 0);
}
{
  const h = harness(true);
  const r = await run(h, cur('Blocked', 'in_progress'));
  check('a Blocked ticket still moves (a status write is not a claim)', r === 'moved');
}
{
  const h = harness(false);
  const r = await run(h, cur('Open'));
  check('a project without In Review is left alone and warned, without throwing',
    r === 'no_status' && h.log.updates.length === 0 && h.log.events.length === 0 && h.log.warns.length === 1);
}

// --- wiring: a refactor can drop these and every check above still passes ---
const route = src('src/app/api/v1/issues/[key]/comments/route.ts');
// The insert is model.ts's addComment since #443 (shared with dispatch).
const insertAt = route.indexOf('await addComment(');
const moveAt = route.indexOf('startsWithDoneEvidence(md)');
check('the comments POST moves on evidence, after the comment is inserted',
  insertAt > 0 && moveAt > insertAt && route.includes('moveToInReview('));
check('a failed move is caught and cannot fail the POST',
  /ticketToInReview\(issue, commentId, ctx\.actor\.id\)\.catch\(/.test(route));
check('the POST still returns 201 after the move', /return json\(\{ comment, echoed[^)]*201\)/.test(route));
check('the OpenAPI description mentions the move',
  src('src/app/api/v1/openapi.json/route.ts').includes('`[done-evidence]` moves its ticket to In Review'));

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall checks passed');
