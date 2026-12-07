#!/usr/bin/env node
/**
 * One module owns SIGINT/SIGTERM, and its drain behaves (#192, SQ-1608).
 *
 * This was verify-cleanup-check.mjs. The verify no longer restores into the live
 * database (SQ-1608), so the schema-drop and headroom halves of that check went
 * with the code they guarded. What stays is not about the verify at all:
 * scripts/lib/tmpdir.mjs still registers the temp-dir cleanup through
 * scripts/lib/exit-hooks.mjs, and a cancelled job (which this repo cancels
 * routinely) must still run it.
 *
 *   1. ONE owner of SIGINT/SIGTERM. Two modules each installing a handler that
 *      calls process.exit() is one cleanup, not two: Node runs every listener
 *      and the first to exit ends the process.
 *   2. The drain: LIFO order, a throwing hook does not stop the next, a hanging
 *      hook is abandoned at its deadline.
 *
 * No database, no bucket, no token.
 *
 *   node scripts/exit-hooks-check.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { drainForCheck, installSignalExit, onSignalExit } from './lib/exit-hooks.mjs';

let failures = 0;
const fail = (what, why) => { failures++; console.error(`FAIL  ${what}\n      ${why}`); };
const ok = (what) => console.log(`ok    ${what}`);
const check = (what, cond, why) => { if (cond) ok(what); else fail(what, why); };

const SCRIPTS_DIR = fileURLToPath(new URL('.', import.meta.url));

// ---- 1. one owner of the termination signals -------------------------------

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

/**
 * Comments stripped before the scan, because a comment mentioning the thing is
 * not the thing. tmpdir.mjs explains in prose why a module must not install its
 * own `process.on('SIGTERM', ... process.exit())`, and an unstripped scan reads
 * that explanation as the offence it warns against. #344 learned this on three
 * routes whose only mention of guard() was a comment saying guard().
 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/**
 * The call's own extent, by balancing parentheses from the match, so "does this
 * handler terminate the process" is asked of THAT handler and not of whatever
 * happens to be written under it.
 */
function callBody(src, from) {
  let depth = 0;
  for (let i = src.indexOf('(', from); i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(from, i + 1);
  }
  return src.slice(from);
}

{
  const OWNER = join('lib', 'exit-hooks.mjs');
  const INSTALL = /process\.on\(\s*['"`]SIG(?:INT|TERM)['"`]/g;
  const offenders = [];
  let scanned = 0;
  const SELF = 'exit-hooks-check.mjs';
  for (const file of walk(SCRIPTS_DIR)) {
    const rel = relative(SCRIPTS_DIR, file);
    // The owner is allowed to install them, and this file carries the forbidden
    // shape as a fixture one line below, which is the only way to prove the
    // scan can still see it.
    if (rel === OWNER || rel === SELF) continue;
    scanned++;
    const src = stripComments(readFileSync(file, 'utf8'));
    for (const m of src.matchAll(INSTALL)) {
      // A handler that only sets a flag is cooperative and harmless: the loop
      // it belongs to notices and returns. The one that cannot be allowed
      // outside the owner is a handler that ENDS the process, because that is
      // what runs before, and instead of, every cleanup registered after it.
      if (/process\.(exit|kill|abort)\(/.test(callBody(src, m.index))) offenders.push(`scripts/${rel}`);
    }
  }
  check(`no script outside scripts/${OWNER} ends the process from its own signal handler (${scanned} files scanned)`,
    offenders.length === 0,
    `${offenders.join(', ')} does. A second handler that exits does not add a cleanup, it cancels every `
    + 'cleanup registered after it. Register through onSignalExit instead.');

  // And the scan has to be able to see one. A stripper or a balancer that
  // swallowed everything would report a clean tree forever.
  const PLANTED = "process.on('SIGTERM', () => { cleanup(); process.exit(143); });";
  check('the scan recognises the pattern it forbids',
    /process\.(exit|kill|abort)\(/.test(callBody(stripComments(PLANTED), stripComments(PLANTED).search(INSTALL))),
    'the scan does not match a handler that plainly calls process.exit, so it would pass any tree');

  // The owner has to actually install them, or the whole chain is a no-op and
  // a killed run runs no cleanup at all, which is the #292 leak again. Asked of
  // the running process rather than of the source: the handlers above were
  // installed by registering a hook, which is the path every caller takes, and
  // a source scan would have to know how exit-hooks spells its own loop.
  installSignalExit();
  check('installing the shared handler installs a real listener for both signals',
    process.listenerCount('SIGINT') > 0 && process.listenerCount('SIGTERM') > 0,
    `SIGINT ${process.listenerCount('SIGINT')}, SIGTERM ${process.listenerCount('SIGTERM')}; with no listener `
    + 'Node kills the process outright on either signal and no cleanup in the program runs at all');
}

// ---- 2. the drain: order, a throwing hook, a hanging hook ------------------

{
  const ran = [];
  onSignalExit('first', () => { ran.push('first'); });
  onSignalExit('second', () => { ran.push('second'); });
  await drainForCheck();
  check('hooks run most recently registered first',
    ran.join(',') === 'second,first',
    `ran ${JSON.stringify(ran)}; LIFO is what puts the database copy ahead of the temp dir on the one path that has both`);
}
{
  const ran = [];
  onSignalExit('throws', () => { throw new Error('boom'); });
  onSignalExit('after the throw', () => { ran.push('after'); });
  await drainForCheck();
  check('a hook that throws does not stop the next one',
    ran.join(',') === 'after',
    'the drain abandoned the remaining hooks after one threw, so a failed temp-dir removal would skip the schema drop');
}
{
  const ran = [];
  onSignalExit('hangs', () => new Promise(() => {}), { deadlineMs: 50 });
  onSignalExit('after the hang', () => { ran.push('after'); });
  const started = Date.now();
  await drainForCheck();
  const took = Date.now() - started;
  check('a hook that hangs is abandoned at its deadline and the next still runs',
    ran.join(',') === 'after' && took < 2000,
    `ran ${JSON.stringify(ran)} after ${took}ms; a cleanup waiting on a dead pooler must not spend the `
    + 'whole cancellation budget, because SIGKILL arrives about ten seconds in either way');
}

if (failures) {
  console.error(`\nexit-hooks-check: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nexit-hooks-check: OK');
