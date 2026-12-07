#!/usr/bin/env node
/**
 * SquareUP -> Caver sync, checked deterministically (#245, SQ-992 part of SQ-982).
 *
 * The planner is the whole mapping: which SquareUP write becomes which Caver
 * call, with which verdict, note, link and Idempotency-Key. A drift here is
 * silent in production (a Done that never closes the notable, a note lost, a
 * retry that double-writes because the key changed), so the mapping is pinned
 * with no database and no network, and the fail-closed gate is checked; the
 * runner itself (caver-sync.ts) is network and stays out of here.
 */
import { planCaverSync, dispositionFor, caverDetectionOf, caverRefFor, caverOpenUrl, caverSyncEnabled } from '../src/lib/caver-sync-plan.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const base = { issueKey: 'SOC-2', issueUrl: 'http://sq.local/t/SOC-2', externalRef: 'caver:n_9f2c', actorHandle: 'matt' };

console.log('ref parsing');
check('caver: prefix parses', caverDetectionOf('caver:n_9f2c') === 'n_9f2c');
check('round trip', caverDetectionOf(caverRefFor(' n_1 ')) === 'n_1');
check('other systems are not ours', caverDetectionOf('jira:SEC-1') === null && caverDetectionOf(null) === null && caverDetectionOf('') === null);
check('a slash in the id is refused', caverDetectionOf('caver:a/b') === null);

console.log('verdicts');
check('duplicate', dispositionFor('duplicate') === 'duplicate');
check('wontfix is a false positive', dispositionFor("Won't fix") === 'false_positive');
check('benign', dispositionFor('benign') === 'benign_positive');
check('fixed is a true positive', dispositionFor('fixed') === 'true_positive');
check('empty is a true positive', dispositionFor(null) === 'true_positive');

console.log('transitions');
let plan = planCaverSync({ kind: 'transition', ...base, toStatus: 'Done', toCategory: 'done', fromCategory: 'running', resolution: 'false_positive', version: 7 });
check('done is one PATCH on the notable', plan.length === 1 && plan[0].method === 'PATCH' && plan[0].path === '/api/slam/notables/n_9f2c');
check('done carries the verdict', plan[0]?.body.disposition === 'false_positive');
check('done carries a note naming case, status and actor', /SOC-2 moved to Done in SquareUP by matt/.test(String(plan[0]?.body.note)));
check('done links the case back', JSON.stringify(plan[0]?.body.external_ref) === JSON.stringify({ system: 'squareup', key: 'SOC-2', url: 'http://sq.local/t/SOC-2' }));
check('done stamps metadata', plan[0]?.body.metadata?.squareup_status === 'Done' && plan[0]?.body.metadata?.squareup_resolution === 'false_positive');
check('idempotency key is per case and version', plan[0]?.idempotencyKey === 'sq-SOC-2-status-7');
const again = planCaverSync({ kind: 'transition', ...base, toStatus: 'Done', toCategory: 'done', fromCategory: 'running', resolution: 'false_positive', version: 7 });
check('same write plans the same key (a retry replays)', again[0]?.idempotencyKey === plan[0]?.idempotencyKey && JSON.stringify(again) === JSON.stringify(plan));

plan = planCaverSync({ kind: 'transition', ...base, toStatus: 'In Progress', toCategory: 'running', fromCategory: 'done', resolution: null, version: 8 });
check('reopen sets the notable in_progress with a note', plan[0]?.body.status === 'in_progress' && /reopened/.test(String(plan[0]?.body.note)));
check('reopen sends no verdict', plan[0]?.body.disposition === undefined);

plan = planCaverSync({ kind: 'transition', ...base, toStatus: 'In Review', toCategory: 'running', fromCategory: 'running', resolution: null, version: 9 });
check('a sideways move updates metadata only, no note', plan.length === 1 && plan[0].body.note === undefined && plan[0].body.metadata?.squareup_status === 'In Review');

console.log('comments and assignment');
plan = planCaverSync({ kind: 'comment', ...base, commentId: 'c1', text: 'contained on WS-042 \u2014 done' });
check('comment posts a note', plan[0]?.method === 'POST' && plan[0]?.path === '/api/slam/notables/n_9f2c/notes');
check('note names the actor and case, ASCII only', plan[0]?.body.body === 'matt on SOC-2: contained on WS-042 done');
check('comment key is per comment', plan[0]?.idempotencyKey === 'sq-SOC-2-comment-c1');
plan = planCaverSync({ kind: 'assign', ...base, assigneeHandle: 'alice', version: 10 });
check('assign sets the owner', plan[0]?.body.owner === 'alice' && plan[0]?.idempotencyKey === 'sq-SOC-2-assign-10');
plan = planCaverSync({ kind: 'assign', ...base, assigneeHandle: null, version: 11 });
check('unassign clears the owner', plan[0]?.body.owner === '');

console.log('not ours');
check('a case with no caver ref plans nothing', planCaverSync({ kind: 'comment', ...base, externalRef: null, commentId: 'c2', text: 'x' }).length === 0);

console.log('open-in-caver deep link');
check('no url and no base is null', caverOpenUrl('caver:n_9f2c', null, null) === null);
check('a stored url wins over a base', caverOpenUrl('caver:n_9f2c', 'https://caver.example.com/n/n_9f2c', 'https://caver.local') === 'https://caver.example.com/n/n_9f2c');
check('a base builds the notables search url', caverOpenUrl('caver:n_9f2c', null, 'https://caver.local') === 'https://caver.local/ui/notables?notable=n_9f2c');
check('a base with a trailing slash is not doubled', caverOpenUrl('caver:n_9f2c', null, 'https://caver.local/') === 'https://caver.local/ui/notables?notable=n_9f2c');
check('a non-caver ref is null whatever else is set', caverOpenUrl('jira:SEC-1', 'https://caver.example.com/x', 'https://caver.local') === null);
check('no ref at all is null', caverOpenUrl(null, 'https://caver.example.com/x', 'https://caver.local') === null);

console.log('runner gate');
delete process.env.SQUAREUP_CAVER_SYNC_ENABLED; delete process.env.SQUAREUP_CAVER_API_URL; delete process.env.SQUAREUP_CAVER_API_KEY;
check('inert with no envs', !caverSyncEnabled());
process.env.SQUAREUP_CAVER_API_URL = 'https://caver.local'; process.env.SQUAREUP_CAVER_API_KEY = 'k';
check('still inert without the enable flag', !caverSyncEnabled());
process.env.SQUAREUP_CAVER_SYNC_ENABLED = '1';
check('all three set enables', caverSyncEnabled());

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
