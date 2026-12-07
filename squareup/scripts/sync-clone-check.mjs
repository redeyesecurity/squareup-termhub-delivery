#!/usr/bin/env node
/**
 * The shipper launchd jobs fast-forward the clone they run from before each run
 * (SQ-1737, #381).
 *
 *   node scripts/sync-clone-check.mjs
 *
 * No network: every case runs scripts/sync-clone.sh for real against a throwaway
 * bare "origin" and a clone of it in a temp dir, with a copy of the script inside
 * the clone, because the script finds its repo from its own path.
 *
 *   1. A clean clone on main behind origin is fast-forwarded, and npm ci runs only
 *      when package-lock.json changed in that fast-forward.
 *   2. It never moves a clone it should not: tracked changes, another branch, or a
 *      history that cannot fast-forward are each left exactly where they were.
 *   3. It always exits 0, including when the fetch fails, so a sync that cannot
 *      happen never stops the shipper behind it.
 *   4. A held lock skips the run, and a stale one is taken over.
 *   5. A relative invocation is refused (the script must not need the cwd).
 *   6. Both plists in tools/launchd call it by absolute path, joined with `;`,
 *      before doppler.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimTempDir } from './lib/tmpdir.mjs';

let failures = 0;
const check = (what, cond, why = '') => {
  if (cond) console.log(`ok    ${what}`);
  else { failures++; console.error(`FAIL  ${what}${why ? `\n      ${why}` : ''}`); }
};
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const SCRIPT = root('scripts/sync-clone.sh');

// HERMETIC: no global or system git config and no hooks reach the rig. A runner's
// own hooks or settings (a pre-push hook, a credential helper) made a push to the
// local bare origin fail silently on one CI runner and pass on another.
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0' };
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: status ${r.status} ${r.error || ''} ${r.stderr} ${r.stdout}`);
  return r.stdout.trim();
};

/** origin (bare) + a seed worktree that pushes to it + the clone under test. */
function rig() {
  // Through the helper (#292): a killed run still has its dir removed on exit.
  const { dir, release } = claimTempDir('sync-clone-');
  const origin = join(dir, 'origin.git');
  const seed = join(dir, 'seed');
  const clone = join(dir, 'clone');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(seed, 'package-lock.json'), '{"v":1}\n');
  writeFileSync(join(seed, 'a.txt'), '1\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'one'); git(seed, 'push', '-q', 'origin', 'main');
  git(dir, 'clone', '-q', '-b', 'main', origin, clone);
  mkdirSync(join(clone, 'scripts'), { recursive: true });
  copyFileSync(SCRIPT, join(clone, 'scripts', 'sync-clone.sh'));
  // The copy is untracked, which is what --untracked-files=no is for.
  const push = (file, body, msg) => {
    writeFileSync(join(seed, file), body); git(seed, 'add', file); git(seed, 'commit', '-q', '-m', msg);
    git(seed, 'push', '-q', 'origin', 'main');
  };
  const run = (env = {}, script = join(clone, 'scripts', 'sync-clone.sh')) =>
    spawnSync('bash', [script], { cwd: tmpdir(), encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV, SYNC_CLONE_NPM: `touch ${join(dir, 'npm-ran')}`, ...env } });
  const npmRan = () => existsSync(join(dir, 'npm-ran'));
  const resetNpm = () => rmSync(join(dir, 'npm-ran'), { force: true });
  const head = () => git(clone, 'rev-parse', 'HEAD');
  const originHead = () => git(seed, 'rev-parse', 'HEAD');
  return { dir, clone, push, run, npmRan, resetNpm, head, originHead, done: release };
}

// 1. fast-forward, and npm ci only when the lockfile moved
{
  const r = rig();
  r.push('a.txt', '2\n', 'code only');
  let res = r.run();
  check('a clean clone on main behind origin is fast-forwarded', r.head() === r.originHead(), res.stderr);
  check('exit 0 after a fast-forward', res.status === 0, `status ${res.status}`);
  check('npm ci does not run when package-lock.json did not change', !r.npmRan());
  r.push('package-lock.json', '{"v":2}\n', 'lockfile');
  res = r.run();
  check('a lockfile change runs npm ci', r.npmRan() && r.head() === r.originHead(), res.stdout + res.stderr);
  r.resetNpm();
  res = r.run();
  check('an up-to-date clone does nothing and runs no npm ci', res.status === 0 && !r.npmRan() && res.stdout === '', res.stdout);
  r.done();
}

// 2. never moves a clone it should not
{
  const r = rig();
  writeFileSync(join(r.clone, 'a.txt'), 'local edit\n');
  r.push('a.txt', '2\n', 'upstream');
  const before = r.head();
  const res = r.run();
  check('tracked changes: the clone is not moved', r.head() === before && readFileSync(join(r.clone, 'a.txt'), 'utf8') === 'local edit\n', res.stderr);
  check('tracked changes: exit 0 with a warning', res.status === 0 && /tracked changes/.test(res.stderr), res.stderr);
  r.done();
}
{
  const r = rig();
  git(r.clone, 'checkout', '-q', '-b', 'feature');
  r.push('a.txt', '2\n', 'upstream');
  const before = r.head();
  const res = r.run();
  check('another branch: the clone is not moved', r.head() === before && git(r.clone, 'rev-parse', '--abbrev-ref', 'HEAD') === 'feature');
  check('another branch: exit 0 with a warning', res.status === 0 && /not main/.test(res.stderr), res.stderr);
  r.done();
}
{
  const r = rig();
  writeFileSync(join(r.clone, 'b.txt'), 'local commit\n');
  git(r.clone, 'add', 'b.txt'); git(r.clone, 'commit', '-q', '-m', 'local only');
  r.push('a.txt', '2\n', 'upstream');
  const before = r.head();
  const res = r.run();
  check('diverged history: the clone is not moved', r.head() === before, res.stderr);
  check('diverged history: exit 0 with a warning', res.status === 0 && /cannot fast-forward/.test(res.stderr), res.stderr);
  r.done();
}

// 3. a failed fetch still exits 0
{
  const r = rig();
  const res = r.run({ SYNC_CLONE_REMOTE: 'no-such-remote' });
  check('a failed fetch exits 0 with a warning', res.status === 0 && /fetch .* failed/.test(res.stderr), `status ${res.status} ${res.stderr}`);
  r.done();
}

// 3b. a fetch that hangs is killed at the time limit, and the run still exits 0
{
  const r = rig();
  r.push('a.txt', '2\n', 'upstream');
  // ext:: runs a command as the transport; `sleep 30` is a remote that never answers.
  git(r.clone, 'remote', 'add', 'hang', 'ext::sleep 30');
  const before = r.head();
  const t0 = Date.now();
  const res = r.run({ SYNC_CLONE_REMOTE: 'hang', SYNC_CLONE_FETCH_TIMEOUT: '2',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.ext.allow', GIT_CONFIG_VALUE_0: 'always' });
  const secs = (Date.now() - t0) / 1000;
  check('a hanging fetch is killed at the limit and the run exits 0', res.status === 0 && secs < 10 && /did not finish in 2s/.test(res.stderr),
    `status ${res.status} after ${secs}s: ${res.stderr}`);
  check('a hanging fetch moves nothing', r.head() === before);
  r.done();
}

// 4. lock: held skips, stale is taken over, and the lock is released after
{
  const r = rig();
  r.push('a.txt', '2\n', 'upstream');
  const lock = join(r.clone, '.git', 'sync-clone.lock');
  mkdirSync(lock);
  const before = r.head();
  let res = r.run();
  check('a held lock skips the run', r.head() === before && res.status === 0 && /holds the lock/.test(res.stdout), res.stdout + res.stderr);
  const old = new Date(Date.now() - 3600 * 1000);
  utimesSync(lock, old, old);
  res = r.run();
  check('a stale lock is taken over and the sync runs', r.head() === r.originHead(), res.stdout + res.stderr);
  check('the lock is released after a run', !existsSync(lock));
  r.done();
}

// 5. relative invocation is refused
{
  const r = rig();
  r.push('a.txt', '2\n', 'upstream');
  const before = r.head();
  const res = spawnSync('bash', ['scripts/sync-clone.sh'], { cwd: r.clone, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  check('a relative invocation is refused and moves nothing', res.status === 0 && r.head() === before && /absolute path/.test(res.stderr), res.stderr);
  r.done();
}

// 5b. no inherited credential helper (gh, osxkeychain) is ever used
{
  const src = readFileSync(SCRIPT, 'utf8');
  check('the fetch clears every inherited credential helper', /git -C "\$REPO" -c credential\.helper= /.test(src));
  check('the token is read from the environment by name, never put on argv', /password=%s.*"\$SYNC_CLONE_GIT_TOKEN"/.test(src) && !/password=\$\{?GH_/.test(src));
}

// 6. both plists call it first, by absolute path, with `;`
const plists = readdirSync(root('tools/launchd')).filter((f) => f.endsWith('.plist'));
check('tools/launchd has the shipper plists', plists.length >= 2, plists.join(', '));
for (const f of plists) {
  const xml = readFileSync(root(`tools/launchd/${f}`), 'utf8');
  const cmd = (xml.match(/<string>([^<]*sync-clone\.sh[^<]*)<\/string>/) || [])[1] || '';
  check(`${f}: runs sync-clone.sh by absolute path, under doppler with only the git token`,
    /^doppler run -p \S+ -c \S+ --only-secrets GH_REDEYE_GIT_FINEGRAINED -- bash \/\S+\/scripts\/sync-clone\.sh; /.test(cmd), cmd);
  check(`${f}: runs nothing from ~/Documents (launchd agents are refused reads there)`,
    !/\/Documents\//.test(xml.replace(/<!--[\s\S]*?-->/g, '')), cmd);
  check(`${f}: sync comes before doppler, joined with ';' not '&&'`,
    cmd.indexOf('sync-clone.sh;') >= 0 && cmd.indexOf('sync-clone.sh;') < cmd.indexOf('doppler run -p squareup') && !/sync-clone\.sh\s*&&/.test(cmd), cmd);
}

if (failures) { console.error(`\nsync-clone-check: ${failures} failure(s)`); process.exit(1); }
console.log('\nsync-clone-check: OK');
