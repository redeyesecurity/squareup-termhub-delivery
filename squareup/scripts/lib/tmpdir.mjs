/**
 * One way to make and remove a scratch temp dir, for every check/backup/restore
 * script under scripts/ (#292).
 *
 * Three sites each rolled their own mkdtempSync and each leaked it a different
 * way: netlify-build-check.mjs never removed its dir at all, restore-schema.mjs's
 * cleanup lived past a failure path that did not reach it, and backup.mjs only
 * removed its dir in a `finally` a killed process never runs. 274 sq808-check-*
 * dirs plus the restore and backup leftovers filled the runner's docker disk to
 * ENOSPC and took a push CI run down with it.
 *
 * Two shapes, because the call sites need two different lifetimes:
 *
 *   withTempDir(prefix, fn)   the dir exists only for the span of one async
 *                             call. Always removed in a finally, fn's return
 *                             value or throw passed through.
 *
 *   claimTempDir(prefix)      the dir has to outlive a single function, or the
 *                             caller has its own --keep escape hatch
 *                             (backup.mjs). Returns { dir, release }; the dir
 *                             is registered so a process 'exit' (which the
 *                             shared SIGINT/SIGTERM handler in
 *                             exit-hooks.mjs reaches as well) removes anything
 *                             still registered, which is the backstop a
 *                             `finally` cannot be when the process is killed
 *                             before it runs. `release()` removes the dir and
 *                             unregisters it; `release({ keep: true })`
 *                             unregisters WITHOUT removing, for --keep.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installSignalExit } from './exit-hooks.mjs';

const registered = new Set();
let handlersInstalled = false;

function removeQuietly(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function cleanupRegistered() {
  for (const dir of registered) removeQuietly(dir);
  registered.clear();
}

function installHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on('exit', cleanupRegistered);
  // SIGINT/SIGTERM have no default Node handler that runs 'exit' cleanup for
  // us, so the shared handler in exit-hooks.mjs catches each, lets every
  // registered cleanup in the program run, and exits with the code a killed
  // process is expected to report, which is what triggers the sweep above.
  //
  // It is shared rather than installed here because this module is not the
  // only one with something to do on the way out, and a second module
  // installing its own `process.on('SIGTERM', ... process.exit())` does not
  // add a cleanup, it cancels one: whichever listener runs first ends the
  // process (#192).
  installSignalExit();
}

/**
 * Make a temp dir under the given prefix, run `fn(dir)`, remove the dir in a
 * finally regardless of what `fn` does. Use this whenever the dir's whole life
 * fits inside one call.
 */
export async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    removeQuietly(dir);
  }
}

/**
 * Make a temp dir and hand back { dir, release }. The dir is registered so it
 * is still removed if the caller never reaches its own cleanup (thrown before
 * a try, or the process is killed): the 'exit' handler (and the caught
 * SIGINT/SIGTERM) sweeps anything still registered.
 *
 * release({ keep: true }) unregisters without removing, for a script's own
 * --keep flag (backup.mjs). Idempotent: a second call is a no-op.
 */
export function claimTempDir(prefix) {
  installHandlers();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  registered.add(dir);
  let released = false;
  const release = ({ keep = false } = {}) => {
    if (released) return;
    released = true;
    registered.delete(dir);
    if (!keep) removeQuietly(dir);
  };
  return { dir, release };
}
