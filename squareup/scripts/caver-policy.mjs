#!/usr/bin/env node
/**
 * Print the Caver-side collection policy SquareUP owns (SQ-487), as the two
 * environment values an operator sets on the collector host.
 *
 * SquareUP cannot apply this itself: the shipper holds a HELD collector token,
 * which writes events and configures nothing. So the repo's job is to be the
 * source of truth and to render it in a form that gets pasted rather than
 * retyped. A hand-typed override map that fails to parse is discarded
 * best-effort with a log line, and every index stays on the unlimited default,
 * which looks exactly like a policy that is working.
 *
 *   npm run caver:policy          # human readable, with the env block
 *   npm run caver:policy -- --env # just the two lines, for a .env or a paste
 */
import { caver, indexes, streams } from '../infra/caver-config.mjs';
import { indexNames, policyEnvLines, routeFor, scheduleFor, streamNames } from './lib/caver-collection.mjs';

const envOnly = process.argv.slice(2).includes('--env');
const lines = policyEnvLines();

if (envOnly) {
  for (const { name, value } of lines) console.log(`${name}=${value}`);
  process.exit(0);
}

console.log('SquareUP logs in Caver\n');

console.log('indexes');
for (const name of indexNames()) {
  const i = indexes[name];
  console.log(`  ${name.padEnd(16)} ${String(i.retentionDays).padStart(3)}d  ${i.what}`);
}

console.log('\nstreams');
for (const name of streamNames()) {
  const r = routeFor(name);
  console.log(`  ${r.sourcetype.padEnd(20)} -> ${r.index.padEnd(16)} ${streams[name].ships}`);
}

// WHAT RUNS EACH ONE, printed next to where it lands, because for a year this
// command answered the second question confidently and was never asked the
// first (#205). Two of the three streams it called live had no job behind them
// at all, and an index with a retention policy and no shipper is indistinguishable
// here from one that is working. An operator reading this should be able to see
// which taps are actually open without going to look at launchctl.
console.log('\nschedules');
for (const name of streamNames()) {
  const s = scheduleFor(name);
  const runs = s.launchd ? `launchd ${s.launchd}` : `NOT SCHEDULED: ${s.unscheduled}`;
  console.log(`  ${name.padEnd(10)} scripts/${s.script.padEnd(28)} ${runs}`);
}
console.log('\n  Install or refresh them from the committed plists with scripts/install-shipper.sh.');
console.log('  A stream is scheduled here only if tools/launchd holds a job that invokes its');
console.log('  script; scripts/shipper-schedule-check.mjs fails CI when the two disagree.');

console.log('\nSet these on the Caver collector host and restart the ingest tier. Merge them');
console.log('into whatever the collector already carries for the other sources: these name');
console.log(`SquareUP's indexes only, and a replacement would drop everyone else's policy.\n`);
for (const { name, value } of lines) console.log(`  ${name}=${value}`);

console.log(`\nRetention below ${caver.retentionMinDays} days is clamped up to it by Caver, so a shorter window`);
console.log('is not the window it appears to be. Values live on the collector, never here.');
