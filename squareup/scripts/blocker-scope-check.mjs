#!/usr/bin/env node
/**
 * The blocker claim lock, checked deterministically (#118).
 *
 * Every way this can be wrong is a quiet way. A lock that misses an open
 * blocker is the drift it was built to stop: two agents work adjacent tickets
 * and the second one to merge arrives as a conflict a human resolves by hand,
 * which is exactly what SQ-352 and SQ-353 did. A lock that reads the direction
 * backwards refuses the blocker instead of the blocked work, and a board where
 * the blocker is unclaimable and the dependent ticket is open looks fine until
 * somebody tries to make progress. A lock that counts a finished blocker never
 * lets anything be claimed at all. None of the three surfaces as an error.
 *
 *   node --experimental-strip-types scripts/blocker-scope-check.mjs
 */
import {
  blockerScopeDecision,
  openBlockersFor,
  OVERRIDE_REASON_MIN,
} from '../src/lib/blocker-scope.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** `from` blocks `to`. Status is the from-side, the blocker's own state. */
const link = (from, to, category, extra = {}) => ({
  type: extra.type ?? 'blocks',
  fromKey: from,
  toKey: to,
  fromTitle: extra.title ?? `the ${from} work`,
  fromStatusName: extra.statusName ?? (category === 'done' ? 'Done' : 'In Progress'),
  fromStatusCategory: category,
});

const decide = (blockers, extra = {}) =>
  blockerScopeDecision({ blockers, isSecurity: false, ...extra });

const REASON = 'demo is tomorrow and the blocker is cosmetic';

// --- which links block ------------------------------------------------------
check('a ticket with no links at all has no blockers',
  openBlockersFor('SQ-1', []).length === 0);

const openOne = openBlockersFor('SQ-353', [link('SQ-352', 'SQ-353', 'in_progress')]);
check('an OPEN blocker is reported',
  openOne.length === 1 && openOne[0].key === 'SQ-352');

check('a DONE blocker is not reported',
  openBlockersFor('SQ-353', [link('SQ-352', 'SQ-353', 'done')]).length === 0,
  '(counting finished blockers would make everything permanently unclaimable)');

check('a todo blocker still counts as open',
  openBlockersFor('SQ-353', [link('SQ-352', 'SQ-353', 'todo')]).length === 1);

// --- direction, the one that fails silently ---------------------------------
//
// One row, read from both ends. `SQ-352 blocks SQ-353` must refuse SQ-353 and
// leave SQ-352 claimable, because SQ-352 is the work that has to happen first.
const oneRow = [link('SQ-352', 'SQ-353', 'in_progress')];
check('A blocks B: the BLOCKED ticket B sees the blocker',
  openBlockersFor('SQ-353', oneRow).length === 1);
check('A blocks B: the BLOCKING ticket A is NOT blocked by itself',
  openBlockersFor('SQ-352', oneRow).length === 0,
  '(inverting this refuses exactly the wrong ticket, and quietly)');

check('key matching is case-insensitive',
  openBlockersFor('sq-353', oneRow).length === 1);

// --- link types other than blocks -------------------------------------------
for (const type of ['relates', 'duplicates', 'causes']) {
  check(`a \`${type}\` link never blocks`,
    openBlockersFor('SQ-353', [link('SQ-352', 'SQ-353', 'in_progress', { type })]).length === 0);
}

check('a blocks link and a relates link together yield one blocker',
  openBlockersFor('SQ-353', [
    link('SQ-352', 'SQ-353', 'in_progress'),
    link('SQ-400', 'SQ-353', 'in_progress', { type: 'relates' }),
  ]).length === 1);

// --- several blockers, and the message --------------------------------------
const many = openBlockersFor('SQ-353', [
  link('SQ-352', 'SQ-353', 'in_progress', { title: 'kanban', statusName: 'In Review' }),
  link('SQ-77', 'SQ-353', 'todo', { title: 'the claim button', statusName: 'Open' }),
  link('SQ-99', 'SQ-353', 'done', { title: 'already landed' }),
]);
check('done blockers are filtered out of a mixed set',
  many.length === 2 && !many.some((b) => b.key === 'SQ-99'));

const refusedMany = decide(many);
check('a ticket with open blockers is refused',
  refusedMany.allowed === false && refusedMany.code === 'blocked_by_open_issue');

check('EVERY open blocker is named in the refusal',
  refusedMany.allowed === false
  && refusedMany.message.includes('SQ-352')
  && refusedMany.message.includes('SQ-77'),
  '(naming one of two sends the reader back for a second request)');

check('the refusal carries each blocker title and status',
  refusedMany.allowed === false
  && refusedMany.message.includes('kanban')
  && refusedMany.message.includes('In Review')
  && refusedMany.message.includes('Open'));

check('the refusal does not name a blocker that is already done',
  refusedMany.allowed === false && !refusedMany.message.includes('SQ-99'));

check('the count agrees with the number of blockers named',
  refusedMany.allowed === false && refusedMany.message.includes('blocked by 2 unresolved tickets'));

const refusedOne = decide([many[0]]);
check('a single blocker reads as singular',
  refusedOne.allowed === false && refusedOne.message.includes('blocked by 1 unresolved ticket'));

// --- allowed paths ----------------------------------------------------------
const clear = decide([]);
check('no open blockers means the claim proceeds',
  clear.allowed === true && clear.via === 'unblocked');

const overridden = decide(many, { override: true, overrideReason: REASON });
check('an override with a reason allows the claim',
  overridden.allowed === true && overridden.via === 'override' && overridden.reason === REASON);

const noReason = decide(many, { override: true });
check('an override with NO reason is refused',
  noReason.allowed === false && noReason.code === 'override_needs_reason',
  '(an unexplained override is the same as no lock)');

check('a too-short reason is refused',
  decide(many, { override: true, overrideReason: 'x'.repeat(OVERRIDE_REASON_MIN - 1) }).allowed === false);

check('a whitespace-only reason is refused',
  decide(many, { override: true, overrideReason: '        ' }).allowed === false,
  '(spaces are not a reason)');

// --- security outranks the lock ---------------------------------------------
const sec = decide(many, { isSecurity: true });
check('a SECURITY ticket is claimable with open blockers and no override',
  sec.allowed === true && sec.via === 'security',
  '(a lock that can delay a security fix is worse than the drift)');

check('security wins even when an override was also sent',
  decide(many, { isSecurity: true, override: true }).via === 'security');

// --- claiming security in prose is not the same as being security ----------
//
// The exemption is the FLAG, which comes from the title prefix or the label.
// Writing "security" in an override reason is a perfectly good override and is
// recorded as one; what it must not do is come back as via 'security', which is
// the silent path that leaves no event behind.
const claimedSecurity = decide(many, { override: true, overrideReason: 'security work, blocker is unrelated' });
check('asserting security in the reason is recorded as an override, not a security exemption',
  claimedSecurity.allowed === true && claimedSecurity.via === 'override',
  '(the silent path is the flag; prose gets you the recorded path)');

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
