#!/usr/bin/env node
/**
 * What a share link shows, and for how long, checked deterministically (SQ-122).
 *
 * A share link is the only unauthenticated read surface in SquareUP, so both
 * ends of its window are a permission rather than a preference, and both fail
 * quietly. A floor that can be argued down by a cursor hands yesterday to a
 * guest who was given today, and nothing in the app looks wrong: the messages
 * render exactly as they do for everybody else. A ceiling that is not applied
 * on every read turns a record somebody has already sent into a live feed of
 * the room, which is the same failure pointed the other way and is invisible to
 * the person who sent it.
 *
 * The mode is derived from the ceiling rather than stored beside it, so the
 * checks below are also what stops the two disagreeing.
 *
 * Offline: pure arithmetic plus a read of the call sites, no database and no
 * running instance.
 *
 *   node --experimental-strip-types scripts/share-window-check.mjs
 */
import { readFileSync } from 'node:fs';
import {
  SHARE_MODES, shareCeiling, shareCursor, shareFloor, shareMode, shareWindow,
} from '../src/lib/share-window.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const minted = (head, opts) => {
  const r = shareWindow(head, opts);
  if (!r.ok) throw new Error(`expected a window, got a refusal: ${r.message}`);
  return r.window;
};

// --- the two modes ----------------------------------------------------------
check('there are two modes and no third', SHARE_MODES.join(',') === 'live,frozen');
check('no ceiling is a live link', shareMode({ max_seq: null }) === 'live');
check('a column that was never selected reads as live, not as frozen',
  shareMode({}) === 'live',
  '(the whole estate of links minted before SQ-122 is this row)');
check('a ceiling is a frozen link', shareMode({ max_seq: '4120' }) === 'frozen');
check('a ceiling of zero is still a ceiling',
  shareMode({ max_seq: '0' }) === 'frozen' && shareMode({ max_seq: 0 }) === 'frozen',
  '(0 is falsy and is a real message-id boundary, so it must not read as "no ceiling")');
check('a ceiling arrives from pg as text and is read as a number',
  shareCeiling({ max_seq: '4120' }) === 4120 && shareCeiling({ max_seq: null }) === null);

// --- what a new link gets ---------------------------------------------------
const HEAD = 4120;
const liveNow = minted(HEAD, { mode: 'live', includeHistory: false });
check('a live link starts where it was minted and has no end',
  liveNow.min_seq === HEAD && liveNow.max_seq === null,
  '(the guest-token floor: a link shared today cannot read yesterday)');

const liveAll = minted(HEAD, { mode: 'live', includeHistory: true });
check('a live link asked for the history behind it starts at the beginning',
  liveAll.min_seq === 0 && liveAll.max_seq === null);

const record = minted(HEAD, { mode: 'frozen', includeHistory: true });
check('a frozen link is everything up to the moment it was minted',
  record.min_seq === 0 && record.max_seq === HEAD);

const empty = shareWindow(HEAD, { mode: 'frozen', includeHistory: false });
check('a frozen link that also starts now is refused, not minted',
  empty.ok === false,
  '(both ends in the same place: it could never show anything)');
check('the refusal says how to get a link that works',
  empty.ok === false && /history|live/.test(empty.message));
const nothingYet = shareWindow(0, { mode: 'frozen', includeHistory: true });
check('a frozen link on a room where nothing has been said is refused too',
  nothingYet.ok === false);
check('a live link on an empty room is fine',
  minted(0, { mode: 'live', includeHistory: false }).min_seq === 0,
  '(a room shared before it starts is the normal way to share a new one)');

// The head comes back from `max(id)::text`, and an empty room gives null.
check('a head arriving as text is a number, not a string',
  minted('40', { mode: 'live', includeHistory: false }).min_seq === 40);
check('no head at all is the beginning',
  minted(null, { mode: 'live', includeHistory: false }).min_seq === 0 &&
  minted(undefined, { mode: 'live', includeHistory: false }).min_seq === 0);

// --- the floor holds on every read, not only at creation --------------------
const live = { min_seq: '4120', max_seq: null };
const frozen = { min_seq: '0', max_seq: '4120' };
check('a read with no cursor starts at the floor', shareFloor(live, undefined) === 4120);
check('a cursor below the floor does not get underneath it',
  shareFloor(live, 12) === 4120,
  '(this is the whole guest-token floor: it is a permission, not a default)');
check('a cursor above the floor is honoured', shareFloor(live, 4200) === 4200);
for (const bad of ['abc', '', '-1', -1, NaN, Infinity, null, {}, '4120; drop table']) {
  check(`a cursor of ${JSON.stringify(String(bad))} falls back to the floor`,
    shareFloor(live, bad) === 4120);
}

// --- where a read stops, and whether to come back ---------------------------
const page = (share, over) => shareCursor(share, { since: 0, lastId: null, count: 0, limit: 200, ...over });

check('a live read that returned messages carries on from the last one',
  JSON.stringify(page(live, { since: 4120, lastId: 4130, count: 10 })) === JSON.stringify({ cursor: 4130, done: false }));
check('a live read that returned nothing keeps its place and is never done',
  JSON.stringify(page(live, { since: 4130, lastId: null, count: 0 })) === JSON.stringify({ cursor: 4130, done: false }),
  '(the message it is waiting for has not been said yet)');
check('a full live page carries on from the last row, with more below it',
  JSON.stringify(page(live, { since: 4120, lastId: 4320, count: 200 })) === JSON.stringify({ cursor: 4320, done: false }));

check('a short frozen page has read the window to its end',
  JSON.stringify(page(frozen, { since: 0, lastId: 90, count: 90 })) === JSON.stringify({ cursor: 4120, done: true }),
  '(nothing below the ceiling is left, so the viewer stops asking)');
check('a full frozen page below the ceiling is not done',
  JSON.stringify(page(frozen, { since: 0, lastId: 200, count: 200 })) === JSON.stringify({ cursor: 200, done: false }));
check('a full frozen page that lands exactly on the ceiling is done',
  JSON.stringify(page(frozen, { since: 3920, lastId: 4120, count: 200 })) === JSON.stringify({ cursor: 4120, done: true }));
check('a frozen read that returned nothing is done rather than polling forever',
  JSON.stringify(page(frozen, { since: 4120, lastId: null, count: 0 })) === JSON.stringify({ cursor: 4120, done: true }));
check('a cursor already past the ceiling is not dragged backwards',
  JSON.stringify(page(frozen, { since: 9000, lastId: null, count: 0 })) === JSON.stringify({ cursor: 9000, done: true }));
check('a frozen link with an empty window is done immediately',
  page({ min_seq: '4120', max_seq: '4120' }, { since: 0, lastId: null, count: 0 }).done === true);

// --- the ceiling is applied in SQL, not just described in TypeScript ---------
const shareLib = read('../src/lib/share.ts');
check('the message query is bounded above as well as below',
  /m\.id > \$2 and \(\$3::bigint is null or m\.id <= \$3::bigint\)/.test(shareLib),
  '(a ceiling that is not in the where clause is a frozen link serving live messages)');
check('the query takes its bounds from the same two functions the rest of this uses',
  /shareFloor\(share, since\), shareCeiling\(share\)/.test(shareLib));

const publicRoute = read('../src/app/api/share/[token]/messages/route.ts');
check('the public route reports the mode and where the read stopped',
  /shareCursor\(share, \{/.test(publicRoute) && /mode: shareMode\(share\)/.test(publicRoute),
  '(a viewer cannot tell a finished frozen window from a quiet room without being told)');

// --- the page offers only windows that exist --------------------------------
// A frozen link that starts now is refused, so it must not be offerable: a form
// that leads to a refusal is a form nobody can use.
const chatPage = read('../src/app/chat/[room]/page.tsx');
const options = [...chatPage.matchAll(/<option value="([a-z_]+)">/g)].map((m) => m[1]);
check('the form offers three windows', options.length === 3, `(${options.join(', ')})`);
for (const picked of options) {
  const mode = picked === 'frozen' ? 'frozen' : 'live';
  const w = shareWindow(HEAD, { mode, includeHistory: picked !== 'live' });
  check(`the "${picked}" option mints a link that can show something`, w.ok === true);
}

const actions = read('../src/app/actions.ts');
check('the page mints its link through the same window function the API uses',
  /shareWindow\(head\?\.m, \{ mode, includeHistory: picked !== 'live' \}\)/.test(actions));
check('the page reports a refused window instead of minting a dead link',
  /if \(!chosen\.ok\) redirect\(`\/chat\/\$\{room\}\?e=/.test(actions));

const apiRoute = read('../src/app/api/v1/chat/rooms/[room]/share/route.ts');
check('the API validates `mode` against the list rather than trusting the body',
  /enumRefusal\('mode', input\.mode, SHARE_MODES\)/.test(apiRoute));
check('the API refuses an empty window rather than widening it to the archive',
  /fail\(400, 'empty_share_window'/.test(apiRoute),
  '(quietly turning "frozen from now" into "the whole room" publishes history nobody asked for)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall share window checks passed');
process.exit(failures ? 1 : 0);
