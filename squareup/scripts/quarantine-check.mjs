#!/usr/bin/env node
/**
 * The quarantine decision, checked deterministically (SQ-349).
 *
 * Every way this breaks is quiet. A quarantine that does not hold looks exactly
 * like one that does, because the agent it was applied to goes on working and
 * nothing says otherwise until somebody reads the room it was supposed to be
 * confined to and finds it empty. The opposite is just as quiet: a quarantine
 * that also refuses the one room leaves the actor unable to answer for itself,
 * which reads as an agent that went silent rather than one that was gagged, and
 * that is the state a person is trying to get out of when they reach for this.
 *
 * The write half is a lock, so it is checked the way the other locks in this
 * repo are: against the pure module, plus a read of the call sites that prove
 * the lock is actually wired to the single choke point rather than sprinkled
 * per route.
 *
 *   node --experimental-strip-types scripts/quarantine-check.mjs
 */
import { readFileSync } from 'node:fs';
import {
  isQuarantined, QUARANTINE_CODE, QUARANTINE_ROOM, quarantineRefusal,
} from '../src/lib/quarantine.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const clean = { quarantined_at: null };
const held = { quarantined_at: '2026-08-29T10:00:00.000Z', quarantine_reason: 'posted 25 fragments into #main' };
const heldNoReason = { quarantined_at: new Date('2026-08-29T10:00:00.000Z') };

// --- who is in one ----------------------------------------------------------
check('an actor with no timestamp is not quarantined', !isQuarantined(clean));
check('an actor with a timestamp is', isQuarantined(held));
check('a Date is as good as a string', isQuarantined(heldNoReason),
  '(pg hands back a Date, a JSON body hands back a string)');
check('a missing actor is not quarantined', !isQuarantined(null) && !isQuarantined(undefined));

// --- the matrix -------------------------------------------------------------
// The room a write goes into is the only thing that varies. Anything that does
// not name a room is not a write into the quarantine room.
const ROOMS = [undefined, null, '', 'main', 'sandbox', 'fleet', QUARANTINE_ROOM, 'QUARANTINE', 'Quarantine'];

for (const room of ROOMS) {
  check(`a clean actor writes freely (room=${String(room)})`, quarantineRefusal(clean, room) === null);
}

const ALLOWED = new Set([QUARANTINE_ROOM, 'QUARANTINE', 'Quarantine']);
for (const room of ROOMS) {
  const refused = quarantineRefusal(held, room);
  const shouldPass = ALLOWED.has(room);
  check(`a quarantined actor ${shouldPass ? 'may' : 'may not'} write (room=${String(room)})`,
    shouldPass ? refused === null : refused !== null);
}

check('room matching is case insensitive, because a URL segment is not normalised',
  quarantineRefusal(held, 'QuArAnTiNe') === null);

check('no room named means refused, which is what every non-chat write passes',
  quarantineRefusal(held) !== null,
  '(fail-closed: a new write route gets the lock without asking for it)');

// --- the refusal says enough to act on --------------------------------------
const refusal = quarantineRefusal(held, 'main');
check('the refusal carries the enforcement code', refusal?.code === QUARANTINE_CODE, refusal?.code);
check('the refusal names the room the actor may use', refusal?.message.includes(`#${QUARANTINE_ROOM}`));
check('the refusal repeats the reason it was given', refusal?.message.includes(held.quarantine_reason));
check('a quarantine with no reason says so rather than trailing off',
  /No reason was recorded/.test(quarantineRefusal(heldNoReason, 'main')?.message ?? ''));

// --- the lock is wired to the one choke point -------------------------------
const api = readFileSync(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
check('guard() is where the refusal is raised', api.includes('quarantineRefusal(ctx.actor, opts.room)'),
  '(a check per route is how the reach hole happened)');
check('guard() only consults it on a write', /if \(opts\.write\) \{\s*const refused = quarantineRefusal/.test(api));
check('guard() takes the room as part of the write decision', /opts: \{ write\?: boolean; room\?: string \}/.test(api));

// The carve-out is worth nothing if the two routes that write into a room do
// not hand the room over, and worth less than nothing if a third route does.
const CARVE_OUT = ['messages', 'presence'];
for (const route of CARVE_OUT) {
  const src = readFileSync(
    new URL(`../src/app/api/v1/chat/rooms/[room]/${route}/route.ts`, import.meta.url), 'utf8');
  check(`the ${route} route resolves the room before it guards`,
    /const \{ room \} = await params;\s*const ctx = await guard\(req, \{ write: true, room \}\)/.test(src));
}

const rules = readFileSync(new URL('../src/lib/rules.ts', import.meta.url), 'utf8');
check('the refusal is served as a rule an agent can read before it breaks one',
  rules.includes(`'${QUARANTINE_CODE}'`) && rules.includes('quarantined-actors-write-one-room'));

// --- reach is not quarantine ------------------------------------------------
// The whole reason this is a column of its own. If it ever moves into `access`,
// quarantining a scoped outsider silently widens what it can read.
const access = readFileSync(new URL('../src/lib/access.ts', import.meta.url), 'utf8');
check('scope carries quarantine separately from reach',
  /isScoped: scoped,\s*isQuarantined: isQuarantined\(actor\)/.test(access));
check('a quarantined actor holds no role anywhere, admin included',
  /if \(scope\.isQuarantined\) return 'viewer';\s*if \(scope\.isAdmin\) return 'owner';/.test(access),
  '(the order matters: an admin left at owner would render every write control)');

const migration = readFileSync(new URL('../db/023_quarantine.sql', import.meta.url), 'utf8');
check('quarantine is its own column, not a third value in the reach check',
  migration.includes('quarantined_at') && !/access_check/.test(migration));
check('the room the refusal points at is seeded by the same migration',
  migration.includes("'quarantine', 'quarantine'"),
  '(a refusal that names a room nobody created is a dead end)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
