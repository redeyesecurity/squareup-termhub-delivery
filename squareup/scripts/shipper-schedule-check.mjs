#!/usr/bin/env node
/**
 * Every declared Caver stream is either scheduled by a launchd job that really
 * invokes its shipper, or says in one line why nothing runs it (#205, SQ-1420).
 *
 * THE BUG THIS EXISTS TO STOP HAS ALREADY HAPPENED, AND IT WAS SILENT FOR A
 * YEAR. `infra/caver-config.mjs` said all three streams were live.
 * `scripts/caver-app-shipper.mjs` was written, careful, and never once
 * invoked: no launchd job matched it, `install-shipper.sh` named a different
 * label in a variable, and no state file was ever written, so its cursor was
 * still 0 and not one `squareup.app_logs` row had reached the lake. Nothing
 * anywhere was failing. A shipper that never starts logs nothing, ships
 * nothing, and cannot trip its own stall alarm either, because it never
 * evaluates the alarm. The only trace was an empty sourcetype in a lake on
 * another machine, which looks exactly like a quiet source.
 *
 * It was found from the other end: a retention window on `app_logs` had to
 * stay at a fortnight because nothing could prove a second copy of those rows
 * existed. That is an expensive way to discover a scheduling gap, so this is
 * the cheap one.
 *
 * Deterministic and offline, same as its sibling `caver-collection-check.mjs`.
 * It reads the repo's own plists, so it fails on the committed intent and not
 * on whatever happens to be bootstrapped on the box running CI, which has no
 * launchd at all.
 *
 *   node scripts/shipper-schedule-check.mjs
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scheduleFor, streamNames } from './lib/caver-collection.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const LAUNCHD_DIR = join(ROOT, 'tools', 'launchd');
const INSTALLER = join(ROOT, 'scripts', 'install-shipper.sh');

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/**
 * Comments out, and this is not tidying. Every plist in here carries a long
 * comment naming the script it runs and the issue it came from, so matching the
 * raw file would let a plist whose comment says `caver-app-shipper.mjs` pass
 * while its ProgramArguments runs something else: the exact disagreement
 * between stated and actual behaviour this check exists to catch, hidden in the
 * sentence claiming it does not happen.
 */
const withoutComments = (xml) => xml.replace(/<!--[\s\S]*?-->/g, '');

const plistFiles = readdirSync(LAUNCHD_DIR).filter((f) => f.endsWith('.plist'));
const plists = new Map(
  plistFiles.map((f) => [f.replace(/\.plist$/, ''), withoutComments(readFileSync(join(LAUNCHD_DIR, f), 'utf8'))])
);

// --- every stream answers for itself -----------------------------------------
// scheduleFor throws on a stream that declares neither a schedule nor a reason,
// which is the shape the gap had: silence read as working.
let schedules;
try {
  schedules = streamNames().map(scheduleFor);
  check('every stream declares either a launchd job or why nothing runs it', true,
    schedules.map((s) => `${s.stream}=${s.launchd ?? 'unscheduled'}`).join(' '));
} catch (err) {
  check('every stream declares either a launchd job or why nothing runs it', false, err.message);
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}

check('every stream names the shipper script that ships it',
  schedules.every((s) => typeof s.script === 'string' && s.script.endsWith('.mjs')));
check('every named shipper script exists',
  schedules.every((s) => existsSync(join(ROOT, 'scripts', s.script))),
  schedules.map((s) => s.script).join(' '));

// An unscheduled stream has to say where it is tracked. "Not scheduled yet" with
// no number is how work gets lost, and losing it here costs a year.
const unscheduled = schedules.filter((s) => !s.launchd);
check('an unscheduled stream cites the issue tracking it',
  unscheduled.every((s) => /#\d+/.test(s.unscheduled)),
  unscheduled.length ? unscheduled.map((s) => `${s.stream}: ${s.unscheduled}`).join('; ') : '(none unscheduled)');

// --- the schedule points at a plist that is really in the repo ----------------
const scheduled = schedules.filter((s) => s.launchd);
check('every scheduled stream has its plist committed in tools/launchd',
  scheduled.every((s) => plists.has(s.launchd)),
  scheduled.map((s) => s.launchd).join(' '));

for (const s of scheduled) {
  const xml = plists.get(s.launchd);
  if (!xml) continue;

  // A plist whose Label disagrees with its filename installs under one name and
  // is booted out under the other, so a refresh leaves two copies running.
  check(`${s.stream}: the plist Label matches its filename`,
    xml.includes(`<key>Label</key><string>${s.launchd}</string>`));

  // THE ONE THAT MATTERS. A job can be installed, loaded, and running on a
  // five minute interval while invoking a different shipper, and both streams
  // then look exactly as they do now: one shipping twice, one empty.
  check(`${s.stream}: the plist actually invokes scripts/${s.script}`,
    xml.includes(`/${s.script}`),
    `(${s.launchd})`);

  // No other stream's script in the same job. Two shippers in one
  // ProgramArguments share an exit status, so the one that fails is hidden by
  // the one that does not.
  const others = schedules.filter((o) => o.stream !== s.stream).map((o) => o.script);
  check(`${s.stream}: the plist invokes no other stream's shipper`,
    others.every((o) => !xml.includes(`/${o}`)));

  // An absolute main path, because node resolves a relative one through
  // process.cwd() and that call is interruptible: the event shipper's job spent
  // five days exiting 1 on "EINTR: interrupted system call, uv_cwd" from
  // resolveMainPath, never reaching a line of its own code (#353).
  // path.resolve() does not consult the cwd at all once the path is absolute.
  check(`${s.stream}: the plist gives node an absolute script path`,
    new RegExp(`node\\s+/[^\\s<]*/${s.script.replace('.', '\\.')}`).test(xml),
    '(a relative main path is resolved through an interruptible process.cwd())');

  // Scheduled means on a timer. RunAtLoad alone runs once per boot and reads as
  // scheduled in `launchctl list` for the rest of the month.
  check(`${s.stream}: the plist runs on an interval and not only at load`,
    /<key>StartInterval<\/key><integer>\d+<\/integer>/.test(xml) || /<key>StartCalendarInterval<\/key>/.test(xml));
}

// --- no plist without a stream behind it --------------------------------------
// The mirror of the gap: a job installed on the box, shipping, that this repo's
// policy does not cover, so its index and retention are whatever it hardcoded.
const claimed = new Set(scheduled.map((s) => s.launchd));
const orphans = [...plists.keys()].filter((label) => !claimed.has(label));
check('no plist in tools/launchd is unclaimed by a declared stream',
  orphans.length === 0,
  orphans.length ? `(orphans: ${orphans.join(', ')})` : '');

// --- the installer installs all of them ---------------------------------------
// install-shipper.sh naming one label in a variable is the specific reason the
// app shipper was never scheduled: the plist would not have helped, because
// nothing copied it. The directory has to be the list.
const installer = readFileSync(INSTALLER, 'utf8');
check('install-shipper.sh installs every plist in the directory rather than a named one',
  installer.includes('*.plist') && !/SRC=.*\.plist"?$/m.test(installer));
check('install-shipper.sh lints a plist before booting the old job out',
  installer.indexOf('plutil -lint') < installer.indexOf('launchctl bootout'),
  '(a plist that does not parse would otherwise unload the working job and fail to replace it)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall shipper schedule checks passed');
process.exit(failures ? 1 : 0);
