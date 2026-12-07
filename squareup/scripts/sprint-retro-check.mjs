#!/usr/bin/env node
/**
 * The numbers a sprint retrospective opens with, checked deterministically (#124).
 *
 * Every failure mode here is silent, which is why it is asserted case by case
 * rather than eyeballed on a page:
 *
 *   - Counting a carried item in both the sprint it left and the one it went to
 *     makes velocity climb every time work FAILS to finish, which is the
 *     opposite of what the number means.
 *   - Folding items added mid-sprint into the commitment makes a sprint that
 *     delivered read as one that under-delivered. Twenty-six points went into a
 *     running sprint at 07:15 on 2026-08-29, so this is a real shape.
 *   - Unpointed work completing contributes nothing to velocity by
 *     construction. That is correct and it is invisible, so the count of
 *     unestimated items is reported beside it.
 *   - An empty sprint has no completion rate. Reporting 0 percent reads as
 *     "held work, finished none" when the truth is "held nothing".
 *   - A retro nudge that fires the second a sprint closes, or keeps firing
 *     about a sprint from last month, trains a reader to skim the line.
 *   - The completion gate (#414) is only worth having if "n/a" does not pass
 *     it, the unfilled template does not pass it, and an agent cannot talk its
 *     way past it with an override flag.
 *
 *   node --experimental-strip-types scripts/sprint-retro-check.mjs
 */
import {
  RETRO_GRACE_HOURS, RETRO_MIN_CHARS, RETRO_OVERRIDE_MIN_REASON, RETRO_PROMPT, RETRO_WINDOW_DAYS,
  hasRetro, retroBody, retroGapVerdict, retroGate, retroStats, retroSubstance,
} from '../src/lib/sprint-retro.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** One ticket in a sprint, defaulting to committed, finished and untouched. */
const item = (key, over = {}) => ({
  key,
  title: `ticket ${key}`,
  points: 3,
  outcome: 'completed',
  addedAt: null,
  carriedTo: null,
  statusChanges: 1,
  idleHours: 0,
  ...over,
});

const carried = (key, over = {}) => item(key, { outcome: 'carried', ...over });

// --- committed versus completed --------------------------------------------
const plain = retroStats([
  item('SQ-1'), item('SQ-2'), item('SQ-3'),
  carried('SQ-4'), carried('SQ-5'),
]);
check('committed counts every item that was there at the start',
  plain.committed.items === 5 && plain.committed.points === 15,
  `(${plain.committed.items} items, ${plain.committed.points} points)`);
check('completed counts only what finished',
  plain.completed.items === 3 && plain.completed.points === 9,
  `(${plain.completed.items} items, ${plain.completed.points} points)`);
check('completed is not the same as committed',
  plain.completed.items !== plain.committed.items,
  '(a sprint that closed with work open must not read as a clean finish)');
check('completion rate is items completed over items held',
  plain.completionRate === 60, `(got ${plain.completionRate})`);

// --- carry-over is counted once --------------------------------------------
// The mistake this exists to catch: an item that did not finish is counted as
// carried AND left in the completed column, or counted once per destination it
// is listed under. Either way the sprint reports more work than it held.
const carryOver = retroStats([
  item('SQ-1'), item('SQ-2'),
  carried('SQ-3', { carriedTo: '2026-08-30' }),
  carried('SQ-4', { carriedTo: '2026-08-30' }),
  carried('SQ-5', { carriedTo: null }),
]);
check('carried and completed together account for every item exactly once',
  carryOver.carried.items + carryOver.completed.items === carryOver.total.items,
  `(${carryOver.carried.items} + ${carryOver.completed.items} = ${carryOver.total.items})`);
check('carried points and completed points sum to the total held',
  carryOver.carried.points + carryOver.completed.points === carryOver.total.points,
  `(${carryOver.carried.points} + ${carryOver.completed.points} = ${carryOver.total.points})`);
check('no item is counted as both completed and carried',
  carryOver.completed.items === 2 && carryOver.carried.items === 3,
  `(${carryOver.completed.items} completed, ${carryOver.carried.items} carried)`);
check('each carried item appears under exactly one destination',
  carryOver.carried.destinations.reduce((n, d) => n + d.items, 0) === carryOver.carried.items,
  `(destinations hold ${carryOver.carried.destinations.reduce((n, d) => n + d.items, 0)} of ${carryOver.carried.items})`);
check('the destinations are named, and the backlog is one of them',
  carryOver.carried.destinations.length === 2
    && carryOver.carried.destinations[0].to === '2026-08-30'
    && carryOver.carried.destinations[0].items === 2
    && carryOver.carried.destinations[1].to === null,
  `(${carryOver.carried.destinations.map((d) => `${d.to ?? 'backlog'}:${d.items}`).join(', ')})`);
check('velocity counts only what finished, never what carried',
  carryOver.velocity === 6, `(got ${carryOver.velocity}, and 15 would mean carry-over counted as delivered)`);

// A sprint whose backlog destination is literally named "backlog" must not
// merge with the real backlog: they are different places.
const namedBacklog = retroStats([
  carried('SQ-1', { carriedTo: 'backlog' }),
  carried('SQ-2', { carriedTo: null }),
]);
check('a sprint named "backlog" does not merge with the actual backlog',
  namedBacklog.carried.destinations.length === 2,
  `(${namedBacklog.carried.destinations.map((d) => `${d.to ?? 'null'}:${d.items}`).join(', ')})`);

// --- velocity with unpointed items -----------------------------------------
// Unestimated work completing adds nothing to velocity. That is arithmetic, not
// a bug, and it is invisible unless the count is reported alongside.
const mixed = retroStats([
  item('SQ-1', { points: 5 }),
  item('SQ-2', { points: null }),
  item('SQ-3', { points: null }),
  carried('SQ-4', { points: 8 }),
  carried('SQ-5', { points: null }),
]);
check('velocity ignores unestimated work rather than guessing at it',
  mixed.velocity === 5, `(got ${mixed.velocity})`);
check('unestimated items are counted so velocity is not read as all of the work',
  mixed.unpointed.items === 3 && mixed.unpointed.completed === 2,
  `(${mixed.unpointed.completed} of ${mixed.unpointed.items} unestimated finished)`);
check('the item count still sees every unestimated item',
  mixed.completed.items === 3 && mixed.total.items === 5,
  `(${mixed.completed.items} of ${mixed.total.items} items done on 5 points of velocity)`);

const allUnpointed = retroStats([item('SQ-1', { points: null }), item('SQ-2', { points: null })]);
check('a sprint with no estimates at all reports zero velocity, not a null',
  allUnpointed.velocity === 0 && allUnpointed.total.points === 0);
check('and it still reports that it finished everything',
  allUnpointed.completionRate === 100, `(got ${allUnpointed.completionRate})`);

// --- the empty sprint -------------------------------------------------------
const empty = retroStats([]);
check('an empty sprint counts nothing',
  empty.total.items === 0 && empty.completed.items === 0 && empty.carried.items === 0);
check('an empty sprint has no completion rate rather than zero percent',
  empty.completionRate === null,
  '(0 percent reads as "held work, finished none")');
check('an empty sprint has zero velocity and no destinations',
  empty.velocity === 0 && empty.carried.destinations.length === 0);
check('an empty sprint names no churn and nothing sitting',
  empty.churn.length === 0 && empty.longestIdle.length === 0);

// --- items added mid-sprint -------------------------------------------------
// 2026-08-29: 26 points went into a running sprint at 07:15. Counting them as
// part of the commitment makes a sprint that delivered look like one that
// under-delivered; dropping them makes the work vanish.
const added = retroStats([
  item('SQ-1', { points: 5 }),
  item('SQ-2', { points: 3 }),
  item('SQ-3', { points: 13, addedAt: '2026-08-29T07:15:00Z' }),
  item('SQ-4', { points: 8, addedAt: '2026-08-29T07:15:00Z' }),
  carried('SQ-5', { points: 5, addedAt: '2026-08-29T07:15:00Z', carriedTo: '2026-08-30' }),
]);
check('work pulled in after the start is not counted as committed',
  added.committed.items === 2 && added.committed.points === 8,
  `(${added.committed.items} items, ${added.committed.points} points)`);
check('work pulled in after the start is counted, not dropped',
  added.added.items === 3 && added.added.points === 26,
  `(${added.added.items} items, ${added.added.points} points, the 07:15 addition)`);
check('committed plus added is everything the sprint held',
  added.total.items === 5 && added.total.points === 34,
  `(${added.total.items} items, ${added.total.points} points)`);
check('velocity counts added work that finished, because it did finish',
  added.velocity === 29, `(got ${added.velocity})`);
check('completion rate is measured against everything held, not the commitment',
  added.completionRate === 80, `(got ${added.completionRate}, and 100 would mean the addition was ignored)`);

const allAdded = retroStats([
  item('SQ-1', { addedAt: '2026-08-29T07:15:00Z' }),
  carried('SQ-2', { addedAt: '2026-08-29T09:00:00Z' }),
]);
check('a sprint that started empty reports nothing committed and everything added',
  allAdded.committed.items === 0 && allAdded.added.items === 2,
  `(${allAdded.committed.items} committed, ${allAdded.added.items} added)`);

// --- what moved most and what sat -------------------------------------------
const noisy = retroStats([
  item('SQ-1', { statusChanges: 7 }),
  item('SQ-2', { statusChanges: 1 }),
  carried('SQ-3', { statusChanges: 4, idleHours: 30 }),
  carried('SQ-4', { statusChanges: 0, idleHours: 96 }),
]);
check('the item that moved most is named first',
  noisy.churn[0]?.key === 'SQ-1' && noisy.churn[0]?.statusChanges === 7,
  `(${noisy.churn.map((c) => `${c.key}:${c.statusChanges}`).join(', ')})`);
check('a ticket that moved once is not called churn',
  !noisy.churn.some((c) => c.key === 'SQ-2'),
  '(every ticket that got worked moved at least once)');
check('the longest sitting item is named first',
  noisy.longestIdle[0]?.key === 'SQ-4' && Math.round(noisy.longestIdle[0]?.idleHours) === 96,
  `(${noisy.longestIdle.map((c) => `${c.key}:${Math.round(c.idleHours)}h`).join(', ')})`);
check('a finished ticket is never listed as sitting',
  !noisy.longestIdle.some((c) => c.key === 'SQ-1' || c.key === 'SQ-2'),
  '(a ticket that finished on day one is idle and has nothing to answer for)');

// --- the written half -------------------------------------------------------
check('whitespace is not a retro', !hasRetro('   \n  '));
check('an empty string is not a retro', !hasRetro(''));
check('null is not a retro', !hasRetro(null));
check('text is a retro', hasRetro('shipped four, the CI runner died at 14:00'));
check('the prompt asks the three questions and nothing else',
  RETRO_PROMPT.split('\n').length === 3
    && /got done/i.test(RETRO_PROMPT)
    && /went wrong/i.test(RETRO_PROMPT)
    && /changes/i.test(RETRO_PROMPT),
  `(${RETRO_PROMPT.replace(/\n/g, ' ')})`);

// --- the nudge --------------------------------------------------------------
const gap = (over = {}) => retroGapVerdict({
  sprint: '2026-08-28', project: 'SQ',
  hoursSinceCompleted: 6, written: false, items: 12, ...over,
});

check('a sprint closed yesterday with no retro is raised',
  gap().kind === 'retro_missing', `(${gap().detail ?? ''})`);
check('a sprint that has a retro is never raised',
  gap({ written: true }).kind === 'none');
check('a sprint closed minutes ago is left alone',
  gap({ hoursSinceCompleted: 0.2 }).kind === 'none',
  `(the grace period is ${RETRO_GRACE_HOURS} hours, so closing then writing is not interrupted)`);
check('the grace period is a floor and not a window',
  gap({ hoursSinceCompleted: RETRO_GRACE_HOURS }).kind === 'retro_missing');
check('a sprint that held nothing is not worth a retro',
  gap({ items: 0 }).kind === 'none',
  '(an empty sprint has no lessons in it)');
check('a sprint closed longer ago than the window is history, not a chore',
  gap({ hoursSinceCompleted: RETRO_WINDOW_DAYS * 24 + 1 }).kind === 'none',
  `(the window is ${RETRO_WINDOW_DAYS} days)`);
check('a sprint at the far edge of the window is still raised',
  gap({ hoursSinceCompleted: RETRO_WINDOW_DAYS * 24 }).kind === 'retro_missing');
check('the line says how old it is and how much was in it',
  /6 hours/.test(gap().detail) && /12 items/.test(gap().detail),
  `(${gap().detail})`);
check('a single item reads as one item, not "1 items"',
  /\b1 item\b/.test(gap({ items: 1 }).detail), `(${gap({ items: 1 }).detail})`);
check('a sprint closed days ago reads in days',
  /\b3 days\b/.test(gap({ hoursSinceCompleted: 72 }).detail),
  `(${gap({ hoursSinceCompleted: 72 }).detail})`);


// --- the completion gate (#414) ---------------------------------------------
const REAL = [
  'What got done: we shipped the burndown chart and merged the claim reaper fix (SQ-11, SQ-480), and the',
  'nightly backup moved to the Mac launchd jobs, so every lane that depended on it kept running.',
  '',
  'What went wrong: two tickets slipped because the Doppler revocation broke secrets for a day, and the',
  'webhook outage on Tuesday meant reviews stalled for six hours before anybody noticed it.',
  '',
  'What changes: next sprint we add an alert on secret fetch failure and the PM checks the webhook queue',
  'each morning, so a stall is caught in an hour instead of half a day.',
].join('\n');

check('a real retro clears the substance check', retroSubstance(REAL).ok === true,
  `(${REAL.length} chars)`);

const gapsOf = (text) => { const v = retroSubstance(text); return v.ok ? [] : v.gaps; };
for (const p of ['n/a', 'N/A.', '  tbd ', 'none', 'TODO', 'nothing', '-']) {
  check(`placeholder ${JSON.stringify(p)} is refused as a placeholder`, gapsOf(p).includes('placeholder'));
}
check('no retro at all is refused', gapsOf(null).includes('placeholder') && gapsOf('').includes('placeholder'));
check('the unfilled template is a placeholder, not a retro',
  gapsOf(RETRO_PROMPT).includes('placeholder'), `(${JSON.stringify(retroBody(RETRO_PROMPT))})`);
check('the template lines do not count toward their own answer',
  !retroSubstance(`${RETRO_PROMPT}\n${'filler words here '.repeat(30)}`).ok);
check('a short honest retro is refused as too short',
  gapsOf('We shipped the chart. The deploy slipped. Next sprint we fix the deploy.').includes('too_short'));
check(`${RETRO_MIN_CHARS} characters of one word repeated is refused`,
  gapsOf('shipped wrong next '.repeat(40)).includes('too_short'));

const noWrong = [
  'What got done: we shipped the burndown chart and merged the claim reaper rework (SQ-11, SQ-480), and the',
  'nightly backup moved to the Mac launchd jobs, so every lane that depended on it kept running. The dashboard',
  'got a new colour scheme and the docs were reorganised into sections by audience, with a page per role.',
  'Next sprint we add an alert on secret fetches and the PM reads the webhook queue each morning, so that',
  'the review lane is watched by somebody every day of the week rather than whenever it is remembered.',
].join('\n');
check('a retro that never says what went wrong names that gap',
  gapsOf(noWrong).includes('went_wrong') && !gapsOf(noWrong).includes('shipped'), `(${gapsOf(noWrong)})`);
const refusal = retroSubstance('n/a');
check('a refusal says what is missing in words', !refusal.ok && /placeholder/.test(refusal.detail));

const human = { kind: 'human', is_admin: false };
const admin = { kind: 'human', is_admin: true };
const agent = { kind: 'agent', is_admin: true };
const reason = 'Sprint opened in error on 2026-11-05 and held nothing worth reviewing.';
check('the gate passes a real retro for anyone, agents included',
  retroGate({ retro: REAL, actor: agent, overrideReason: null }).kind === 'pass');
check('the gate refuses a placeholder with retro_required',
  retroGate({ retro: 'n/a', actor: human, overrideReason: null }).code === 'retro_required');
check('an agent override is refused, even from an admin agent',
  retroGate({ retro: 'n/a', actor: agent, overrideReason: reason }).kind === 'refuse'
  && /Agents cannot override/.test(retroGate({ retro: 'n/a', actor: agent, overrideReason: reason }).message));
check('a non-admin human override is refused',
  retroGate({ retro: null, actor: human, overrideReason: reason }).kind === 'refuse');
check(`an admin override needs a reason of ${RETRO_OVERRIDE_MIN_REASON}+ characters`,
  retroGate({ retro: null, actor: admin, overrideReason: 'because' }).kind === 'refuse');
const over = retroGate({ retro: null, actor: admin, overrideReason: `  ${reason}  ` });
check('a human admin override with a reason passes and carries the reason and gaps',
  over.kind === 'override' && over.reason === reason && over.gaps.includes('placeholder'));
check('an override is not needed and not recorded when the retro is real',
  retroGate({ retro: REAL, actor: admin, overrideReason: reason }).kind === 'pass');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
