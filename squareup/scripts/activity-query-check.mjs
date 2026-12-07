#!/usr/bin/env node
/**
 * The issue activity query, checked deterministically (#368).
 *
 *   node --experimental-strip-types scripts/activity-query-check.mjs
 */
import {
  ACTIVITY_DEFAULT_LIMIT, ACTIVITY_MAX_KINDS, ACTIVITY_MAX_LIMIT, parseActivityQuery,
} from '../src/lib/activity-query.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const parse = (qs) => parseActivityQuery(new URLSearchParams(qs));

const plain = parse('');
check('no query is the old behaviour: no filter, the newest 250',
  plain.ok && plain.kinds === null && plain.limit === ACTIVITY_DEFAULT_LIMIT && ACTIVITY_DEFAULT_LIMIT === 250);

const one = parse('kind=issue.sprint_changed');
check('one kind filters on that kind', one.ok && one.kinds.join() === 'issue.sprint_changed');

const many = parse('kind=issue.sprint_changed&kind=issue.transitioned,vcs.merged_off_default');
check('kinds may repeat AND be comma-separated',
  many.ok && many.kinds.join() === 'issue.sprint_changed,issue.transitioned,vcs.merged_off_default');
check('duplicates collapse', parse('kind=a.b,a.b&kind=a.b').kinds.join() === 'a.b');
check('empty pieces are ignored, not treated as a kind', parse('kind=,a.b,').kinds.join() === 'a.b');

const typo = parse('kind=issue.sprint_changed,Issue Sprint');
check('A MALFORMED KIND IS REFUSED, not silently dropped into an empty answer',
  !typo.ok && /Issue Sprint/.test(typo.message));
check('so is SQL-shaped input', !parse("kind=a';drop").ok);
check(`more than ${ACTIVITY_MAX_KINDS} kinds is refused`,
  !parse('kind=' + Array.from({ length: ACTIVITY_MAX_KINDS + 1 }, (_, i) => `k.n${i}`).join(',')).ok);

check('limit is honoured', parse('limit=40').limit === 40);
check(`limit clamps at ${ACTIVITY_MAX_LIMIT}`, parse('limit=50000').limit === ACTIVITY_MAX_LIMIT);
check('a zero, negative, fractional or non-numeric limit is refused',
  !parse('limit=0').ok && !parse('limit=-3').ok && !parse('limit=2.5').ok && !parse('limit=lots').ok);
check('an empty limit is the default', parse('limit=').limit === ACTIVITY_DEFAULT_LIMIT);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
