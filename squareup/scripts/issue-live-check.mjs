#!/usr/bin/env node
/**
 * What an open ticket page does when the ticket moves under it (SQ-79).
 *
 * The bug this closes was total silence: /t/{key} rendered once and never
 * again, so a claim, a comment or a status change landed nowhere and the reader
 * had no way to tell a quiet ticket from a dead page. Nothing errored, so
 * nothing caught it.
 *
 * The fix has the same property, three times over, which is why the decision is
 * asserted here rather than eyeballed in a browser:
 *
 *   - Acting twice on one cursor redraws in a loop. EventSource reconnects by
 *     itself and replays from the `since` in its URL, so a repeat is the normal
 *     case after any blip, not an edge one.
 *   - Ignoring a cursor that is genuinely newer restores the frozen page, and
 *     looks exactly like a ticket nobody has touched.
 *   - Applying one while somebody is mid-edit remounts the form they are typing
 *     in and loses the text, which reads as a save that failed.
 *
 *   node --experimental-strip-types scripts/issue-live-check.mjs
 */
import { compareCursors, holdSettledBy, liveAction } from '../src/lib/issue-live.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const act = (since, seen, editing = false) => liveAction({ since, seen, editing });

// --- the page learns ------------------------------------------------------
check('a newer cursor redraws the page',
  act('11', '10') === 'apply',
  '(this is the whole ticket: the page never learned anything)');
check('a jump of many events still redraws once',
  act('99', '10') === 'apply');

// --- and does not redraw itself in a loop ---------------------------------
check('the cursor already acted on is ignored',
  act('10', '10') === 'ignore',
  '(a reconnect replays from the since in the URL)');
check('an older cursor is ignored',
  act('9', '10') === 'ignore');
check('a replay is ignored even while editing',
  act('10', '10', true) === 'ignore',
  '(otherwise a reconnect raises a prompt for something already on screen)');

// --- unsaved work is never overwritten to show an update ------------------
check('a change arriving mid-edit is held, not applied',
  act('11', '10', true) === 'hold',
  '(applying it remounts the form and takes the unsaved text with it)');
check('the same change applies once the edit is gone',
  act('11', '10', false) === 'apply');

// --- cursors are integers, not text ---------------------------------------
check('cursors compare as numbers, not strings',
  act('10', '9') === 'apply',
  "('10' sorts before '9' as text, which would freeze the page at the tenth event)");
check('9 is not newer than 10',
  act('9', '10') === 'ignore');
check('a cursor past 2^53 still compares exactly',
  compareCursors('9007199254740993', '9007199254740992') === 1,
  '(Number() cannot tell those two apart)');
check('equal cursors compare equal', compareCursors('42', '42') === 0);
check('a ticket nothing has touched starts at zero',
  act('1', '0') === 'apply' && act('0', '0') === 'ignore');

// --- a held change clears when the page catches up ------------------------
check('a render that includes the held change clears the hold',
  holdSettledBy('11', '11') === true,
  '(otherwise the prompt offers to show what is already on screen)');
check('a later render clears it too',
  holdSettledBy('12', '11') === true,
  '(the save that cleared the edit also brought the change down)');
check('a render that predates the held change does not clear it',
  holdSettledBy('10', '11') === false,
  '(clearing early is how a change gets held and then dropped)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
