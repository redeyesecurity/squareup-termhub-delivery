// SQ-805. Deleting an issue must leave a record that survives the deletion.
//
// `events.issue_id` is `on delete cascade`, so deleting an issue destroys its
// entire event history with it, and the DELETE route wrote nothing before
// deleting, so the deletion itself was unrecorded too. A ticket that existed and
// then did not left nothing anywhere. SQ-572 and SQ-717 had to be reconstructed
// from two agents happening to quote them in #main.
//
// Three things have to hold, and each of them fails silently:
//
//   1. The API must not delete an issue outside the model. A raw
//      `delete from squareup.issues` in a route skips the record entirely and
//      every test still passes.
//   2. The record must be written BEFORE the delete. Afterwards there is
//      nothing left to read, and the code still runs.
//   3. The record must carry `issue_id` NULL. Pointing it at the issue is the
//      natural thing to write, it looks more correct than the null, and the
//      cascade then takes the audit record along with everything else. The
//      deletion would appear to be recorded and would not be.
//
// (3) is the one worth having a machine watch. Nothing about the code reads
// wrong, the event is inserted, and the row is simply gone a statement later.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = process.cwd()
const DELETE_SQL = 'delete from squareup.issues'
const OWNER = 'src/lib/model.ts'
const CODE = /\.(mjs|ts|tsx)$/
const SELF = 'scripts/delete-trace-check.mjs'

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

// Rule 1: inside the application, only the model may delete an issue. Scripts
// are deliberately out of scope: the probes clean up their own rows straight
// against the database and are not the audit surface. That is SQ-804's problem.
const files = walk(join(ROOT, 'src'))
const deleters = files
  .map((f) => relative(ROOT, f).split(sep).join('/'))
  .filter((rel) => rel !== SELF && readFileSync(join(ROOT, rel), 'utf8').includes(DELETE_SQL))

for (const rel of deleters) {
  if (rel !== OWNER) {
    fail(`${rel} deletes an issue directly. Only ${OWNER} may, because the deletion has to be recorded first and a raw delete skips that silently.`)
  }
}

if (!deleters.includes(OWNER)) {
  fail(`${OWNER} no longer deletes issues. Either the delete moved, in which case this check has to move with it, or nothing deletes and this check is now watching nothing.`)
}

// Rules 2 and 3: the record is written first, and it survives the cascade.
const model = readFileSync(join(ROOT, OWNER), 'utf8')
const start = model.indexOf('export async function deleteIssue')
if (start === -1) {
  fail(`${OWNER} has no deleteIssue. The recorded-deletion path is gone.`)
} else {
  const end = model.indexOf('\n}\n', start)
  const fn = model.slice(start, end === -1 ? undefined : end)

  const eventAt = fn.search(/insert\s+into\s+squareup\.events/i)
  const deleteAt = fn.indexOf(DELETE_SQL)

  if (eventAt === -1) {
    fail('deleteIssue writes no event. The deletion would leave no trace, which is the whole of SQ-805.')
  } else if (deleteAt === -1) {
    fail('deleteIssue no longer contains the delete. This check can no longer prove the ordering.')
  } else if (eventAt > deleteAt) {
    fail('deleteIssue writes its event AFTER the delete. By then the row is gone and there is nothing to record.')
  }

  if (!/'issue\.deleted'/.test(fn)) {
    fail("deleteIssue does not record kind 'issue.deleted'. The event has to be findable by kind.")
  }

  // The null is the subtle one, so it is matched specifically rather than by
  // looking for the word null anywhere in the function.
  if (!/values\s*\(\s*null\s*,/i.test(fn)) {
    fail('the issue.deleted event does not set issue_id to NULL. events.issue_id is `on delete cascade`, ' +
      'so an event pointing at the issue is destroyed by the very delete it exists to record. ' +
      'It would look recorded and would not be.')
  }
}

console.log(`${files.length} files under src scanned, ${deleters.length} may delete an issue`)

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`)
  process.exit(1)
}
console.log('issue deletion is recorded, before the delete, in a row the cascade cannot take')
