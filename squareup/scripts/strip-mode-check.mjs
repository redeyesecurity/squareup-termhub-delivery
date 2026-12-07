// SQ-809. A script must be able to LOAD what it imports.
//
// The scripts import `../src/lib/*.ts` directly and Node strips the types rather
// than compiling them, so Node also has to parse and resolve those files by its
// own rules. Two different things go wrong there, and both are invisible to
// `npx tsc --noEmit`, which is green on every file involved.
//
// 1. SYNTAX. The claim reaper died on every run with
//
//      SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]:
//      TypeScript parameter property is not supported in strip-only mode
//
//    at `export class HttpError extends Error` in src/lib/model.ts. Parameter
//    properties are valid TypeScript and tsc compiles them; strip-only mode
//    cannot represent them.
//
// 2. RESOLUTION. Fixing the syntax revealed a second failure underneath it:
//
//      Error [ERR_MODULE_NOT_FOUND]: Cannot find module '.../src/lib/db'
//      imported from .../src/lib/model.ts
//
//    `import { q } from './db'` has no extension and ESM requires one, and
//    `import { q } from '@/lib/db'` is a tsconfig `paths` alias Node has never
//    heard of. Both are fine for tsc and for Next. Neither loads under Node.
//
// The oracle for (1) is Node's OWN stripper, `module.stripTypeScriptTypes`, not
// a pattern. It returns the same error code and message the cron died with, and
// keeps agreeing with the runtime as Node's supported syntax moves. Nothing is
// imported or executed, so this is safe to run in ci.
//
// Scope is the reachable set, not all of src: it starts at scripts/*.mjs and
// follows imports. A parameter property inside a React component is fine,
// because Next compiles rather than strips, and flagging it would be a false
// positive that teaches people to ignore this check.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, resolve, relative } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'

const ROOT = process.cwd()
const SCRIPTS = 'scripts'

// Static imports are matched at the START of a line, and dynamic import() by its
// call shape. Anything looser also matches specifiers quoted INSIDE strings:
// scripts/issue-filter-check.mjs asserts on another file's text with
// route.includes(`from '@/lib/model'`), and an unanchored pattern read that as a
// real import and reported a failure that did not exist.
const STATIC_RE = /^\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/gm
const BARE_RE = /^\s*import\s*['"]([^'"]+)['"]/gm
const DYNAMIC_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

const specifiersIn = (src) => {
  const out = []
  for (const re of [STATIC_RE, BARE_RE, DYNAMIC_RE]) {
    for (const m of src.matchAll(re)) out.push(m[1])
  }
  return out
}

// An import a script reaches must RESOLVE the way Node resolves it, by exact
// path. This used to skip anything that did not exist, which is why it passed
// while scripts/claim-reaper.mjs could not load at all: model.ts imports
// `./db`, that exact path does not exist (only `db.ts` does), the walk quietly
// dropped it, and the check reported success on a file Node throws
// ERR_MODULE_NOT_FOUND on. A walk that skips what it cannot resolve reports on
// whatever is left and says nothing about the gap.
const unresolved = []
const aliased = []

const readImports = (file) => {
  const out = []
  for (const spec of specifiersIn(readFileSync(file, 'utf8'))) {
    if (spec.startsWith('@/')) {
      aliased.push({ file, spec })
      continue
    }
    if (!spec.startsWith('.')) continue
    const target = resolve(dirname(file), spec)
    if (existsSync(target)) {
      out.push(target)
      continue
    }
    // Name what WOULD have resolved, so the fix is obvious rather than a hunt.
    const near = ['.ts', '.mts', '.mjs', '.js', '/index.ts']
      .map((ext) => target + ext)
      .filter((cand) => existsSync(cand))
    unresolved.push({ file, spec, near })
  }
  return out
}

const entries = readdirSync(SCRIPTS)
  .filter((f) => f.endsWith('.mjs') || f.endsWith('.ts') || f.endsWith('.mts'))
  .map((f) => resolve(ROOT, SCRIPTS, f))

// entry point -> reached files, so a failure can name what breaks because of it.
const seen = new Map()
for (const entry of entries) {
  const stack = [entry]
  while (stack.length) {
    const file = stack.pop()
    if (seen.has(file)) continue
    seen.set(file, entry)
    let next = []
    try {
      next = readImports(file)
    } catch {
      continue
    }
    stack.push(...next)
  }
}

const typed = [...seen.keys()].filter((f) => f.endsWith('.ts') || f.endsWith('.mts'))
const failures = []

for (const file of typed.sort()) {
  try {
    stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'strip', sourceUrl: file })
  } catch (err) {
    failures.push({
      file,
      entry: seen.get(file),
      code: err.code,
      message: String(err.message).split('\n')[0],
    })
  }
}

for (const u of unresolved) {
  failures.push({
    file: u.file,
    entry: seen.get(u.file),
    code: 'ERR_MODULE_NOT_FOUND',
    message: `imports '${u.spec}', which Node cannot resolve` + (u.near.length
      ? `. ${relative(ROOT, u.near[0])} exists, so write the extension.`
      : '. Nothing resolves for it at all.'),
  })
}

for (const a of aliased) {
  failures.push({
    file: a.file,
    entry: seen.get(a.file),
    code: 'ERR_MODULE_NOT_FOUND',
    message: `imports '${a.spec}', a tsconfig paths alias. tsc and Next both resolve it; Node does not.`,
  })
}

console.log(`${entries.length} script entry points reach ${typed.length} TypeScript files`)

if (typed.length === 0) {
  console.error('FAIL  reached no TypeScript files at all. The import walk is broken, and a check that examines nothing passes for the wrong reason.')
  process.exit(1)
}

if (failures.length > 0) {
  for (const f of failures) {
    console.error(`FAIL  ${relative(ROOT, f.file)}`)
    console.error(`      ${f.code}: ${f.message}`)
    console.error(`      loaded by ${relative(ROOT, f.entry ?? f.file)}, which means that script dies at import time.`)
  }
  console.error(`\n${failures.length} problem(s). tsc will not tell you about any of this; the cron will, once an hour, in production.`)
  process.exit(1)
}

console.log('every TypeScript file the scripts load can be stripped and resolved')
