#!/usr/bin/env node
/**
 * A probe must not speak into #main (SQ-799).
 *
 *   node scripts/probe-isolation-check.mjs
 *
 * No database, no network, no clock. Two things are checked and they fail for
 * different reasons.
 *
 * 1. THE SWEEP'S PATTERNS. `sweepStaleProbeProjects` DELETES every project and
 *    room whose key matches, so the regexes are destructive input. A pattern
 *    that widened by one character would drop a real project and take its
 *    issues with it by cascade. They are asserted against every live key on the
 *    board and against the near misses.
 *
 * 2. THE ECHO PRECONDITION. `echo.ts` speaks only when a PERSON acts on an
 *    issue that is agent-held or pooled to `fleet`/`humans`, and it speaks into
 *    the room bound to the issue's project, falling back to `#main`. So a probe
 *    is dangerous exactly when it does both: creates in a project it names by a
 *    literal (which therefore has no bound room of its own) and then makes that
 *    issue agent-held or pooled. That conjunction is the rule here, rather than
 *    a blanket ban on naming a project, because `access-probe` and `sec-probe`
 *    have to read the live board to prove scoping, and `archive-probe` and
 *    `lost-update-probe` create issues that no agent holds and no pool owns, so
 *    nothing echoes. Banning the literal outright would fail four scripts for a
 *    property none of them has, and a gate that fires on things that are fine
 *    gets an allowlist bolted to it and stops meaning anything.
 *
 * The rule is backtested against the pre-fix source of echo-probe, embedded
 * below. A gate with nothing to catch reads identically to a gate that cannot
 * catch anything, so this one is made to catch the defect it was written for.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  isProbeProjectKey, isProbeRoomKey, probeProjectKey, probeRoomKey, PROBE_STATUSES,
} from './lib/probe-project.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// ---------------------------------------------------------------- the sweep

console.log('\n  the sweep deletes only what it made');

// Every project and room key on the board on 2026-08-30. The sweep must refuse
// all of them. Widening the pattern is how this check earns its keep.
const LIVE_PROJECTS = ['SQ', 'CC', 'CAVER', 'BIDS', 'CRM', 'CARBIDE'];
const LIVE_ROOMS = ['main', 'joint', 'pm', 'general', 'sandbox', 'quarantine'];

for (const key of LIVE_PROJECTS) {
  check(`project ${key} is not swept`, !isProbeProjectKey(key));
}
for (const key of LIVE_ROOMS) {
  check(`room #${key} is not swept`, !isProbeRoomKey(key));
}

// The near misses. Each is one edit away from a real key and each must be
// refused, because the sweep's delete cascades.
for (const key of ['PROBE', 'PROBES', 'PROBE12345', 'PROBE1234567', 'PROBEZZZZZZ',
                   'XPROBE1a2b3c', 'PROBE 1a2b3c', '', 'probe']) {
  check(`project key ${JSON.stringify(key)} is refused`, !isProbeProjectKey(key));
}
for (const key of ['probe-room', 'probe-room-', 'probe-room-12345', 'probe-room-zzzzzz',
                   'probe-room-1a2b3c-x', 'room-1a2b3c']) {
  check(`room key ${JSON.stringify(key)} is refused`, !isProbeRoomKey(key));
}

// What the generators actually produce must be swept, or a crashed run litters
// forever. This pairs with the refusals above: both directions or neither.
const TAGS = ['1a2b3c', 'ffffff', '000000', 'deadbe'];
for (const tag of TAGS) {
  check(`${probeProjectKey(tag)} is swept`, isProbeProjectKey(probeProjectKey(tag)));
  check(`${probeRoomKey(tag)} is swept`, isProbeRoomKey(probeRoomKey(tag)));
}

// The unique indexes are on upper(key) for projects and lower(key) for rooms,
// so a generator that changed case would collide with itself across runs.
check('the project key is upper case', probeProjectKey('1a2b3c') === 'PROBE1A2B3C');
check('the room key is lower case', probeRoomKey('1A2B3C') === 'probe-room-1a2b3c');
check('different tags give different keys',
  new Set(TAGS.map(probeProjectKey)).size === TAGS.length);

// ------------------------------------------------------------- the statuses

console.log('\n  the probe project can run the workflow the probe drives');

// echo-probe moves its issue by status NAME. A missing one is a 400 from the
// API, several checks in, which reads as an echo failure rather than as a
// project that was built wrong.
const names = PROBE_STATUSES.map(([n]) => n);
for (const n of ['Open', 'Blocked', 'In Progress', 'In Review']) {
  check(`the probe project has a ${n} status`, names.includes(n));
}
const defaults = PROBE_STATUSES.filter(([, , , , isDefault]) => isDefault);
check('exactly one status is the default', defaults.length === 1, `(${defaults.length})`);
check('the default is a todo', defaults[0]?.[1] === 'todo', `(${defaults[0]?.[1]})`);
check('there is a done status for an archive to land in',
  PROBE_STATUSES.some(([, cat]) => cat === 'done'));

// -------------------------------------------------------- the echo precondition

console.log('\n  no probe creates a pooled or agent-held issue in a named project');

// A create that names its project with a string literal. Such a project is one
// of the live ones, and none of them has a room bound to it, so its echoes fall
// through to #main.
const NAMES_A_PROJECT = [
  /project:\s*['"][A-Za-z][A-Za-z0-9_-]*['"]/,   // { project: 'SQ' } in a request body
  /['"][A-Z][A-Z0-9]*-['"]\s*\|\|/,              // 'SQ-' || n, a key built in SQL
];

// What makes an issue audible. echo.ts has two triggers: the issue is pooled to
// `fleet`/`humans`, or an AGENT holds it. Only the first is visible in source.
//
// The second is not, and pretending otherwise is worse than leaving it out. A
// claim is a claim; whether the caller is an agent or a human is decided by
// which identity the script signed in as, which is a runtime fact. Matching
// `/claim` regardless flagged `rbac-probe`, whose claimants are all
// `kind='human'` and which therefore echoes nothing: a gate that fires on
// correct code is one somebody switches off.
//
// The agent-held half is covered where it can be covered, at runtime:
// echo-probe asserts that #main received nothing after driving the whole echo
// path, which catches it whatever the trigger was. This list is the cheap net
// for a NEW probe, not the proof.
const MAKES_IT_AUDIBLE = [
  /team:\s*['"](fleet|humans)['"]/,
];

export function echoRisk(source) {
  const names = NAMES_A_PROJECT.filter((re) => re.test(source)).map((re) => String(re));
  const audible = MAKES_IT_AUDIBLE.filter((re) => re.test(source)).map((re) => String(re));
  return { names, audible, unsafe: names.length > 0 && audible.length > 0 };
}

const probeFiles = readdirSync(HERE)
  .filter((f) => f.endsWith('.mjs') && (f.includes('probe') || f === 'name-race.mjs'))
  .filter((f) => f !== 'probe-isolation-check.mjs')
  .sort();

check('there are probe scripts to check', probeFiles.length > 0, `(${probeFiles.length} found)`);

for (const f of probeFiles) {
  const risk = echoRisk(readFileSync(join(HERE, f), 'utf8'));
  check(`${f}`, !risk.unsafe,
    risk.unsafe
      ? `names a project (${risk.names[0]}) AND makes the issue audible (${risk.audible[0]})`
      : risk.names.length ? '(names a project, but nothing it creates is audible)' : '');
}

// ------------------------------------------------------------- the backtest

console.log('\n  the rule catches the defect it was written for');

// echo-probe as it stood before SQ-799, reduced to the three lines that
// mattered. Verbatim from 15017d9. If the rule above stops flagging this, it
// has stopped working, whatever it says about the current tree.
const BEFORE_SQ_799 = [
  "  const made = await asHuman('POST', '/api/v1/issues', { project: 'SQ', title: `echo probe ${tag}` });",
  "  const claimed = await asAgent('POST', `/api/v1/issues/${issueKey}/claim`,",
  "  const toFleet = await asHuman('PATCH', `/api/v1/issues/${issueKey}`, { team: 'fleet' });",
].join('\n');

const before = echoRisk(BEFORE_SQ_799);
check('the pre-fix echo-probe is flagged', before.unsafe,
  `(names=${before.names.length} audible=${before.audible.length})`);
// The claim line is in the fixture on purpose: it must NOT be what flags it,
// or this is the rbac-probe false positive back again under a new name.
check('a claim on its own does not flag it',
  !echoRisk("  const claimed = await asAgent('POST', `/api/v1/issues/${k}/claim`, {});"
    + "\n  const made = await asHuman('POST', '/api/v1/issues', { project: 'SQ' });").unsafe);
check('and it is flagged for naming the project', before.names.length > 0);
check('and for making the issue audible', before.audible.length > 0);

// Each half alone is fine, which is the whole point of the conjunction.
check('naming a project alone is not a violation',
  !echoRisk("await api('POST', '/api/v1/chat/rooms/x/archive', { project: 'SQ' });").unsafe);
check('a fleet handoff alone is not a violation',
  !echoRisk("await asHuman('PATCH', path, { team: 'fleet' });").unsafe);

console.log(failures
  ? `\n${failures} probe isolation check(s) FAILED`
  : '\nprobes cannot reach #main');
process.exit(failures ? 1 : 0);
