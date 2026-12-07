// SQ-804. A probe must not create real tickets in a real project.
//
// `archive-probe`, `lost-update-probe` and `rbac-probe` each created a real SQ
// issue and hard-deleted it, on every deploy and every preview, against the
// production database. SQ holds live issues spread across numbers 1 to 800-odd,
// so roughly 714 SQ numbers have been allocated and destroyed by probes.
//
// None of them echoed, which is why none produced the SQ-799 symptom, so this is
// untidiness rather than harm. But it is untidiness that spends the number space
// people navigate by, and it deleted the rows SQ-805 is about.
//
// `npm run check:probe-isolation` will not catch a regression here, by design:
// its rule is the echo precondition and these do not meet it. Hence this.
//
// The rule for a migrated probe: stand up a throwaway project with
// createProbeProject, work in it, and drop it in a `finally`. Never name a real
// project.
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()

// Probes that must already be on a throwaway project.
const MIGRATED = [
  'scripts/archive-probe.mjs',
  'scripts/lost-update-probe.mjs',
  'scripts/echo-probe.mjs',
  'scripts/rbac-probe.mjs',
]

// Not yet migrated, and named here rather than left out silently. A probe listed
// here is still spending real issue numbers on every deploy. Remove it from this
// list when it moves, which is what makes the list shrink instead of rot.
// Empty is the goal state, not a reason to delete the list: the next probe
// that lands unmigrated belongs here, named, rather than left out silently.
const PENDING = [
]

// A probe has no business naming any of these.
const REAL_PROJECTS = ['SQ', 'CC', 'CAVER']

let failed = 0
const fail = (msg) => { failed += 1; console.error('FAIL  ' + msg) }

for (const rel of MIGRATED) {
  const full = join(ROOT, rel)
  if (!existsSync(full)) {
    fail(`${rel} is listed as migrated but does not exist. Either it was renamed and this list did not follow, or the list is stale.`)
    continue
  }
  const src = readFileSync(full, 'utf8')

  // A CALL, not the import line. `src.includes('dropProbeProject')` is satisfied
  // by `import { dropProbeProject }` alone, so a probe that imports it and never
  // calls it would pass. Found by mutation testing this check, not by reading it.
  if (!/createProbeProject\s*\(/.test(src)) {
    fail(`${rel} does not call createProbeProject. A probe that works in a real project spends real issue numbers on every deploy.`)
  }
  if (!/dropProbeProject\s*\(/.test(src)) {
    fail(`${rel} does not call dropProbeProject. A probe project that outlives its run is worse than the ticket it replaced.`)
  }
  if (!/finally\s*\{[\s\S]*dropProbeProject/.test(src)) {
    fail(`${rel} drops its probe project outside a finally, so a failing assertion leaks the project.`)
  }

  for (const key of REAL_PROJECTS) {
    // A quoted project key, i.e. one being passed somewhere, not the word in prose.
    const quoted = new RegExp(`['"\`]${key}['"\`]`)
    if (quoted.test(src)) {
      fail(`${rel} still names the real project ${key}. Work in the throwaway project instead; if this is an assertion about ${key}, it needs rewriting to be about the probe project.`)
    }
  }
}

for (const [rel, why] of PENDING) {
  if (!existsSync(join(ROOT, rel))) continue
  const src = readFileSync(join(ROOT, rel), 'utf8')
  if (src.includes('createProbeProject')) {
    fail(`${rel} is on a throwaway project now, so move it from PENDING to MIGRATED in this file. A pending list that outlives the work stops meaning anything.`)
  } else {
    console.log(`PENDING  ${rel}: still creates real tickets. ${why}`)
  }
}

console.log(`${MIGRATED.length} migrated probe(s) checked, ${PENDING.length} still pending`)

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`)
  process.exit(1)
}
console.log('every migrated probe works in a project it created and drops')
