#!/usr/bin/env node
/**
 * The sprint-scope claim lock, checked deterministically (#103).
 *
 * This decides whether an agent may start work, so every failure mode is a
 * quiet one: a lock that lets a future-sprint ticket through is the drift it
 * was built to stop, and a lock that blocks a security fix is worse than the
 * drift. Neither shows up as an error anywhere, so they are asserted here.
 *
 *   node --experimental-strip-types scripts/sprint-scope-check.mjs
 */
import { claimScopeDecision, isSecurityIssue, OVERRIDE_REASON_MIN } from '../src/lib/sprint-scope.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** A claim attempt, defaulting to the ordinary case: not security, no override. */
const attempt = (sprintState, extra = {}) =>
  claimScopeDecision({ sprintState, sprintName: extra.sprintName ?? null, isSecurity: false, ...extra });

const REASON = 'hotfix for the demo box';

// --- every sprint state allows a claim; off-sprint is named, not refused ---
// SQ-1433: the lock refused every status write on a backlog ticket and
// quarantined the PM for closing duplicates. Matt: work and comment anywhere,
// prioritise the sprint only when working auto. Visibility is what remains.
const inSprint = attempt('active');
check('a ticket in the active sprint is an ordinary claim',
  inSprint.allowed === true && inSprint.via === 'in_sprint' && inSprint.note === undefined);

const future = attempt('future', { sprintName: 'SQ Sprint 2: cut the fleet over' });
check('a ticket in a FUTURE sprint is allowed and reported as off_sprint',
  future.allowed === true && future.via === 'off_sprint',
  '(it used to be refused with not_in_active_sprint)');

check('the note names the sprint and says it has not started',
  future.allowed === true
  && String(future.note).includes('SQ Sprint 2: cut the fleet over')
  && String(future.note).includes('queued'));

const completed = attempt('completed', { sprintName: '2026-08-27' });
check('a ticket in a COMPLETED sprint is allowed and reported as off_sprint',
  completed.allowed === true && completed.via === 'off_sprint');

const none = attempt(null);
check('a ticket in NO sprint is allowed and reported as off_sprint',
  none.allowed === true && none.via === 'off_sprint');

check('the no-sprint note says so rather than naming a sprint',
  none.allowed === true && String(none.note).includes('is not in any sprint'));

check('the note says the claim is recorded, so off-sprint work stays visible',
  none.allowed === true && String(none.note).includes('recorded'));

// --- a stated reason is kept ----------------------------------------------
const overridden = attempt(null, { override: true, overrideReason: REASON });
check('a reason of real length is recorded as an override claim',
  overridden.allowed === true && overridden.via === 'override' && overridden.reason === REASON);

const noReason = attempt(null, { override: true });
check('an override flag with NO reason is still allowed, as off_sprint',
  noReason.allowed === true && noReason.via === 'off_sprint' && noReason.reason === undefined,
  '(nothing is refused on sprint grounds any more)');

const thinReason = attempt(null, { override: true, overrideReason: 'x' });
check('a token reason counts as no reason',
  thinReason.allowed === true && thinReason.via === 'off_sprint',
  `(under ${OVERRIDE_REASON_MIN} characters)`);

const spaces = attempt(null, { override: true, overrideReason: '          ' });
check('whitespace is not a reason',
  spaces.allowed === true && spaces.via === 'off_sprint');

const reasonNoFlag = attempt('future', { overrideReason: REASON });
check('a reason is recorded even without the override flag',
  reasonNoFlag.allowed === true && reasonNoFlag.via === 'override' && reasonNoFlag.reason === REASON);

// --- security is never blocked ---------------------------------------------
const secNoSprint = claimScopeDecision({ sprintState: null, isSecurity: true });
check('a security ticket in NO sprint is claimable with no override',
  secNoSprint.allowed === true && secNoSprint.via === 'security',
  '(security freezes every lane and IS the work)');

const secFuture = claimScopeDecision({ sprintState: 'future', isSecurity: true });
check('a security ticket in a future sprint is claimable',
  secFuture.allowed === true && secFuture.via === 'security');

const secBeatsReason = claimScopeDecision({ sprintState: null, isSecurity: true, override: true });
check('security does not fall foul of the missing-reason rule',
  secBeatsReason.allowed === true && secBeatsReason.via === 'security');

// --- which tickets count as security ---------------------------------------
// The two conventions in live data are DISJOINT: 10 tickets carry a [sec] title
// prefix and none carry the label, 6 carry the label and none use the prefix.
// Honouring one signal only would silently block half of all security work.
check('a [sec] title prefix marks a security ticket',
  isSecurityIssue({ title: '[sec] stamp job interpolates head.ref into a run block' }) === true,
  '(CAVER-8, which carries no label)');

check('the [sec] prefix is matched case-insensitively and past a severity tag',
  isSecurityIssue({ title: '[SEC][HIGH] ci-docs answers to ci-gate’s name' }) === true);

check('a security LABEL marks a security ticket with no prefix',
  isSecurityIssue({ title: 'Any agent key can mint a new agent', labels: ['security'] }) === true,
  '(SQ-56, which carries no prefix)');

check('the label is matched case-insensitively and around whitespace',
  isSecurityIssue({ title: 'x', labels: ['  Security  '] }) === true);

check('an ordinary ticket is not security',
  isSecurityIssue({ title: 'Forecasting: burndown from the event stream', labels: ['forecasting'] }) === false);

check('the word security inside a title is not enough on its own',
  isSecurityIssue({ title: 'Document the security model for partners' }) === false,
  '(otherwise any mention would bypass the lock)');

check('[sec] later in the title does not count, the prefix is the convention',
  isSecurityIssue({ title: 'Rework the [sec] labelling convention' }) === false);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
