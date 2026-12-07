#!/usr/bin/env node
/**
 * Gate-to-stage mapping, checked deterministically (#105).
 *
 * Every failure mode here is a silent one. A ticket parked in `Waiting: QA`
 * after QA already failed looks exactly like one genuinely queued for review,
 * which is how CAVER-66 read as stuck in QA for hours when nothing was coming.
 * The opposite mistake, clearing a stage while a gate is still running, hands
 * work back to an author who does not owe any yet. Neither raises an error
 * anywhere, so both are asserted here.
 *
 *   node --experimental-strip-types scripts/gate-stage-check.mjs
 */
import { checkState, gateOutcome, isWaitingStage, STAGE_MERGE } from '../src/lib/gate-stage.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const qa = (conclusion, status = null) => ({ name: 'qa-review (advisory, self-hosted)', conclusion, status });
const sec = (conclusion, status = null) => ({ name: 'security (PR gate)', conclusion, status });
const build = (conclusion, status = null) => ({ name: 'build-test (linux-hosted)', conclusion, status });

// --- pending names a stage, failed clears one ------------------------------
const qaPending = gateOutcome([qa(null, 'in_progress'), sec('success')]);
check('a qa check still running puts the ticket in Waiting: QA',
  qaPending.kind === 'wait' && qaPending.stage === 'Waiting: QA');

const qaFailed = gateOutcome([qa('failure'), sec('success')]);
check('a qa check that FAILED does not name a Waiting stage',
  qaFailed.kind === 'clear',
  '(this is CAVER-66: qa-review already said no)');

check('the clear names the check and its conclusion, so the move is explainable',
  qaFailed.kind === 'clear' && qaFailed.check.includes('qa-review') && qaFailed.conclusion === 'failure');

check('a null conclusion with no status is pending, not failed',
  checkState(qa(null)) === 'pending');

check('a completed status with a failure conclusion is failed',
  checkState(qa('failure', 'completed')) === 'failed');

check('a queued status is pending even if a stale conclusion is recorded',
  checkState(qa('failure', 'queued')) === 'pending');

// --- gate order ------------------------------------------------------------
const secFailedQaPending = gateOutcome([sec('failure'), qa(null, 'in_progress')]);
check('a FAILED security gate beats a pending qa gate',
  secFailedQaPending.kind === 'clear' && secFailedQaPending.check.includes('security'));

const secPendingQaFailed = gateOutcome([sec(null, 'queued'), qa('failure')]);
check('a PENDING security gate outranks a failed qa gate',
  secPendingQaFailed.kind === 'wait' && secPendingQaFailed.stage === 'Waiting: Security',
  '(security freezes the lane, so it still owes an answer)');

const bothPending = gateOutcome([sec(null, 'queued'), qa(null, 'queued')]);
check('two pending gates resolve to the more urgent one',
  bothPending.kind === 'wait' && bothPending.stage === 'Waiting: Security');

// --- all green -------------------------------------------------------------
const allGreen = gateOutcome([qa('success'), sec('success'), build('success')]);
check('every check green means Waiting: Merge',
  allGreen.kind === 'wait' && allGreen.stage === STAGE_MERGE);

// --- neutral and skipped ---------------------------------------------------
check('skipped is not a failure', checkState(qa('skipped')) === 'passing');
check('neutral is not a failure', checkState(qa('neutral')) === 'passing');

const skippedAlongsideGreen = gateOutcome([qa('skipped'), sec('success'), build('success')]);
check('a SKIPPED check does not block the all-green path to Merge',
  skippedAlongsideGreen.kind === 'wait' && skippedAlongsideGreen.stage === STAGE_MERGE,
  '(a path filter opting out is not a verdict)');

const neutralAlongsideGreen = gateOutcome([qa('neutral'), sec('success')]);
check('a NEUTRAL check does not block the all-green path to Merge',
  neutralAlongsideGreen.kind === 'wait' && neutralAlongsideGreen.stage === STAGE_MERGE);

// --- conclusions that will never answer ------------------------------------
check('cancelled counts as failed, because nothing will answer for this commit',
  checkState(qa('cancelled')) === 'failed');
check('stale counts as failed for the same reason',
  checkState(qa('stale')) === 'failed');
check('timed_out counts as failed', checkState(qa('timed_out')) === 'failed');
check('action_required counts as failed', checkState(qa('action_required')) === 'failed');

check('an UNRECOGNISED terminal conclusion fails closed rather than reading as green',
  checkState(qa('something_new_from_github')) === 'failed',
  '(otherwise a new conclusion walks tickets to Merge)');

// --- checks that name no gate ----------------------------------------------
const buildFailed = gateOutcome([qa('success'), sec('success'), build('failure')]);
check('a failure in a check that names no gate still clears the Waiting stage',
  buildFailed.kind === 'clear' && buildFailed.check.includes('build-test'),
  '(work is owed, so the ticket must not read as queued)');

const buildPending = gateOutcome([qa('success'), sec('success'), build(null, 'in_progress')]);
check('a non-gate check still running decides nothing, the ticket stays put',
  buildPending.kind === 'none');

check('no checks at all decides nothing', gateOutcome([]).kind === 'none');

// --- the guard that makes a redelivery idempotent --------------------------
check('Waiting: QA is recognised as a waiting stage', isWaitingStage('Waiting: QA') === true);
check('Waiting: Security is recognised', isWaitingStage('Waiting: Security') === true);
check('Waiting: Merge is recognised', isWaitingStage('Waiting: Merge') === true);
check('In Progress is NOT a waiting stage',
  isWaitingStage('In Progress') === false,
  '(so a redelivered failure for the same sha is a no-op)');
check('In Review is NOT a waiting stage',
  isWaitingStage('In Review') === false,
  '(a ticket somebody already moved on is left alone)');
check('a missing status name is not a waiting stage', isWaitingStage(null) === false);
check('the stage match ignores case and surrounding space',
  isWaitingStage('  waiting: qa  ') === true);

// A redelivery is the same input twice. The pure decision is stable, and the
// caller turns the second one into a no-op via isWaitingStage.
const first = gateOutcome([qa('failure'), sec('success')]);
const second = gateOutcome([qa('failure'), sec('success')]);
check('the same failed commit resolves the same way twice',
  first.kind === second.kind && first.check === second.check);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
