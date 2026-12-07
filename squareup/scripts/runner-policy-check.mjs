#!/usr/bin/env node
/**
 * Every job says which pool it runs on, and a hosted one says why (SQ-807).
 *
 *   node scripts/runner-policy-check.mjs
 *
 * No network, no clock, no YAML dependency.
 *
 * #140 moved `ci.yml` to our own runners because GitHub-hosted allocation is not
 * something we control, and left the other six workflows on `ubuntu-latest`. The
 * gate that decides whether work may merge went green; the job that ships it was
 * never allocated. Production sat frozen at `d47596e7` for thirteen hours with
 * thirteen commits merged on top of it, the hourly backup wrote nothing, and the
 * board recorded six tickets as Done that nobody could use.
 *
 * Nothing in the repo could have told you that. The moved file and the left-behind
 * files look identical unless you open all seven and compare, and the failure they
 * produce is invisible: a job that is never allocated does not fail loudly, it
 * reports zero steps and no runner, which reads like infrastructure weather.
 *
 * So there are two rules, and the second is the one that matters.
 *
 *   1. A hosted job must carry a `hosted-runner:` comment saying why. Being on
 *      hosted is allowed; being on hosted BY OMISSION is not.
 *   2. A self-hosted job must use the pool label set EXACTLY. A typo in a label
 *      is never allocated, which looks exactly like the outage this check exists
 *      for, and no amount of staring at a green `ci` would reveal it.
 *
 * The check reads `runs-on:` lines rather than parsing YAML, because the only
 * YAML parser present is a transitive dependency and a gate should not rest on
 * one. That is a real limit, so it is bounded rather than hoped over: the check
 * asserts it found a `runs-on` in every workflow file, and fails if any file
 * yielded none. A parse that silently matches nothing is the failure mode of
 * every scanner, and it must not be able to happen quietly here.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const WORKFLOWS = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');

// The pool, written once. ci.yml's comment names it: ic-mac (.254) and air (.188).
export const POOL = ['self-hosted', 'Linux', 'X64', 'qa-lane'];
export const HOSTED_MARKER = 'hosted-runner:';

const HOSTED_LABEL = /^(ubuntu|windows|macos)-/i;

export function parseRunsOn(source) {
  const out = [];
  for (const line of source.split('\n')) {
    const m = line.match(/^\s*runs-on:\s*(.+?)\s*$/);
    if (!m) continue;
    const raw = m[1].replace(/#.*$/, '').trim();
    const labels = raw.startsWith('[')
      ? raw.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
      : [raw.replace(/^['"]|['"]$/g, '')];
    out.push({ raw, labels });
  }
  return out;
}

export const isSelfHosted = (labels) => labels.some((l) => l.toLowerCase() === 'self-hosted');
export const isHosted = (labels) => !isSelfHosted(labels) && labels.some((l) => HOSTED_LABEL.test(l));
export const matchesPool = (labels) =>
  labels.length === POOL.length && POOL.every((p, i) => labels[i] === p);

/** Every reason a job's runner line is wrong, or [] if it is fine. */
export function runnerViolations({ file, source }) {
  const found = parseRunsOn(source);
  const bad = [];
  if (!found.length) {
    // A file with no runs-on is either a scanner miss or a workflow with no job.
    // Both are worth failing on: the first breaks the check silently, and the
    // second should not exist.
    return [{ file, why: 'no runs-on line found, so this file was not actually checked' }];
  }
  const marked = source.includes(HOSTED_MARKER);
  for (const { raw, labels } of found) {
    if (isSelfHosted(labels)) {
      if (!matchesPool(labels)) {
        bad.push({ file, why: `self-hosted labels ${JSON.stringify(labels)} are not the pool ${JSON.stringify(POOL)}; a label that matches nothing is never allocated` });
      }
    } else if (isHosted(labels)) {
      if (!marked) {
        bad.push({ file, why: `runs on hosted (${raw}) with no "${HOSTED_MARKER}" comment saying why` });
      }
    } else {
      bad.push({ file, why: `runs-on ${raw} is neither the pool nor a recognised hosted label` });
    }
  }
  return bad;
}

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

console.log('\n  every workflow declares its pool, and a hosted one says why');

const files = readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
check('there are workflows to check', files.length > 0, `(${files.length} found)`);

let selfHostedJobs = 0;
let hostedJobs = 0;
for (const file of files) {
  const source = readFileSync(join(WORKFLOWS, file), 'utf8');
  const bad = runnerViolations({ file, source });
  const found = parseRunsOn(source);
  for (const { labels } of found) {
    if (isSelfHosted(labels)) selfHostedJobs++;
    else if (isHosted(labels)) hostedJobs++;
  }
  const where = found.map((f) => (isSelfHosted(f.labels) ? 'pool' : f.raw)).join(', ');
  check(file, bad.length === 0, bad.length ? bad[0].why : `(${where})`);
}

// A rule that passes because it looked at nothing is the failure this whole file
// is about. Assert the scan actually saw work.
check('the scan found self-hosted jobs', selfHostedJobs > 0, `(${selfHostedJobs})`);
console.log(`  note  ${hostedJobs} job(s) deliberately on hosted runners, each with a reason`);

console.log('\n  the rule catches what happened');

// #140's exact aftermath: deploy.yml as it stood, hosted and unexplained.
const AFTER_140 = 'jobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n';
check('a hosted job with no reason is flagged',
  runnerViolations({ file: 'deploy.yml', source: AFTER_140 }).length === 1);

// The same file once somebody writes down why. Allowed, and it must be.
check('a hosted job WITH a reason is allowed',
  runnerViolations({ file: 'x.yml', source: `# ${HOSTED_MARKER} needs a service container\n${AFTER_140}` }).length === 0);

// The typo that looks exactly like the outage: never allocated, never explained.
check('a mistyped pool label is flagged',
  runnerViolations({ file: 'x.yml', source: 'jobs:\n  a:\n    runs-on: [self-hosted, Linux, X64, qa_lane]\n' }).length === 1);
check('the real pool label set is not flagged',
  runnerViolations({ file: 'x.yml', source: `jobs:\n  a:\n    runs-on: [${POOL.join(', ')}]\n` }).length === 0);

// A file the scanner could not read must fail rather than pass quietly.
check('a file with no runs-on is flagged, not skipped',
  runnerViolations({ file: 'x.yml', source: 'name: nothing\non: push\n' }).length === 1);

// Ordering is part of the pool identity only insofar as the check says so; state
// which it is rather than leaving the next reader to find out by breaking CI.
check('pool matching is order-sensitive, deliberately',
  runnerViolations({ file: 'x.yml', source: 'jobs:\n  a:\n    runs-on: [Linux, self-hosted, X64, qa-lane]\n' }).length === 1);

console.log(failures
  ? `\n${failures} runner policy check(s) FAILED`
  : '\nevery job says where it runs');
process.exit(failures ? 1 : 0);
