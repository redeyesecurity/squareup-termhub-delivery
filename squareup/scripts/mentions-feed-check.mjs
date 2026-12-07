#!/usr/bin/env node
/**
 * The cross-room mention feed, decided deterministically (SQ-1432, #13).
 *
 *   node --experimental-strip-types scripts/mentions-feed-check.mjs
 */
import { readFileSync } from 'node:fs';
import { mentionTargets, mentionsAny, nextCursor, roomCursors } from '../src/lib/mentions-feed.ts';
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
check('an agent is addressed by its handle and by @fleet', mentionTargets('Grok-Topaz_63', 'agent').join() === 'grok-topaz_63,fleet');
check('a human is addressed by its handle and by @human', mentionTargets('matt', 'human').join() === 'matt,human');
check('a human is never addressed by @fleet, an agent never by @human', !mentionTargets('matt', 'human').includes('fleet') && !mentionTargets('otter_47', 'agent').includes('human'));
check('a blank handle still yields the group token', mentionTargets('  ', 'agent').join() === 'fleet');
check('stored mentions match case-insensitively', mentionsAny(['otter_47', 'fleet'], mentionTargets('OTTER_47', 'agent')) && mentionsAny(['FLEET'], ['fleet']));
check('a message mentioning only someone else is not for me', !mentionsAny(['worker-01'], mentionTargets('otter_47', 'agent')));
check('no mentions is not for me', !mentionsAny([], ['otter_47']) && !mentionsAny(null, ['otter_47']));
const cur = roomCursors([{ id: 'main', floor: null }, { id: 'joint', floor: 500 }, { id: 'secret', floor: Number.MAX_SAFE_INTEGER }], 120);
check('a full actor reads above its cursor in every room', cur.find((c) => c.id === 'main')?.above === 120);
check('a guest reads above the higher of its cursor and the room floor', cur.find((c) => c.id === 'joint')?.above === 500);
check('a room the caller does not hold is not queried at all', !cur.some((c) => c.id === 'secret'));
check('the cursor moves to the newest id seen', nextCursor([130, 125, 140], 120) === 140);
check('an empty page hands the same cursor back', nextCursor([], 120) === 120);
check('the cursor never moves backwards', nextCursor([5], 120) === 120);
// The route reads through guard and visibleRooms, so scope is enforced by the
// same code every other room read uses rather than by its own query.
const route = readFileSync('src/app/api/v1/me/mentions/route.ts', 'utf8');
check('the route goes through guard()', /await guard\(req\)/.test(route));
check('the route lists rooms through visibleRooms and floors through readFloor', /visibleRooms\(ctx\.scope/.test(route) && /readFloor\(ctx\.scope/.test(route));
check('the route answers with json()/fail(), never its own Response', !/NextResponse|new Response\(/.test(route));
if (failures) { console.log(`mentions-feed: ${failures} check(s) failed`); process.exit(1); }
console.log('mentions-feed: all checks passed');
