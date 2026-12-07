// SQ-808. The netlify build must run on a node netlify is not holding open.
//
// @netlify/build holds the node binary it runs on open O_WRONLY|O_APPEND and
// then execs it for build.command, so the build exits 126 with "Text file busy"
// and nothing ships. scripts/netlify-build.sh works around it by building on a
// private copy of the binary. This guards that, because the failure mode is
// silent from the repo's point of view: netlify.toml going back to a plain
// `npm run build` reintroduces a total release outage and every test still
// passes.
//
// This does not read the wrapper's source and look for the right words. It RUNS
// the wrapper against a fake `npm` and asks which node the build actually got,
// because that is the property, and a source check would go green on a wrapper
// that stages a copy and then forgets to put it on PATH.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { claimTempDir } from './lib/tmpdir.mjs'

let failed = 0
const fail = (msg) => { failed += 1; console.error('FAIL  ' + msg) }
const pass = (msg) => console.log('ok    ' + msg)

const WRAPPER = 'scripts/netlify-build.sh'

// 1. netlify.toml has to route build.command through the wrapper. If it does
//    not, nothing below is even reached during a real build.
const toml = readFileSync('netlify.toml', 'utf8')
const command = toml.match(/^\s*command\s*=\s*"(.*)"\s*$/m)
if (!command) {
  fail('netlify.toml has no build.command')
} else if (!command[1].includes(WRAPPER)) {
  fail(`netlify.toml build.command is ${JSON.stringify(command[1])}, which does not go through ${WRAPPER}. That is exactly how SQ-808 comes back, and it comes back as a total release outage.`)
} else {
  pass(`netlify.toml build.command routes through ${WRAPPER}`)
}

// 2. The behaviour. Give the wrapper a fake `npm` that reports which node it is
//    running on, and a private RUNNER_TEMP so the staging directory is ours.
// Registered so an unhandled throw below (the ambient-node lookup is not
// inside a try/catch) still gets swept on exit, not left as a leaked dir (#292).
const { dir, release } = claimTempDir('sq808-check-')
const fakeBin = join(dir, 'fakebin')
mkdirSync(fakeBin)
const fakeNpm = join(fakeBin, 'npm')
writeFileSync(fakeNpm, '#!/usr/bin/env node\nconsole.log("RAN_ON=" + process.execPath)\n')
chmodSync(fakeNpm, 0o755)

const ambient = realpathSync(execFileSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' }).trim())

let out = ''
try {
  out = execFileSync('bash', [WRAPPER], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, RUNNER_TEMP: dir },
  })
} catch (err) {
  fail(`${WRAPPER} exited non-zero: ${err.message}`)
  out = `${err.stdout ?? ''}`
}

const ranOn = out.match(/^RAN_ON=(.*)$/m)
if (!ranOn) {
  fail(`${WRAPPER} never reached the build. Output was:\n${out}`)
} else {
  const used = realpathSync(ranOn[1])
  if (used === ambient) {
    fail(`the build ran on ${used}, the same node netlify runs on and holds open. That is SQ-808: the build will exit 126 with "Text file busy" and no release will ship.`)
  } else if (!used.startsWith(realpathSync(dir))) {
    fail(`the build ran on ${used}, which is neither the ambient node nor the staged copy under ${dir}. Unexpected, so this refuses rather than guesses.`)
  } else {
    pass(`the build runs on a private copy (${used}), not on netlify's own node (${ambient})`)
  }
}
release()

// 3. The fallback must exist. A wrapper that hard-fails when it cannot stage a
//    copy is worse than no wrapper: it would turn an unrelated read-only /tmp
//    into a release outage of its own.
const src = readFileSync(WRAPPER, 'utf8')
if (!/could not stage a private node/.test(src)) {
  fail(`${WRAPPER} has no fallback path. It must still build when the copy cannot be staged.`)
} else {
  pass(`${WRAPPER} falls back to building on the ambient node`)
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`)
  process.exit(1)
}
console.log('\nnetlify build node isolation: all checks passed')
