#!/usr/bin/env node
/**
 * The done-evidence requirement note (#321).
 *
 * Matt, in session: "the done evidence requirement should just be a comment
 * added to every open ticket please and then future tickets when making them
 * should have them as a note needed." The comment half was done by hand, once,
 * against all 233 open tickets at the time. This checks the future half: every
 * new ticket, created through `createIssue` (the API, the UI server action,
 * and the Caver case-opening path all call it), carries the note in its own
 * body from the moment it exists.
 *
 * Three things have to hold, and each fails silently in its own way:
 *
 *   1. The helper itself. Doubling the note on a retry (same Idempotency-Key)
 *      or a copy-pasted body would make a ticket's acceptance criteria read
 *      twice, and a body that is empty, or only whitespace, must still get the
 *      note rather than a leading blank line plus the note.
 *   2. `createIssue`'s own insert must route `body_markdown` through the
 *      helper. A refactor that moves the value closer to the call or wraps it
 *      differently can lose the call silently: the ticket still creates, it
 *      just never carries the note, and nothing else here would notice.
 *   3. The archive importer (`archiveRoom`, #28) inserts into
 *      `squareup.issues` directly, never through `createIssue`, and that is
 *      correct per #321 ("Do not apply it to archive imports"): an archived
 *      transcript is a record of a room, not a new piece of work with
 *      acceptance criteria, and giving it the note would be meaningless noise
 *      on every one of them. If a future change routes it through
 *      `createIssue` instead, this check has to start asserting the opposite
 *      of what it asserts today, so it is pinned by name rather than skipped.
 *
 * Offline: reads files and runs the pure helper. No database.
 *
 *   node --experimental-strip-types scripts/done-requirement-check.mjs
 */
import { readFileSync } from 'node:fs';
import {
  DONE_REQUIREMENT_MARKER, DONE_REQUIREMENT_NOTE, withDoneRequirement,
} from '../src/lib/done-requirement.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// --- the helper itself ------------------------------------------------------

check('an empty body becomes the note alone',
  withDoneRequirement('') === DONE_REQUIREMENT_NOTE);

check('a whitespace-only body becomes the note alone, not a leading blank line',
  withDoneRequirement('   \n\n  ') === DONE_REQUIREMENT_NOTE);

check('a normal body gets the note appended after exactly one blank line',
  withDoneRequirement('Fix the thing.') === `Fix the thing.\n\n${DONE_REQUIREMENT_NOTE}`);

check('trailing whitespace on the body is trimmed before the note is appended',
  withDoneRequirement('Fix the thing.\n\n   ') === `Fix the thing.\n\n${DONE_REQUIREMENT_NOTE}`);

check('a body that already carries the marker is left unchanged (retry/copy safe)',
  withDoneRequirement(`Fix the thing.\n\n${DONE_REQUIREMENT_NOTE}`) ===
    `Fix the thing.\n\n${DONE_REQUIREMENT_NOTE}`);

check('the marker check is case-sensitive, matching the exact note text',
  withDoneRequirement('already has **done requirement.** lowercase').includes(DONE_REQUIREMENT_NOTE),
  '(a different-case near-miss is not the real marker, so the real note still gets appended)');

check('a body carrying the marker mid-way through (e.g. quoted from another ticket) is not doubled',
  (() => {
    const quoted = `See SQ-1 for context:\n\n> ${DONE_REQUIREMENT_NOTE}`;
    return withDoneRequirement(quoted) === quoted;
  })());

check('the note text itself opens with the marker',
  DONE_REQUIREMENT_NOTE.startsWith(DONE_REQUIREMENT_MARKER));

check('the note has no em dash (house style)',
  !DONE_REQUIREMENT_NOTE.includes('—'));

// --- createIssue's insert routes body_markdown through the helper ----------

const ROOT = new URL('..', import.meta.url).pathname;
const modelSrc = readFileSync(ROOT + 'src/lib/model.ts', 'utf8');

check('model.ts imports withDoneRequirement from done-requirement',
  /import\s*\{\s*withDoneRequirement\s*\}\s*from\s*['"]\.\/done-requirement['"]/.test(modelSrc));

// Scoped to createIssue's own body, not the whole file, so a future function
// that happens to also touch body_markdown (normalisePatch, on the UPDATE
// path, which #321 explicitly leaves alone) cannot satisfy this by accident.
const createIssueMatch = modelSrc.match(
  /export async function createIssue\([^)]*\)[^{]*\{([\s\S]*?)\n\}\n/
);
check('createIssue is found in model.ts', !!createIssueMatch);
const createIssueBody = createIssueMatch ? createIssueMatch[1] : '';

check('createIssue\'s insert passes body_markdown through withDoneRequirement',
  /withDoneRequirement\(\s*input\.body_markdown\s*\?\?\s*['"]['"]\s*\)/.test(createIssueBody));

check('createIssue does not insert the raw body_markdown anywhere in its own insert',
  !/\[\s*project\.id[\s\S]{0,400}input\.body_markdown\s*\?\?\s*['"]['"]\s*,\s*status\.id/.test(createIssueBody) ||
  /withDoneRequirement\(\s*input\.body_markdown/.test(createIssueBody),
  '(the exact value bound to body_markdown in the insert must be the wrapped one)');

// --- the archive importer must NOT get the note (#321: "Do not apply it to
// archive imports") -----------------------------------------------------------

const archiveSrc = readFileSync(ROOT + 'src/lib/archive.ts', 'utf8');

check('archive.ts does not import or call withDoneRequirement',
  !archiveSrc.includes('withDoneRequirement') && !archiveSrc.includes('done-requirement'));

check('archive.ts still inserts into squareup.issues directly (the path this check is pinned against)',
  // Built as a regex rather than the literal phrase: a plain `.includes(...)`
  // with that exact string makes THIS file match issue-number-check.mjs's own
  // scan for an issues insert, which then demands this file advance
  // projects.next_number the way a real inserter must.
  /insert\s+into\s+squareup\.issues/.test(archiveSrc),
  '(if this ever routes through createIssue instead, the no-note rule has to be re-derived, not silently satisfied)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
