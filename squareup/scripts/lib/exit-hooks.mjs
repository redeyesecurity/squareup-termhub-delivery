/**
 * One owner of SIGINT and SIGTERM for the scripts under scripts/ (#192).
 *
 * WHY THIS EXISTS. Two modules each doing `process.on('SIGTERM', () => {
 * cleanup(); process.exit(143); })` is not two cleanups, it is one: Node runs
 * every listener for the signal, in registration order, and the first one to
 * call `process.exit` ends the process before the rest have run. Whichever
 * module was imported first silently wins. scripts/lib/tmpdir.mjs installed
 * such a handler at the top of backup.mjs, so the end-of-run drop of the verify
 * schema, registered later, would never have run on a cancelled job: the leak
 * #192 asks to close would have stayed open with every line of the fix present
 * and green.
 *
 * So: one place installs the handlers, everything else registers what it needs
 * doing on the way out, and the exit happens once, after the registered work.
 *
 * AWAITED, WITH A DEADLINE. A temp dir is removed synchronously; a `drop schema
 * ... cascade` is a round trip to a database that may be the reason the run is
 * dying. Each hook therefore gets its own deadline and the drain moves on when
 * it passes. The budget is small on purpose: GitHub cancels a job with SIGINT,
 * waits about 7.5 seconds, sends SIGTERM, waits about 2.5 more, then SIGKILL.
 * A cleanup that needs longer than that does not get longer than that, it gets
 * cut off, so the deadline is the honest version of the time available.
 *
 * LIFO, because the thing claimed most recently is usually the thing that
 * costs the most to leave behind, and on the only path that has two hooks today
 * that ordering puts the database copy ahead of the temp dir.
 *
 * A SECOND SIGNAL EXITS AT ONCE. Someone sending it twice means it, and the
 * alternative is a process that looks stuck in the one state where a person is
 * already trying to stop it.
 */

/** @type {Array<{ name: string, fn: () => unknown, deadlineMs: number }>} */
const hooks = [];
let installed = false;
let draining = false;

const SIGNAL_EXIT_CODE = { SIGINT: 130, SIGTERM: 143 };

/**
 * Install the shared SIGINT/SIGTERM handlers. Idempotent, and safe to call from
 * any module that needs the process to exit CLEANLY on a signal: neither signal
 * has a default Node handler that runs 'exit' listeners, so without this a
 * killed process skips every `process.on('exit')` sweep in the program.
 */
export function installSignalExit() {
  if (installed) return;
  installed = true;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (draining) { process.exit(SIGNAL_EXIT_CODE[signal]); return; }
      draining = true;
      // Not awaited by anything: the handler's own promise is what keeps the
      // loop alive until the exit below, which is the only way to await
      // anything from a signal handler at all.
      drain(signal).then(() => process.exit(SIGNAL_EXIT_CODE[signal]));
    });
  }
}

/**
 * Register `fn` to run on SIGINT/SIGTERM before the process exits, returning an
 * unregister function for the ordinary path where the caller cleaned up itself.
 *
 * `fn` may be async and may throw: a cleanup that fails must not stop the next
 * one, and the whole point is that this runs when something has already gone
 * wrong. It is reported and skipped.
 */
export function onSignalExit(name, fn, { deadlineMs = 5000 } = {}) {
  installSignalExit();
  const hook = { name, fn, deadlineMs };
  hooks.push(hook);
  return () => {
    const at = hooks.indexOf(hook);
    if (at >= 0) hooks.splice(at, 1);
  };
}

/** Run every hook, most recently registered first, each under its own deadline. */
async function drain(signal) {
  const pending = hooks.splice(0).reverse();
  for (const { name, fn, deadlineMs } of pending) {
    try {
      let timer;
      const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve('deadline'), deadlineMs); });
      const outcome = await Promise.race([Promise.resolve().then(fn), deadline]);
      clearTimeout(timer);
      if (outcome === 'deadline') {
        console.error(`[exit] ${signal}: ${name} did not finish within ${deadlineMs}ms, leaving it`);
      }
    } catch (err) {
      console.error(`[exit] ${signal}: ${name} failed: ${String(err?.message ?? err).slice(0, 200)}`);
    }
  }
}

/**
 * For checks: run the drain as a signal would, without killing the test
 * process. Returns once every hook has run or passed its deadline.
 */
export async function drainForCheck(signal = 'SIGTERM') {
  await drain(signal);
}
