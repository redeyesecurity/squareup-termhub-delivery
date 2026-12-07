#!/usr/bin/env node
/**
 * The label list a PATCH may set, validated deterministically (SQ-1588, #391).
 *
 *   node --experimental-strip-types scripts/labels-check.mjs
 */
import { MAX_LABELS, MAX_LABEL_LENGTH, normalizeLabels } from '../src/lib/labels.ts';
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
let v = normalizeLabels(['deferred:later', ' goal:caver ']);
check('a plain list is accepted and trimmed', v.ok && v.labels.join(',') === 'deferred:later,goal:caver', JSON.stringify(v));
v = normalizeLabels(['Security', 'security', 'SECURITY']);
check('duplicates are collapsed case-insensitively, first spelling kept', v.ok && v.labels.join(',') === 'Security', JSON.stringify(v));
v = normalizeLabels([]);
check('an empty list is accepted (it clears the labels)', v.ok && v.labels.length === 0, JSON.stringify(v));
check('a non-array is refused', !normalizeLabels('deferred:later').ok && !normalizeLabels(null).ok && !normalizeLabels({ a: 1 }).ok);
check('a non-string member is refused', !normalizeLabels(['ok', 5]).ok && !normalizeLabels([null]).ok);
check('an empty or blank name is refused', !normalizeLabels(['']).ok && !normalizeLabels(['   ']).ok);
check('a name over the length cap is refused', !normalizeLabels(['x'.repeat(MAX_LABEL_LENGTH + 1)]).ok && normalizeLabels(['x'.repeat(MAX_LABEL_LENGTH)]).ok);
check('a name with a line break or tab is refused', !normalizeLabels(['a\nb']).ok && !normalizeLabels(['a\tb']).ok);
check('more than the cap is refused, the cap itself accepted',
  !normalizeLabels(Array.from({ length: MAX_LABELS + 1 }, (_, i) => `l${i}`)).ok && normalizeLabels(Array.from({ length: MAX_LABELS }, (_, i) => `l${i}`)).ok);
check('duplicates do not count toward the cap', normalizeLabels(Array.from({ length: MAX_LABELS + 5 }, () => 'same')).ok);
if (failures) { console.log(`labels: ${failures} check(s) failed`); process.exit(1); }
console.log('labels: all checks passed');
