#!/usr/bin/env node
/**
 * Transitive PR to ticket linkage, checked deterministically (SQ-371).
 *
 * The half that decides WHICH ticket a PR belongs to is pure: reference
 * extraction and the anchored body pattern. Both are easy to get subtly wrong in
 * ways no smoke test would catch, the prefix collision most of all, so they are
 * exercised here directly rather than through a live webhook.
 *
 *   node --experimental-strip-types scripts/vcs-refs-check.mjs
 */
import { extractRefs, mirrorBodyPattern, refFromBranch, reEscape } from '../src/lib/vcs-refs.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const OWN = 'redeyesecurity/caver-go';
const refs = (t, own = OWN) => extractRefs(t, own).map((r) => r.ref);

// --- extraction ------------------------------------------------------------
check('a bare number belongs to the PR own repo',
  refs('part of #3346').join() === 'redeyesecurity/caver-go#3346');
check('closing keywords need no rule of their own',
  refs('fixes #12 and closes #13').join() === 'redeyesecurity/caver-go#12,redeyesecurity/caver-go#13');
check('an explicit owner/repo wins over the own repo',
  refs('see redeyesecurity/caver-collector#1503').join() === 'redeyesecurity/caver-collector#1503');
check('a qualified reference is not also read as a bare one',
  refs('redeyesecurity/caver-collector#1503').length === 1);
check('GH-1234 is understood', refs('GH-1234').join() === 'redeyesecurity/caver-go#1234');
check('duplicates collapse and order is kept',
  refs('#7 then #9 then #7').join() === 'redeyesecurity/caver-go#7,redeyesecurity/caver-go#9');
check('a bare hash inside a URL fragment is not a reference',
  refs('https://example.com/x#3346').length === 0, `(${refs('https://example.com/x#3346').join() || 'none'})`);
check('no repo means no references', refs('#1', '').length === 0);
check('a markdown heading is not a reference', refs('# 3346 things').length === 0);
check('a real GitHub URL still resolves, host and all',
  refs('https://github.com/redeyesecurity/caver-collector#1503').join() === 'redeyesecurity/caver-collector#1503');

// --- implemented vs mention (SQ-875) ----------------------------------------
const impl = (t, own = OWN) => extractRefs(t, own).map((r) => r.implemented);
check('a closing keyword marks the reference implemented',
  impl('part of #3346').join() === 'true');
check('closes and fixes both count', impl('fixes #12 and closes #13').join() === 'true,true');
check('a bare mention with no marker is not implemented',
  impl('this does not cover the #3346 shape').join() === 'false');
check('CONTEXT ONLY: "Related: redeyesecurity/caver-go#3082" is not implemented',
  extractRefs('Related: redeyesecurity/caver-go#3082', OWN)[0].implemented === false);
check('a chained list stays implemented past the first number',
  impl('fixes #63, #64 and #65').join() === 'true,true,true');
check('the same number seen twice is implemented if either occurrence is',
  extractRefs('mentions #3346 in passing. fixes #3346 for real.', OWN)[0].implemented === true);

// --- branch fallback -------------------------------------------------------
check('a branch carries its issue number',
  refFromBranch('fix/3313-gate-parity-findings', OWN).map((r) => r.ref).join() === 'redeyesecurity/caver-go#3313');
check('feat branches too',
  refFromBranch('feat/2799-input-token-substitution', OWN).map((r) => r.ref).join() === 'redeyesecurity/caver-go#2799');
check('a branch with no number yields nothing',
  refFromBranch('fix/gate-parity', OWN).length === 0);
check('a branch reference is always implemented, the way a branch key is',
  refFromBranch('fix/3313-gate-parity-findings', OWN)[0].implemented === true);

// --- the body pattern, and the collision it exists to prevent ---------------
// Postgres ARE and JS differ on \M, so translate it the same way the engine
// reads it, "not followed by another word character", and run the real pattern.
const asJs = (p) => new RegExp(p.replace(/\\M/g, '(?![0-9A-Za-z_])').replace(/\[\[:space:\]\]/g, '\\s'), 'i');
const patternFor = (own, n) => asJs(mirrorBodyPattern(extractRefs(`#${n}`, own)[0]));

const p33 = patternFor(OWN, 33);
const p3346 = patternFor(OWN, 3346);
check('the pattern matches the mirror it is for',
  p3346.test('Mirror of caver-go#3346. ci-docs.yml reports the'));
check('PREFIX COLLISION: #33 does not match caver-go#3346',
  !p33.test('Mirrors caver-go#3346. Brought over for the migration'), '(the bug a bare LIKE would have)');
check('#33 still matches its own mirror', p33.test('Mirrors caver-go#33.'));
check('both live phrasings work: "Mirror of" and "Mirrors"',
  p3346.test('Mirror of caver-go#3346') && p3346.test('Mirrors caver-go#3346'));
check('the CC convention works: a full owner/repo after a GitHub: label',
  patternFor('redeyesecurity/caver-collector', 1503)
    .test('GitHub: redeyesecurity/caver-collector#1503  Needs a human decision'));
check('the short form works under the same label',
  patternFor('redeyesecurity/caver-collector', 1503).test('GitHub: caver-collector#1503'));
check('an UNLABELLED mention does not link (CC-8 says "Related: caver-go#3082")',
  !patternFor(OWN, 3082).test('DESIGN CHOICE rather than deferred work. Related: caver-go#3082.'),
  '(a mention is not a mirror)');
check('a different repo with the same number does not match',
  !p3346.test('Mirrors caver-collector#3346'));
check('regex metacharacters in a repo name are escaped, not interpreted',
  reEscape('caver-go.v2') === 'caver\\-go\\.v2' && !patternFor('o/caver-go', 1).test('Mirrors caverXgo#1'));

// --- closes vs merely claimed (SQ-950) --------------------------------------
// `implemented` says the PR is working the reference. `closes` says merging it
// finishes the reference. Conflating them closed CAVER-237 four times while
// caver-go#4037, which every one of those PRs said it was only "part of",
// stayed open on GitHub throughout.
const closes = (t, own = OWN) => extractRefs(t, own).map((r) => r.closes);

check('THE BUG: "part of #4037" claims the reference but does NOT close it',
  impl('part of #4037').join() === 'true' && closes('part of #4037').join() === 'false');
check('a real closing keyword closes', closes('fixes #12').join() === 'true');
check('all three GitHub verbs close, in every tense',
  closes('closes #1 and fixed #2 and resolve #3').join() === 'true,true,true');
check('"implements #7" is work, not completion',
  impl('implements #7').join() === 'true' && closes('implements #7').join() === 'false');
check('a bare mention closes nothing',
  closes('this does not cover the #3346 shape').join() === 'false');
check('a chained list closes past the first number',
  closes('fixes #63, #64 and #65').join() === 'true,true,true');
check('"part of" then "fixes" on one number closes',
  extractRefs('part of #7. later, fixes #7.', OWN)[0].closes === true);
check('ORDER INDEPENDENT: "fixes" then "part of" still closes',
  extractRefs('fixes #7. later, part of #7.', OWN)[0].closes === true);
check('two claims and no closing keyword still does not close',
  extractRefs('part of #7. also part of #7.', OWN)[0].closes === false);
check('a qualified reference closes on its own keyword',
  extractRefs('fixes redeyesecurity/caver-collector#1503', OWN)[0].closes === true);
check('a qualified reference merely cited does not close',
  extractRefs('Related: redeyesecurity/caver-go#3082', OWN)[0].closes === false);
check('GH-1234 obeys the same split',
  extractRefs('part of GH-1234', OWN)[0].closes === false
  && extractRefs('fixes GH-1234', OWN)[0].closes === true);
check('closes implies implemented, never the reverse',
  extractRefs('fixes #1. part of #2. mentions #3.', OWN)
    .every((r) => (r.closes ? r.implemented : true))
  && extractRefs('part of #2', OWN)[0].implemented === true);
check('a branch names the work but does not finish it',
  refFromBranch('feat/4037-first-vendor', OWN)[0].implemented === true
  && refFromBranch('feat/4037-first-vendor', OWN)[0].closes === false);

// The verbatim body shape from the four merges that closed CAVER-237.
const REAL = 'Slice 1 of 4. part of #4037\n\nAdds the merged app manifest schema.';
check('REGRESSION caver-go#4040/#4045/#4049/#4060: the real body does not close',
  extractRefs(REAL, OWN)[0].ref === 'redeyesecurity/caver-go#4037'
  && extractRefs(REAL, OWN)[0].implemented === true
  && extractRefs(REAL, OWN)[0].closes === false);
// PR #4060 carried a closing keyword for a DIFFERENT issue in its title.
const MIXED = 'fix(apps): one app id carries one version across both trees; fixes #4050\n\npart of #4037';
check('a closing keyword for one issue does not leak to another in the same text',
  extractRefs(MIXED, OWN).find((r) => r.number === 4050).closes === true
  && extractRefs(MIXED, OWN).find((r) => r.number === 4037).closes === false);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
