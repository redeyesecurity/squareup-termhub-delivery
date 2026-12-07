#!/usr/bin/env node
/**
 * The event shipper's bounded replay (SQ-1753): ships ids up to --until and no
 * further, on its own state file, never the live cursor.
 *
 *   node scripts/shipper-bound-check.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { boundBatch, replayOptions } from './lib/shipper-bound.mjs';

let failures = 0;
const check = (what, cond, why = '') => {
  if (cond) console.log(`ok    ${what}`);
  else { failures++; console.error(`FAIL  ${what}${why ? `\n      ${why}` : ''}`); }
};
const ev = (...ids) => ids.map((id) => ({ id: String(id) }));
const ids = (r) => r.events.map((e) => e.id).join(',');

// boundBatch
let r = boundBatch(ev(1, 2, 3), '3', null);
check('unbounded: the page passes through untouched', ids(r) === '1,2,3' && r.cursor === '3' && !r.done, JSON.stringify(r));
r = boundBatch(ev(1, 2, 3), '3', 10);
check('bounded, page wholly below the bound: all kept, cursor as served, not done', ids(r) === '1,2,3' && r.cursor === '3' && !r.done, JSON.stringify(r));
r = boundBatch(ev(8, 9, 10, 11, 12), '12', 10);
check('bounded, page crosses the bound: ids past it dropped, cursor stops AT the bound, done', ids(r) === '8,9,10' && r.cursor === '10' && r.done, JSON.stringify(r));
r = boundBatch(ev(11, 12), '12', 10);
check('bounded, page wholly past the bound: nothing shipped, done', ids(r) === '' && r.done, JSON.stringify(r));
r = boundBatch(ev(9, 10), '10', 10);
check('bounded, page ends exactly on the bound: kept, done', ids(r) === '9,10' && r.cursor === '10' && r.done, JSON.stringify(r));
r = boundBatch(ev(140866, 140867, 140868), '140868', 140867);
check('string ids compare as numbers (140867 kept, 140868 dropped)', ids(r) === '140866,140867' && r.done, JSON.stringify(r));

// replayOptions
check('no flags: the live shipper', JSON.stringify(replayOptions(['--once'])) === JSON.stringify({ until: null, stateName: null }));
check('--until with its own --state is accepted', JSON.stringify(replayOptions(['--until=140867', '--state=replay.json'])) === JSON.stringify({ until: 140867, stateName: 'replay.json' }));
check('--until without --state is refused', /needs its own --state/.test(replayOptions(['--until=5']).error || ''));
check('--state without --until is refused', /only for a bounded replay/.test(replayOptions(['--state=x.json']).error || ''));
check('--state naming the live cursor file is refused', /live cursor file/.test(replayOptions(['--until=5', '--state=squareup-caver-shipper.json']).error || ''));
check('--state with a path is refused', /plain file name/.test(replayOptions(['--until=5', '--state=../x.json']).error || ''));
check('a non-numeric or zero --until is refused', /positive event id/.test(replayOptions(['--until=0', '--state=x.json']).error || '') && /positive event id/.test(replayOptions(['--until=abc', '--state=x.json']).error || ''));

// wiring
const src = readFileSync(fileURLToPath(new URL('./caver-shipper.mjs', import.meta.url)), 'utf8');
check('caver-shipper.mjs cuts every page through boundBatch', /boundBatch\(page\.events, page\.cursor, REPLAY\.until\)/.test(src));
check('caver-shipper.mjs refuses bad replay flags before it touches state', src.indexOf('REPLAY.error') > -1 && src.indexOf('REPLAY.error') < src.indexOf('readFileSync(STATE'));
check('caver-shipper.mjs uses the replay state file when given', /join\(STATE_DIR, REPLAY\.stateName \?\? 'squareup-caver-shipper\.json'\)/.test(src));
check('a replay never raises the live stall alarm', /if \(REPLAY\.until == null && !total && state\.lastAdvance\)/.test(src));

if (failures) { console.error(`\nshipper-bound-check: ${failures} failure(s)`); process.exit(1); }
console.log('\nshipper-bound-check: OK');
