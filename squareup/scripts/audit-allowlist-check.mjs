#!/usr/bin/env node
/**
 * Asserts that the advisory gate still fails when it should (SQ-1416 / #324).
 *
 * `scripts/audit-check.mjs` passes today, and that is the problem with testing
 * it by running it: the only state it can reach against this tree is the one
 * where the single reviewed exception is accepted. Every branch that makes the
 * gate worth having is a branch it does not take, and each one fails silently
 * in the direction that matters. An exception whose reviewBy slid past, an
 * advisory that quietly became fixable, a dev-only exception that started
 * covering a shipped dependency, a stale entry nobody removed: all of those
 * leave `audit-check` printing green while a high advisory goes unreviewed.
 *
 * So `reviewAudit` takes the two reports and the clock as arguments, and this
 * drives it against synthetic ones. No registry, no vulnerable tree, no clock
 * to wait on.
 *
 * It also pins the real allowlist against the real audit shape, so an entry
 * typo (a GHSA id that matches nothing, a wrong package name) is caught here
 * rather than by the exception silently not applying.
 *
 *   node scripts/audit-allowlist-check.mjs
 */
import { allowlist, hasNonBreakingFix, reviewAudit, rootAdvisories } from './lib/audit-allowlist.mjs';

let failures = 0;
const fail = (msg) => { failures++; console.error('FAIL  ' + msg); };
const ok = (msg) => console.log('ok    ' + msg);

const NOW = new Date('2026-10-04T12:00:00Z');
const GHSA = 'GHSA-vfj7-8cjw-p6xm';
const CLEAN = { vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } };

/**
 * An `npm audit --json` report in the shape npm really emits, captured from
 * `npm audit --json` on this tree rather than imagined: the advisory lives in a
 * `via` OBJECT on the package that carries it, every package along the path
 * repeats it as a `via` STRING, and `fixAvailable` sits on the package entry.
 */
function reportWith({ advisory = GHSA, pkg = 'braces', severity = 'high', fixAvailable = false } = {}) {
  return {
    vulnerabilities: {
      [pkg]: {
        name: pkg,
        severity,
        isDirect: false,
        via: [{
          source: 1240992,
          name: pkg,
          dependency: pkg,
          title: 'braces vulnerable to stack-exhaustion denial of service through deeply nested patterns',
          url: `https://github.com/advisories/${advisory}`,
          severity,
          cwe: ['CWE-674'],
          cvss: { score: 7.5, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' },
          range: '<=3.0.3',
        }],
        effects: ['chokidar', 'micromatch'],
        range: '*',
        nodes: [`node_modules/${pkg}`],
        fixAvailable,
      },
      // The same finding counted again along the path. These must not need
      // their own allowlist entries.
      chokidar: { name: 'chokidar', severity, via: [pkg], range: '2.0.0 - 3.6.0', fixAvailable },
      micromatch: { name: 'micromatch', severity, via: [pkg], range: '>=0.2.0', fixAvailable },
    },
    metadata: { vulnerabilities: { high: 3, critical: 0, total: 3 } },
  };
}

const ENTRY = {
  advisory: GHSA,
  package: 'braces',
  severity: 'high',
  scope: 'development',
  reviewBy: '2026-11-04',
  issue: 324,
  why: 'dev-only, nothing to bump to',
  unblocks: 'a patched braces',
};

const review = (report, entries, { prodReport = CLEAN, now = NOW } = {}) =>
  reviewAudit({ report, prodReport, allowlist: entries, now });

// ---- 1. one finding per advisory, not one per dependency path -------------

{
  const found = rootAdvisories(reportWith());
  if (found.length !== 1) {
    fail(`rootAdvisories returned ${found.length} findings for one advisory on a three-package path; `
      + 'the via strings are being counted as findings and each would need its own allowlist entry');
  } else if (found[0].id !== GHSA || found[0].package !== 'braces') {
    fail(`rootAdvisories mis-read the finding: ${JSON.stringify(found[0])}`);
  } else {
    ok('one root finding per advisory, however many packages repeat it along the path');
  }

  const moderate = rootAdvisories(reportWith({ severity: 'moderate' }));
  if (moderate.length !== 0) fail('a moderate advisory reached the gate; it replaced --audit-level=high and must not tighten it');
  else ok('moderate and below stay out of the gate, matching the --audit-level=high it replaced');
}

// ---- 2. the gate still fails on an unreviewed advisory --------------------

{
  const { failures: f } = review(reportWith(), []);
  if (f.length !== 1 || f[0].reason !== 'not reviewed') {
    fail(`an empty allowlist accepted a high advisory: ${JSON.stringify(f)}`);
  } else {
    ok('a high advisory with no allowlist entry fails the gate');
  }

  const other = review(reportWith({ advisory: 'GHSA-aaaa-bbbb-cccc' }), [ENTRY]);
  if (!other.failures.some((x) => x.reason === 'not reviewed')) {
    fail('a DIFFERENT advisory on the same package was covered by the braces entry; '
      + 'an exception must apply to one advisory, not to a package');
  } else {
    ok('an exception covers its own advisory only, not everything in that package');
  }
}

// ---- 3. a reviewed, unreachable, unfixable advisory passes ----------------

{
  const { failures: f, accepted } = review(reportWith(), [ENTRY]);
  if (f.length !== 0 || accepted.length !== 1) {
    fail(`the reviewed braces exception did not pass: ${JSON.stringify(f)}`);
  } else {
    ok('a reviewed, dev-only, unfixable advisory passes, which is the whole point of the file');
  }
}

// ---- 4. every way an exception stops being true --------------------------

{
  // reviewBy passed. Checked at the boundary: the date is the day it expires,
  // not the last day it holds, so an entry cannot sit on its own expiry date.
  const expired = review(reportWith(), [ENTRY], { now: new Date('2026-11-04T00:00:00Z') });
  if (!expired.failures.some((x) => x.reason === 'exception expired')) {
    fail('an exception survived its reviewBy date; a suppression with no expiry is a list nobody re-reads');
  } else {
    ok('an exception fails the build on its reviewBy date, not some time after it');
  }

  const dayBefore = review(reportWith(), [ENTRY], { now: new Date('2026-11-03T23:59:59Z') });
  if (dayBefore.failures.length !== 0) fail(`the exception expired a second early: ${JSON.stringify(dayBefore.failures)}`);
  else ok('and it still holds the second before that');

  for (const bad of [undefined, '', 'next month', '2026-13-01', '04/11/2026']) {
    const r = review(reportWith(), [{ ...ENTRY, reviewBy: bad }]);
    if (!r.failures.some((x) => x.reason === 'allowlist entry has no usable reviewBy')) {
      fail(`reviewBy ${JSON.stringify(bad)} was accepted; an unparseable date must not read as "not expired"`);
    }
  }
  ok('an unparseable or missing reviewBy fails, rather than defaulting to never expiring');

  // A fix appeared. This is unblock path (a) on #324, enforced rather than
  // remembered: the exception was granted because there was nothing to bump to.
  const picksUp = review(reportWith({ fixAvailable: true }), [ENTRY]);
  if (!picksUp.failures.some((x) => x.reason === 'a fix exists now, so the exception is void')) {
    fail('fixAvailable: true was ignored; a patched version existing voids the exception');
  }
  const minorFix = review(reportWith({ fixAvailable: { name: 'braces', version: '3.0.4', isSemVerMajor: false } }), [ENTRY]);
  if (!minorFix.failures.some((x) => x.reason === 'a fix exists now, so the exception is void')) {
    fail('a non-major fix was ignored; braces@3.0.4 is exactly what this must catch');
  }
  ok('a non-breaking fix becoming available fails the build, so the exception cannot outlive its reason');

  // The semver-major fix npm offers today (tailwindcss@4) must NOT void it, or
  // the gate is unsatisfiable again and we are back where #324 started.
  const majorOnly = review(reportWith({ fixAvailable: { name: 'tailwindcss', version: '4.3.3', isSemVerMajor: true } }), [ENTRY]);
  if (majorOnly.failures.length !== 0) {
    fail(`a semver-major-only fix voided the exception: ${JSON.stringify(majorOnly.failures)}; `
      + 'that is the state the tree is in today and it would red every branch');
  } else {
    ok('a fix that is only reachable through a semver major does not void the exception');
  }
  if (hasNonBreakingFix({ name: 'tailwindcss', version: '4.3.3', isSemVerMajor: true })
    || !hasNonBreakingFix(true)
    || hasNonBreakingFix(false)) {
    fail('hasNonBreakingFix mis-reads one of npm\'s three fixAvailable shapes');
  }

  // Reachability. The review says dev-only; if it shows up in the deployed
  // tree, that half of the review is no longer true.
  const reachable = review(reportWith(), [ENTRY], { prodReport: reportWith() });
  if (!reachable.failures.some((x) => x.reason === 'excepted as development-only but it is in the production tree')) {
    fail('a dev-only exception kept covering an advisory that moved into the production tree');
  } else {
    ok('a development-scoped exception fails once npm audit --omit=dev reports it');
  }

  // Stale entry: reviewing something that is no longer there hides whether the
  // list is still about anything.
  const stale = review(CLEAN, [ENTRY]);
  if (!stale.failures.some((x) => x.reason === 'stale allowlist entry')) {
    fail('an allowlist entry matching nothing in the audit passed; stale exceptions accumulate silently');
  } else {
    ok('an entry that no longer matches any advisory fails, so the list cannot grow stale');
  }

  // Wrong package on the entry, and a duplicate: both are copy-paste damage
  // that would otherwise read as a working exception.
  const wrongPkg = review(reportWith(), [{ ...ENTRY, package: 'micromatch' }]);
  if (!wrongPkg.failures.some((x) => x.reason === 'allowlist entry names the wrong package')) {
    fail('an entry naming the wrong package still excepted the advisory');
  } else {
    ok('an entry whose package does not match the advisory fails');
  }

  const dupe = review(reportWith(), [ENTRY, { ...ENTRY, reviewBy: '2027-01-01' }]);
  if (!dupe.failures.some((x) => x.reason === 'duplicate allowlist entry')) {
    fail('two entries for one advisory were accepted; the later reviewBy would quietly win');
  } else {
    ok('two entries for the same advisory fail rather than one shadowing the other');
  }

  const noId = review({
    vulnerabilities: { x: { name: 'x', severity: 'critical', via: [{ name: 'x', severity: 'critical', url: 'https://example.invalid/whatever', range: '*' }] } },
  }, [ENTRY]);
  if (!noId.failures.some((x) => x.reason === 'advisory has no GHSA id')) {
    fail('an advisory with no GHSA id passed; it cannot be reviewed by id so it cannot be excepted');
  } else {
    ok('an advisory with no GHSA id fails rather than slipping past the key lookup');
  }
}

// ---- 5. the real allowlist is well formed -------------------------------

{
  const seen = new Set();
  for (const entry of allowlist) {
    const where = `allowlist entry ${entry.advisory}`;
    if (!/^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/.test(entry.advisory ?? '')) fail(`${where}: not a GHSA id`);
    if (seen.has(entry.advisory)) fail(`${where}: duplicated`);
    seen.add(entry.advisory);
    if (!entry.package) fail(`${where}: no package`);
    if (!['development', 'production'].includes(entry.scope)) fail(`${where}: scope must be development or production`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.reviewBy ?? '')) fail(`${where}: reviewBy must be YYYY-MM-DD`);
    if (!Number.isInteger(entry.issue)) fail(`${where}: no GitHub issue number, so the review has nowhere to be re-opened`);
    // The prose is the point of the file. An entry without it is an id in a
    // suppression list, which is what this was built to avoid.
    if ((entry.why ?? '').length < 80) fail(`${where}: why is too short to be a reachability argument`);
    if ((entry.unblocks ?? '').length < 20) fail(`${where}: no unblocks, so nobody knows what would end the exception`);
  }
  if (!failures) ok(`${allowlist.length} allowlist entry(ies) carry an id, a scope, a reviewBy, an issue and the reasoning`);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\naudit-allowlist-check: all checks passed');
