#!/usr/bin/env node
/**
 * Every check/backup/restore script's temp dir goes through
 * scripts/lib/tmpdir.mjs now (#292): a bare mkdtempSync is exactly how three
 * scripts leaked 24 GB onto the runner's docker disk, each in its own way
 * (never removed at all, cleanup past an unreached failure path, removed only
 * in a finally a killed run never runs). This is the check that stops a fourth
 * one from being written the same way.
 *
 * Two halves:
 *
 *   1. Static: scan every scripts/**\/*.mjs OTHER than scripts/lib/tmpdir.mjs
 *      for a direct mkdtemp/mkdtempSync call. The helper is the only file
 *      allowed to call it.
 *   2. Dynamic: exercise the helper itself. A fn that throws inside
 *      withTempDir still leaves no dir behind, and a dir registered with
 *      claimTempDir is removed by the process exit handler even when the
 *      caller never reaches its own cleanup, simulated here by emitting
 *      'exit' rather than waiting for a real one.
 *
 *   node scripts/tmpdir-check.mjs
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimTempDir, withTempDir } from './lib/tmpdir.mjs';

let failures = 0;
const fail = (msg) => { failures++; console.error('FAIL  ' + msg); };
const ok = (msg) => console.log('ok    ' + msg);

const SCRIPTS_DIR = fileURLToPath(new URL('.', import.meta.url));
const HELPER_REL = join('lib', 'tmpdir.mjs');

// ---- 1. static scan --------------------------------------------------------

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const CALL = /\bmkdtemp(?:Sync)?\s*\(/;
let scanned = 0;
for (const file of walk(SCRIPTS_DIR)) {
  const rel = relative(SCRIPTS_DIR, file);
  if (rel === HELPER_REL) continue;
  scanned++;
  if (CALL.test(readFileSync(file, 'utf8'))) {
    fail(`scripts/${rel} calls mkdtemp/mkdtempSync directly; route it through `
      + `scripts/lib/tmpdir.mjs (withTempDir or claimTempDir) instead`);
  }
}
if (!failures) ok(`no direct mkdtemp/mkdtempSync call outside scripts/${HELPER_REL} (${scanned} files scanned)`);

// ---- 2. withTempDir: a throwing fn still leaves no dir behind --------------

{
  let dirSeen = '';
  let threw = '';
  try {
    await withTempDir('tmpdir-check-throw-', async (dir) => {
      dirSeen = dir;
      if (!existsSync(dir)) throw new Error(`withTempDir handed fn a dir that does not exist: ${dir}`);
      throw new Error('boom');
    });
  } catch (e) {
    threw = e.message;
  }
  if (threw !== 'boom') fail(`withTempDir did not propagate fn's own throw: got ${JSON.stringify(threw)}`);
  else if (existsSync(dirSeen)) fail(`withTempDir left ${dirSeen} behind after fn threw`);
  else ok('withTempDir removes its dir even when fn throws');
}

// ---- 3. claimTempDir: the exit handler sweeps a dir the caller never released ----

{
  const { dir } = claimTempDir('tmpdir-check-exit-');
  if (!existsSync(dir)) {
    fail(`claimTempDir did not create ${dir}`);
  } else {
    // No real exit here: 'exit' listeners only run synchronous cleanup, which
    // is exactly what cleanupRegistered does, so emitting the event is
    // equivalent to letting the process actually die without calling
    // release() first (a killed run, or a throw above any try/finally).
    process.emit('exit', 0);
    if (existsSync(dir)) fail(`claimTempDir's registered dir survived a simulated process exit: ${dir}`);
    else ok("claimTempDir's dir is swept by the process exit handler when release() is never called");
  }
}

// ---- 4. release() semantics, including --keep (backup.mjs) ----------------

{
  const { dir, release } = claimTempDir('tmpdir-check-release-');
  release();
  if (existsSync(dir)) fail(`release() left ${dir} behind`);
  else ok('release() removes the dir');
}
{
  const { dir, release } = claimTempDir('tmpdir-check-keep-');
  release({ keep: true });
  if (!existsSync(dir)) {
    fail(`release({ keep: true }) removed ${dir}; --keep must leave it on disk`);
  } else {
    ok('release({ keep: true }) leaves the dir on disk, for a script\'s own --keep flag');
    rmSync(dir, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\ntmpdir-check: all checks passed');
