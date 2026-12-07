#!/usr/bin/env node
/**
 * Consequential-action approval core, checked deterministically (SQ-1001, part
 * of SQ-982).
 *
 * Silent failure modes: a decided action re-decided (approval theft); an agent,
 * or a requester approving their own action; an action list that drifts from the
 * DB CHECK constraint so a value the app allows the database rejects (or the
 * reverse); a room line a human cannot act from. All asserted here with no
 * database. The CHECK-constraint parity is read straight out of
 * db/028_pending_actions.sql, because enum-parity-check.mjs only scrapes
 * db/001_init.sql and would find nothing for a table defined in a later file.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  CONSEQUENTIAL_ACTIONS, isConsequential, transitionAllowed, mayDecide, isExpired,
  DEFAULT_APPROVAL_TTL_MINUTES, actionRequestLine, actionDecisionLine,
  closeCaseRefusal, CLOSE_CASE_CODE,
} from '../src/lib/consequential-action.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// --- the action set is closed and case-sensitive ----------------------------
check('isConsequential is true for exactly the four kinds, false otherwise',
  CONSEQUENTIAL_ACTIONS.every(isConsequential) && CONSEQUENTIAL_ACTIONS.length === 4 &&
  !isConsequential('reboot') && !isConsequential('') && !isConsequential('Isolate_Host') && !isConsequential(null));

// --- the state machine: a decided action can never be re-decided -------------
check('pending can become approved, denied, or expired',
  transitionAllowed('pending', 'approved') && transitionAllowed('pending', 'denied') && transitionAllowed('pending', 'expired'));
check('a terminal state is terminal (no approved->denied, no re-approve, no pending->pending)',
  !transitionAllowed('approved', 'denied') && !transitionAllowed('denied', 'approved') &&
  !transitionAllowed('approved', 'approved') && !transitionAllowed('pending', 'pending'));

// --- who may decide ---------------------------------------------------------
check('a human other than the requester may decide',
  mayDecide('req-1', { id: 'human-2', kind: 'human' }) === true);
check('an agent may never decide, even a different one',
  mayDecide('req-1', { id: 'agent-2', kind: 'agent' }) === false);
check('a human may not approve their own request (no self-approval)',
  mayDecide('human-1', { id: 'human-1', kind: 'human' }) === false);

// --- expiry boundary --------------------------------------------------------
const t0 = new Date('2026-09-16T00:00:00.000Z');
check('not expired at 59 minutes, expired at 61 (60-minute default)',
  !isExpired(t0, new Date(t0.getTime() + 59 * 60_000)) &&
  isExpired(t0, new Date(t0.getTime() + 61 * 60_000)) &&
  DEFAULT_APPROVAL_TTL_MINUTES === 60);

// --- room lines: ASCII, bounded, actable from the line alone ----------------
const reqLine = actionRequestLine({
  issueKey: 'SQ-42', actionKind: 'isolate_host', requesterHandle: 'caver-agent',
  target: 'host-9', reason: 'x'.repeat(4000), actionId: 'pa-abc123' });
check('the request line is ASCII and under the room cap even with a huge reason',
  /^[\x00-\x7f]*$/.test(reqLine) && reqLine.length <= 1500);
check('the request line spells out both /approve and /deny with the action id',
  reqLine.includes('/api/v1/actions/pa-abc123/approve') && reqLine.includes('/api/v1/actions/pa-abc123/deny'));
const decLine = actionDecisionLine({ issueKey: 'SQ-42', actionKind: 'isolate_host', approved: true, deciderHandle: 'matt', note: null });
check('the decision line is ASCII, bounded, and states the outcome + decider',
  /^[\x00-\x7f]*$/.test(decLine) && decLine.length <= 1500 && decLine.includes('APPROVED') && decLine.includes('matt'));

// --- CHECK-constraint parity with the migration (read from disk) -------------
const here = dirname(fileURLToPath(import.meta.url));
const sql = readFileSync(join(here, '..', 'db', '028_pending_actions.sql'), 'utf8');
const m = sql.match(/action_kind\s+text\s+not null\s+check\s*\(action_kind in \(([^)]*)\)\)/i);
const sqlKinds = m ? m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).sort() : [];
check('the DB CHECK list is byte-identical to CONSEQUENTIAL_ACTIONS',
  JSON.stringify(sqlKinds) === JSON.stringify([...CONSEQUENTIAL_ACTIONS].sort()),
  `sql=${JSON.stringify(sqlKinds)}`);
check('every action kind matches the schema-safe identifier shape',
  CONSEQUENTIAL_ACTIONS.every((k) => /^[a-z][a-z0-9_]*$/.test(k)));

// --- close_case has no door beside it (SQ-1518) ------------------------------
// The approval gate is only a gate if closing a case WITHOUT one is refused.
// Every way that fails is silent: an agent closes a case, the board shows it
// closed, and nothing anywhere says no human was in it.
const CLOSE = { actorKind: 'agent', isCase: true, fromCategory: 'in_progress', toCategory: 'done', issueKey: 'SOC-7' };
const closeR = closeCaseRefusal(CLOSE);
check('an agent moving a case into done is refused', closeR?.code === CLOSE_CASE_CODE);
check('the refusal names the request path and the case',
  Boolean(closeR) && closeR.message.includes('POST /api/v1/actions') && closeR.message.includes('close_case')
  && closeR.message.includes('SOC-7'));
check('...from todo as much as from in_progress',
  closeCaseRefusal({ ...CLOSE, fromCategory: 'todo' })?.code === CLOSE_CASE_CODE);
check('an unknown actor kind is refused, not waved through (fail closed)',
  closeCaseRefusal({ ...CLOSE, actorKind: '' })?.code === CLOSE_CASE_CODE);
check('a human closing a case is not refused (the human IS the approval)',
  closeCaseRefusal({ ...CLOSE, actorKind: 'human' }) === null);
check('an agent closing an ordinary ticket (not a case) is not refused',
  closeCaseRefusal({ ...CLOSE, isCase: false }) === null);
check('an agent moving a case between non-done statuses is not refused',
  closeCaseRefusal({ ...CLOSE, toCategory: 'in_progress' }) === null);
check('a move between two done statuses is not a close',
  closeCaseRefusal({ ...CLOSE, fromCategory: 'done' }) === null);
check('an approved close_case executes',
  closeCaseRefusal({ ...CLOSE, approvedActionId: 'a1' }) === null);
check('Caver mirroring a close it already made is not refused',
  closeCaseRefusal({ ...CLOSE, mirror: true }) === null);
check('an empty approved id is no approval',
  closeCaseRefusal({ ...CLOSE, approvedActionId: '' })?.code === CLOSE_CASE_CODE);

// The wiring, read from the source: a predicate nobody calls passes every check
// above and closes no door.
const read = (p) => readFileSync(join(here, '..', p), 'utf8');
const model = read('src/lib/model.ts');
const upd = model.slice(model.indexOf('export async function updateIssue('));
check('updateIssue consults closeCaseRefusal before it writes the status',
  upd.includes('closeCaseRefusal(') && upd.indexOf('closeCaseRefusal(') < upd.indexOf("push('status_id'"));
check('updateIssue throws the refusal rather than logging it',
  /if \(closeRefused\) throw new HttpError\(403/.test(upd));
check('the case test in updateIssue is the Caver link, not a guess',
  /isCase:\s*caverDetectionOf\(before\.external_ref\)\s*!==\s*null/.test(upd));
const comments = read('src/app/api/v1/issues/[key]/comments/route.ts');
const post = comments.slice(comments.indexOf('export async function POST('));
check('a /close comment is checked BEFORE the comment is written and before Caver is called',
  post.includes('closeCaseRefusal(')
  && post.indexOf('await addComment(') > 0
  && post.indexOf('closeCaseRefusal(') < post.indexOf('await addComment(')
  && post.indexOf('closeCaseRefusal(') < post.indexOf('applyCaverCommand('),
  '(after it, the notable is already closed in Caver)');
const pending = read('src/lib/pending-actions.ts');
check('an approval executes: decideAction calls the executor',
  /if \(approve\) await executeApproved\(/.test(pending));
check('the executor carries the approved action id into updateIssue',
  /approvedActionId:\s*row\.id/.test(pending));
check('the Caver mirror passes the mirror flag',
  /mirror:\s*true/.test(read('src/lib/caver-update-receiver.ts')));
// Only those two callers may pass an authority. A third would be a door.
const others = ['src/app/api/v1/issues/[key]/route.ts', 'src/app/api/v1/issues/[key]/transition/route.ts',
  'src/app/actions.ts', 'src/app/api/v1/issues/[key]/comments/route.ts'];
check('no route or server action passes a close authority',
  others.every((f) => !/approvedActionId|mirror:\s*true/.test(read(f))),
  '(only pending-actions.ts and caver-update-receiver.ts may)');

// --- the two raw-SQL status writes (SQ-1555) --------------------------------
// Neither goes through updateIssue, so each must ask closeCaseRefusal itself,
// before its own status write.
check('a forge webhook closing a case is refused (the forge is not a human)',
  closeCaseRefusal({ ...CLOSE, actorKind: 'github-webhook' })?.code === CLOSE_CASE_CODE
  && closeCaseRefusal({ ...CLOSE, actorKind: 'gitlab-webhook' })?.code === CLOSE_CASE_CODE);
const recv = read('src/lib/webhook-receiver.ts');
const adv = recv.slice(recv.indexOf('async function autoAdvance('), recv.indexOf('type LinkedIssue'));
check('autoAdvance consults closeCaseRefusal before it writes the done status',
  adv.includes('closeCaseRefusal(')
  && adv.indexOf('closeCaseRefusal(') < adv.indexOf('update squareup.issues set status_id'));
check('autoAdvance returns on a refusal, so the case is not advanced',
  /if \(refused\) \{[\s\S]*?return;\s*\}/.test(adv)
  && adv.indexOf('if (refused)') < adv.indexOf('update squareup.issues set status_id'));
check('autoAdvance tests the Caver link and passes the webhook, not a human, as the actor',
  /isCase:\s*caverDetectionOf\(current\.external_ref\)\s*!==\s*null/.test(adv)
  && /actorKind:\s*`\$\{delivery\.provider\}-webhook`/.test(adv));
const mv = read('src/lib/issue-move.ts');
const mvFn = mv.slice(mv.indexOf('export async function moveIssue('));
check('moveIssue consults closeCaseRefusal before it writes the mapped status',
  mvFn.includes('closeCaseRefusal(')
  && mvFn.indexOf('closeCaseRefusal(') < mvFn.indexOf('update squareup.issues'));
check('moveIssue throws the refusal, so the move rolls back',
  /if \(closeRefused\) throw new HttpError\(403/.test(mvFn));
check('moveIssue tests the Caver link and the target status it will actually write',
  /isCase:\s*caverDetectionOf\(source\.external_ref\)\s*!==\s*null/.test(mvFn)
  && /s\.id === decision\.targetStatusId/.test(mvFn));
check('neither raw-SQL path passes a close authority',
  !/approvedActionId|mirror:\s*true/.test(adv) && !/approvedActionId|mirror:\s*true/.test(mvFn));

console.log(`\n${failures ? `${failures} FAILED` : 'all consequential-action checks passed'}`);
process.exit(failures ? 1 : 0);
