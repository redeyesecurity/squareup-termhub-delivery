#!/usr/bin/env node
/**
 * The dependency advisory gate (SQ-1416 / #324). Replaces the bare
 * `npm audit --audit-level=high` that ci.yml ran.
 *
 * Same job, two differences that matter.
 *
 *   1. A high or critical advisory that nobody has reviewed still fails the
 *      build, exactly as before. What no longer fails it is one that has been
 *      reviewed, found unreachable from the deployed app, and has no patched
 *      version to move to. `scripts/lib/audit-allowlist.mjs` holds those
 *      reviews and the conditions that end each one. See the comment there for
 *      why the raw gate could not stay: GHSA-vfj7-8cjw-p6xm reddened every
 *      branch in the repo at once on an advisory with nothing to bump to, and
 *      an unsatisfiable gate gets deleted rather than satisfied.
 *
 *   2. It audits the production tree separately, because the reachability half
 *      of a review depends on the advisory staying in devDependencies. A
 *      dev-only exception that starts applying to a shipped dependency is the
 *      one way this file could pass on something real.
 *
 * The silent failure this script guards hardest against is its own. `npm audit`
 * needs the registry, and a gate that reads a failed fetch as an empty report
 * passes every time while checking nothing. So anything other than parseable
 * JSON carrying a `vulnerabilities` object is a failure here, never a pass.
 *
 *   node scripts/audit-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { reviewAudit } from './lib/audit-allowlist.mjs';

/**
 * `npm audit --json` exits 1 whenever it found anything, so the exit code says
 * nothing about whether the run itself worked. The report is the only evidence,
 * and an unparseable one is treated as a broken run.
 */
function audit(args) {
  const label = ['npm', 'audit', ...args].join(' ');
  const run = spawnSync('npm', ['audit', '--json', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

  if (run.error) {
    console.error(`FAIL  ${label} could not be run: ${run.error.message}`);
    process.exit(1);
  }

  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    console.error(`FAIL  ${label} did not return JSON, so the tree was not audited.`);
    console.error(`      exit ${run.status}, stdout ${run.stdout.length} bytes`);
    if (run.stderr.trim()) console.error(run.stderr.trim().split('\n').map((l) => '      ' + l).join('\n'));
    process.exit(1);
  }

  if (!report || typeof report.vulnerabilities !== 'object' || report.vulnerabilities === null) {
    console.error(`FAIL  ${label} returned JSON with no vulnerabilities object; refusing to read that as a clean tree.`);
    if (report?.error) console.error(`      npm said: ${report.error.summary ?? report.error.code ?? ''}`);
    process.exit(1);
  }

  return report;
}

const report = audit([]);
const prodReport = audit(['--omit=dev']);

const counts = report.metadata?.vulnerabilities ?? {};
console.log(`npm audit: ${counts.critical ?? 0} critical, ${counts.high ?? 0} high, `
  + `${counts.moderate ?? 0} moderate, ${counts.low ?? 0} low across `
  + `${report.metadata?.dependencies?.total ?? '?'} dependencies`);
console.log(`npm audit --omit=dev: ${prodReport.metadata?.vulnerabilities?.total ?? 0} total in the deployed tree\n`);

const { failures, accepted } = reviewAudit({ report, prodReport, now: new Date() });

for (const a of accepted) {
  console.log(`ok    ${a.id} ${a.package}@${a.range} (${a.severity}) reviewed until ${a.entry.reviewBy}, ${a.entry.scope}-only, see #${a.entry.issue}`);
  console.log(`      ${a.title}`);
}

for (const f of failures) {
  console.error(`FAIL  ${f.advisory}: ${f.reason}`);
  console.error(`      ${f.detail}`);
}

if (failures.length > 0) {
  console.error(`\n${failures.length} advisory review(s) failed.`);
  console.error('A high or critical advisory fails this gate until it is either fixed or');
  console.error('reviewed in scripts/lib/audit-allowlist.mjs with a reachability argument,');
  console.error('a linked issue and a reviewBy date. Do not widen the gate to get green.');
  process.exit(1);
}

console.log(`\naudit-check: no unreviewed high or critical advisory (${accepted.length} reviewed exception(s))`);
