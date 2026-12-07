#!/usr/bin/env node
/**
 * The sprint-closed report, checked deterministically (#414, SQ-1812).
 *
 * The report is an email first, and every way it fails as an email is silent:
 * Gmail drops a <script> without saying so, blocks a remote image until the
 * reader clicks, and ignores most of a <style> block, so a report that looks
 * right in a browser can arrive as an empty frame. These cases pin the shape
 * that survives Gmail web and iOS Mail, and the derivations a manager reads
 * the numbers off.
 *
 *   node --experimental-strip-types scripts/sprint-report-check.mjs [out.html]
 *
 * With an argument it also writes the fixture report there, to look at.
 */
import { writeFileSync } from 'node:fs';
import {
  carriedReason, cycleBuckets, esc, groupCount, renderSprintReport, reportSubject, velocityVsPrior, verdict,
} from '../src/lib/sprint-report.ts';
import { retroStats } from '../src/lib/sprint-retro.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const fact = (key, over = {}) => ({
  key, title: `ticket ${key}`, points: null, outcome: 'completed', addedAt: null,
  carriedTo: null, statusChanges: 1, idleHours: 0, ...over,
});
const stats = retroStats([
  fact('SQ-1'), fact('SQ-2'), fact('SQ-3', { points: 3 }), fact('CAVER-9'),
  fact('SQ-4', { outcome: 'carried', carriedTo: 'SQ S19' }),
  fact('SQ-5', { addedAt: '2026-11-06T09:00:00Z' }),
]);
const issue = (key, over = {}) => ({
  key, title: `Ship ${key} <now>`, project: key.split('-')[0], type: 'story', epic: null,
  points: null, prs: [], security: false, cycleHours: 3, ...over,
});
const burn = {
  measure: 'issues', startedAt: '2026-11-05T00:00:00Z', endsAt: '2026-11-08T00:00:00Z', asOf: '2026-11-08T00:00:00Z',
  timezone: 'UTC', opening: 5, scope: 6, remaining: 1, completed: 5,
  points: Array.from({ length: 30 }, (_, i) => ({
    at: new Date(Date.parse('2026-11-05T00:00:00Z') + i * 2.4 * 3600_000).toISOString(),
    ideal: 5 - (5 * i) / 29, scope: i > 10 ? 6 : 5, remaining: Math.max(1, 5 - Math.floor(i / 6)), completed: 0,
  })),
  scopeChanges: [], forecast: { verdict: 'finished', rate: null, finishAt: null, slipHours: null, detail: 'Closed with 1 item left.' },
};
const data = {
  baseUrl: 'https://squareup.example/',
  sprint: { id: 'sp-1', name: 'SQ S18 2026-11-05..2026-11-08', goal: 'Close the retro gap', startDate: '2026-11-05',
    endDate: '2026-11-08', completedAt: '2026-11-08T00:00:00Z', projectKey: 'SQ' },
  stats, statsSource: 'stored', burndown: burn,
  velocity: [
    { name: 'S15', velocity: 4, items: 3, current: false },
    { name: 'S16', velocity: 2, items: 5, current: false },
    { name: 'S17', velocity: 0, items: 4, current: false },
    { name: 'SQ S18', velocity: 3, items: 5, current: true },
  ],
  shipped: [
    issue('SQ-1', { prs: ['https://github.com/o/r/pull/415'], epic: { key: 'SQ-100', title: 'Sprint hygiene' } }),
    issue('SQ-2', { security: true, cycleHours: 30 }), issue('SQ-3', { type: 'bug', cycleHours: 0.5 }),
    issue('CAVER-9', { cycleHours: null }), issue('SQ-5', { cycleHours: 200 }),
  ],
  carried: [{ key: 'SQ-4', title: 'Slow thing', project: 'SQ', to: 'SQ S19', reason: 'blocked by SQ-7' }],
  security: { opened: [issue('SQ-2', { security: true })], closed: [issue('SQ-2', { security: true })] },
  risks: [{ key: 'SQ-4', title: 'Slow thing', why: 'carried, blocked by SQ-7' }],
  retro: 'We shipped it.\n\nThe deploy <slipped> & stalled.',
  retroAuthor: 'pm-atlas_57',
};
const out = renderSprintReport(data);
if (process.argv[2]) writeFileSync(process.argv[2], out);

// --- survives an email client -----------------------------------------------
check('no script anywhere', !/<script/i.test(out));
check('no image, remote or inline', !/<img|background-image|url\(/i.test(out));
check('no <style> block: every style is inline', !/<style/i.test(out));
check('no em dash', !out.includes('\u2014'));
check('ticket text is escaped, never markup', out.includes('Ship SQ-1 &lt;now&gt;') && !out.includes('<now>'));
check('the retro is escaped and keeps its paragraphs',
  out.includes('The deploy &lt;slipped&gt; &amp; stalled.') && (out.match(/<p /g) ?? []).length >= 2);
check('links are absolute with no doubled slash', out.includes('https://squareup.example/t/SQ-1') && !out.includes('example//'));
check('a PR link reads as its number', out.includes('PR #415'));
check('the footer links the sprint page', out.includes('https://squareup.example/p/SQ/sprints/sp-1'));

// --- every section the issue asks for -----------------------------------------
for (const s of ['Burndown', 'Velocity trend', 'Completed work by project', 'Completed work by type', 'Cycle time',
  'What shipped', 'What slipped', 'Security', 'Risks and blockers going into next sprint', 'Retro']) {
  check(`section "${s}" is present`, out.includes(`>${s}<`));
}
for (const k of ['Completed', 'Completion rate', 'Added mid-sprint', 'Carried over', 'Velocity', 'Unestimated']) {
  check(`KPI tile "${k}" is present`, out.includes(`>${k}<`));
}
check('the burndown is sampled to a phone-sized number of columns',
  (out.split('Burndown')[1].split('Velocity trend')[0].match(/<td valign="bottom"/g) ?? []).length <= 15);
check('the burndown has a legend naming both series', /actual remaining/.test(out) && /ideal/.test(out));
const empty = renderSprintReport({ ...data, security: { opened: [], closed: [] } });
check('security is shown even when there were none', /No security findings were opened or closed/.test(empty));
check('a sprint with no retro says so instead of rendering nothing',
  /No retro was written/.test(renderSprintReport({ ...data, retro: null })));

// --- the derivations ------------------------------------------------------------
const cb = cycleBuckets(data.shipped);
check('cycle time buckets every known item once',
  cb.buckets.reduce((a, b) => a + b.count, 0) === 4 && cb.unknown === 1, JSON.stringify(cb.buckets));
check('cycle time median is the middle of the known values', cb.medianHours === (3 + 30) / 2, `(${cb.medianHours})`);
check('half an hour lands under 1h, 200h lands over a week',
  cb.buckets[0].count === 1 && cb.buckets[5].count === 1);
const vv = velocityVsPrior(data.velocity);
check('throughput compares with the average of the three before', vv.items === 25 && vv.priorItems === 4, JSON.stringify(vv));
check('points against a zero average is null, not Infinity',
  velocityVsPrior([{ name: 'a', velocity: 0, items: 1, current: false }, { name: 'b', velocity: 3, items: 1, current: true }]).points === null);
check('no prior sprint means no comparison',
  velocityVsPrior([{ name: 'b', velocity: 3, items: 1, current: true }]).items === null);
check('groups count largest first', groupCount(data.shipped, (i) => i.project)[0].label === 'SQ');
check('a blocker is the first reason given',
  carriedReason({ openBlockers: ['SQ-7'], statusCategory: 'in_progress', idleHours: 99, claimed: true }) === 'blocked by SQ-7');
check('untouched and unclaimed reads as never started',
  carriedReason({ openBlockers: [], statusCategory: 'todo', idleHours: 99, claimed: false }) === 'never started');
check('a stalled ticket says how long, in days past two',
  carriedReason({ openBlockers: [], statusCategory: 'in_progress', idleHours: 73, claimed: true }) === 'no movement for 3 days');
check('a ticket still moving is in progress',
  carriedReason({ openBlockers: [], statusCategory: 'in_progress', idleHours: 2, claimed: true }) === 'in progress, not finished');
const v = verdict(data);
check('the verdict leads with whether it delivered', /^Delivered\. 5 of 6 items finished \(83%\)/.test(v.text), v.text);
check('the verdict names work added after the start', /1 of those 6 were added/.test(v.text));
check('an empty sprint is not judged', verdict({ ...data, stats: retroStats([]) }).tone === 'empty');
check('the subject line carries the numbers', reportSubject(data) === 'Sprint closed: SQ S18 2026-11-05..2026-11-08 (5/6 items, 83% done)', reportSubject(data));
check('esc covers quotes for attributes', esc(`"'`) === '&quot;&#39;');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
