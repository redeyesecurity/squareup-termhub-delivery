// SQ-811 / SQ-806. Issue numbers come from the project counter, never from
// `max(number)`.
//
// `rbac-probe` seeded its victim issue with `coalesce(max(number), 0) + 1` and
// left `projects.next_number` alone. When the counter is in its normal state,
// `next_number == max + 1`, so the victim took exactly the number the next
// create was going to get. The API's insert then violated
// `issues_project_number_key`; a raw driver error is not an `HttpError`, so the
// route rethrew it and `POST /issues` returned **500**. Because `createIssue`
// runs in a transaction, the rollback restored the counter and the next create
// collided on the same number, so contributor, maintainer and owner all failed
// while viewer, which never creates, passed.
//
// Issue creation was down on production for every writing role, on every deploy
// this probe ran, and nothing in the repo noticed. That is what this guards.
//
// The rule is statement-scoped rather than file-scoped on purpose. A file may
// legitimately mention `max(...)` elsewhere, and the drift-proof allocator in
// model.ts deliberately does. What must never happen is an INSERT into
// squareup.issues whose own statement derives the number from `max`.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = process.cwd()
const DIRS = ['scripts', 'src']
const CODE = /\.(mjs|ts|tsx)$/
const INSERT = 'insert into squareup.issues'
// Template literals, tolerating escapes. SQL in this repo is always in one.
const LITERAL = /`(?:[^`\\]|\\[\s\S])*`/g

// This file names the phrase it looks for, so it would otherwise count itself
// as an inserter and satisfy every rule trivially.
const SELF = 'scripts/issue-number-check.mjs'

const walk = (dir, out = []) => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (name === 'node_modules' || name.startsWith('.')) continue
    if (statSync(full).isDirectory()) walk(full, out)
    else if (CODE.test(name)) out.push(full)
  }
  return out
}

let failed = 0
const fail = (msg) => { failed += 1; console.error('FAIL  ' + msg) }

const files = DIRS.flatMap((d) => walk(join(ROOT, d)))
let inserters = 0

for (const file of files) {
  const rel = relative(ROOT, file).split(sep).join('/')
  if (rel === SELF) continue
  const src = readFileSync(file, 'utf8')
  if (!src.includes(INSERT)) continue
  inserters += 1

  // Rule 1: the statement that inserts must not compute the number itself.
  for (const literal of src.match(LITERAL) ?? []) {
    if (!literal.includes(INSERT)) continue
    if (/\bmax\s*\(/i.test(literal)) {
      fail(`${rel} inserts into squareup.issues in a statement that also calls max(). ` +
        `An issue number taken from max(number) does not advance projects.next_number, ` +
        `so the next create through the API collides on issues_project_number_key and returns 500. ` +
        `Allocate with "update squareup.projects set next_number = next_number + 1 ... returning" instead.`)
    }
  }

  // Rule 2: and it must take the number from the counter somewhere.
  if (!/set\s+next_number\s*=/.test(src)) {
    fail(`${rel} inserts into squareup.issues but never touches projects.next_number. ` +
      `Every issue row must advance the counter, or the counter starts handing out numbers that exist.`)
  }
}

console.log(`${files.length} files scanned, ${inserters} insert into squareup.issues`)

if (inserters === 0) {
  console.error('FAIL  found no file inserting into squareup.issues at all. The scan is broken, and a check that examines nothing passes for the wrong reason.')
  process.exit(1)
}

if (failed > 0) {
  console.error(`\n${failed} violation(s). This is not style: it took issue creation down on production for three roles.`)
  process.exit(1)
}

console.log('every issue insert allocates from the project counter')
