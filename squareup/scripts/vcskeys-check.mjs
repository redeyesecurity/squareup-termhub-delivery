#!/usr/bin/env node
/**
 * SquareUP key classification, checked deterministically (SQ-950).
 *
 * `classifyKeys` decides whether a PR is doing a ticket's work or merely
 * naming it, and, since SQ-950, whether merging it finishes the ticket. Both
 * are pure string work and neither had a single test: the SQ-875 half was
 * exercised only through a live webhook, and the closing half did not exist.
 *
 *   node --experimental-strip-types scripts/vcskeys-check.mjs
 */
import { classifyKeys } from '../src/lib/vcskeys.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const of = (parts, key) => classifyKeys(parts).find((m) => m.key === key);
const keys = (parts) => classifyKeys(parts).map((m) => m.key).join();

// --- extraction ------------------------------------------------------------
check('a key in the body is found', keys({ body: 'see SQ-14' }) === 'SQ-14');
check('a lower-case key in a branch is found and upper-cased',
  keys({ branch: 'feat/sq-14-thing' }) === 'SQ-14');
check('lower case in prose is NOT a key', keys({ body: 'we should fix-2 this' }) === '');
check('duplicates collapse', keys({ body: 'SQ-14 and SQ-14 again' }) === 'SQ-14');
check('several keys are all returned',
  keys({ body: 'part of SQ-14 and CAVER-237' }).split(',').sort().join() === 'CAVER-237,SQ-14');

// --- implemented vs mention (SQ-875) ----------------------------------------
check('a key in the title is the subject by position',
  of({ title: 'SQ-14: rework the gate' }, 'SQ-14').implemented === true);
check('a key in the branch is the subject by position',
  of({ branch: 'fix/sq-14-gate' }, 'SQ-14').implemented === true);
check('a marker in the body claims the key',
  of({ body: 'part of SQ-14' }, 'SQ-14').implemented === true);
check('the SquareUP: house prefix claims the key',
  of({ body: 'SquareUP: SQ-14' }, 'SQ-14').implemented === true);
check('THE SQ-875 CASE: a bare mention in the body does not claim',
  of({ body: 'this does not cover the SQ-237 shape' }, 'SQ-237').implemented === false);
check('a key only in a commit message with no marker is a mention',
  of({ commitMessage: 'tidy up around SQ-14' }, 'SQ-14').implemented === false);

// --- closes (SQ-950) --------------------------------------------------------
// The distinction that keeps a sliced epic open until the last slice lands.
check('THE BUG: "part of SQ-14" claims it and does NOT close it',
  of({ body: 'part of SQ-14' }, 'SQ-14').closes === false);
check('a closing keyword in the body closes',
  of({ body: 'fixes SQ-14' }, 'SQ-14').closes === true);
check('all three verbs close',
  ['closes SQ-14', 'fixed SQ-14', 'resolve SQ-14']
    .every((b) => of({ body: b }, 'SQ-14').closes === true));
check('a closing keyword in a commit message closes',
  of({ commitMessage: 'fixes SQ-14' }, 'SQ-14').closes === true);
check('POSITION ALONE DOES NOT CLOSE: a title key with no keyword',
  of({ title: 'SQ-14: rework the gate' }, 'SQ-14').closes === false);
check('a closing keyword IN the title closes',
  of({ title: 'rework the gate, fixes SQ-14' }, 'SQ-14').closes === true);
check('a branch names the work but does not finish it',
  of({ branch: 'feat/sq-14-thing' }, 'SQ-14').closes === false);
check('the SquareUP: prefix claims but does not close',
  of({ body: 'SquareUP: SQ-14' }, 'SQ-14').closes === false);
check('"implements SQ-14" is work, not completion',
  of({ body: 'implements SQ-14' }, 'SQ-14').closes === false);
check('a bare mention closes nothing',
  of({ body: 'this does not cover the SQ-237 shape' }, 'SQ-237').closes === false);

// --- invariants -------------------------------------------------------------
check('INVARIANT: closes never reported without implemented',
  classifyKeys({
    title: 'SQ-1: a thing', body: 'part of SQ-2. fixes SQ-3. mentions SQ-4. delivers SQ-7.',
    branch: 'feat/sq-5-x', commitMessage: 'resolves SQ-6',
  }).every((m) => (m.closes ? m.implemented : true)));
check('a mention-only key cannot close even with a keyword elsewhere in the text',
  of({ body: 'fixes SQ-3. separately, the SQ-4 shape is untouched.' }, 'SQ-4').closes === false);
check('one keyword does not leak to a neighbouring key',
  of({ body: 'fixes SQ-3 then later part of SQ-9' }, 'SQ-9').closes === false);
check('a chained list closes past the first key',
  of({ body: 'fixes #63 / SQ-232' }, 'SQ-232').closes === true);

// Branch keys anchor to a path segment (#374). `pin/iceberg-go-redeye-30` read
// as REDEYE-30 because `\b` is satisfied by the `-` before `redeye`.
check('#374: A KEY MID-SEGMENT IN A BRANCH IS NOT A KEY',
  keys({ branch: 'pin/iceberg-go-redeye-30' }) === '');
check('#374: nor a version-like suffix after a known project word',
  keys({ branch: 'chore/bump-cc-3' }) === '' && keys({ branch: 'deps/lib-caver-2' }) === '');
check('#374: a key after / still counts', keys({ branch: 'worker/caver-2869-pm' }) === 'CAVER-2869');
check('#374: a key at the start followed by _ counts (it never matched under \\b)',
  keys({ branch: 'caver-2869_fix' }) === 'CAVER-2869');
check('#374: a key after _ counts', keys({ branch: 'fix_sq-14' }) === 'SQ-14');
check('#374: a bare key branch still counts', keys({ branch: 'sq-14' }) === 'SQ-14');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
