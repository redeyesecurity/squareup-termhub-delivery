#!/usr/bin/env node
/**
 * The cold-start probe stays a probe, and the preview keeps recording it
 * (#44, SQ-1430).
 *
 *   node scripts/cold-start-check.mjs
 *
 * No network, no clock, no YAML dependency.
 *
 * #44 measured a 10.3s first request to an idle deploy answering 502, ruled out
 * our bundle, and was left on the one question that decides the fix: is the 10s
 * the runtime booting, or is it our server starting? A keep-warm ping and moving
 * the API off Netlify are different projects, and nothing in the repo could say
 * which one to buy, because the warm-up step in preview.yml absorbed the cold
 * start without recording how long it waited.
 *
 * Two things now answer it, and both decay quietly rather than loudly, which is
 * why they are pinned here.
 *
 *   1. `/api/v1/health` measures its own module graph. It imports nothing of
 *      ours on purpose: `json()` from `@/lib/api` would pull in `@/lib/logger`
 *      and `@/lib/db`, and `require('pg')` on the cold path is the exact cost
 *      under measurement. Somebody tidying that route toward the house style
 *      would be doing the obvious right thing and would silently change what
 *      the number means, with every check in ci still green. Same for
 *      `no-store`: a cached health answer reports the uptime of whichever
 *      instance was cold once and measures nothing ever again.
 *
 *   2. The warm-up step records `time_total` per attempt into the job summary.
 *      A step that merely succeeds looks identical to a step that measures, so
 *      the recording is asserted rather than assumed, and so is the ORDER:
 *      /api/v1/health before /api/v1/me, because health times the runtime alone
 *      and /api/v1/me adds authentication and the pooler on top. Swapped, both
 *      numbers still print and neither means what the table says it does.
 *
 * The `000` rule has its own assertion because it is a live trap, not a
 * hypothetical. curl prints `000` for a timeout or an unresolvable host, and
 * `000` passes `-lt 500`, so a warm-up that compares the code as a number
 * without testing for `000` first calls an unreachable preview warm and hands
 * the probes below a host that never answered.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROUTE = join(ROOT, 'src', 'app', 'api', 'v1', 'health', 'route.ts');
const WORKFLOW = join(ROOT, '.github', 'workflows', 'preview.yml');
const GUARD_CHECK = join(ROOT, 'scripts', 'guard-coverage-check.mjs');

/** The guard-coverage exception key the route depends on being written down. */
export const EXCEPTION_KEY = 'v1/health/route.ts#GET';

/**
 * The fields the probe has to keep reporting. `runtime_bootstrap_ms` is the one
 * #44 asks for: of the instance's uptime, the part spent before our module was
 * evaluated. The others are what make it readable, `cold` most of all, because
 * it bites on every new instance and not only the first.
 */
export const FIELDS = ['ok', 'cold', 'process_uptime_ms', 'runtime_bootstrap_ms', 'module_age_ms'];

/** Every module specifier a source imports, in order. */
export function importsOf(src) {
  const out = [];
  const re = /(?:^|\n)\s*import\s[^;]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src))) out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  return out;
}

/** An import that drags our own module graph onto the cold path. */
const isOurs = (spec) => spec.startsWith('@/') || spec.startsWith('.');

/** What is wrong with the probe route, as a list of sentences. */
export function routeProblems(src) {
  const problems = [];
  const ours = importsOf(src).filter(isOurs);
  if (ours.length) {
    problems.push(
      `imports ${ours.join(', ')}: the probe measures its own module graph, so anything of ours it imports it also times (#44)`
    );
  }
  if (!/['"]?cache-control['"]?\s*:\s*['"]no-store['"]/i.test(src)) {
    problems.push('does not answer no-store: a cached health body reports one instance\'s uptime forever');
  }
  if (!/process\.uptime\s*\(/.test(src)) {
    problems.push('does not read process.uptime(): there is nothing to compare the request time against');
  }
  for (const field of FIELDS) {
    if (!new RegExp(`\\b${field}\\s*:`).test(src)) problems.push(`stopped reporting ${field}`);
  }
  return problems;
}

/**
 * What is wrong with the warm-up step's script. `run` is the shell body; the
 * caller is responsible for having found it, and for saying so if it did not.
 */
export function warmUpProblems(run) {
  const problems = [];
  if (!run.includes('%{time_total}')) {
    problems.push('does not record time_total: a warm-up that only succeeds measures nothing (#44)');
  }
  if (!run.includes('GITHUB_STEP_SUMMARY')) {
    problems.push('writes no job summary: the number has to outlive the log to be worth recording');
  }
  const health = run.indexOf('/api/v1/health');
  const me = run.indexOf('/api/v1/me');
  if (health === -1) problems.push('does not probe /api/v1/health, the only request that times the runtime alone');
  if (me === -1) problems.push('does not probe /api/v1/me, so nothing warms the pooler the probes below need');
  if (health !== -1 && me !== -1 && health > me) {
    problems.push('probes /api/v1/me before /api/v1/health: reversed, the first number carries the pooler handshake too');
  }
  if (!/!=\s*"?000"?/.test(run)) {
    problems.push('does not test the code for 000 before comparing it: 000 is less than 500, so an unreachable preview reads as warm');
  }
  if (!/exit 1/.test(run)) {
    problems.push('cannot fail: a preview that never warms has to red this step, not pass it quietly');
  }
  return problems;
}

/**
 * The step whose name starts with `marker`, as its `run:` body. Steps are found
 * by text rather than by parsing YAML, so a miss is reported as a miss instead
 * of as an empty body that passes everything.
 */
export function stepRun(workflow, marker) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((l) => /^\s*-\s*name:/.test(l) && l.includes(marker));
  if (start === -1) return null;
  const runAt = lines.findIndex((l, i) => i > start && /^\s*run:\s*\|/.test(l));
  if (runAt === -1) return null;
  const nextStep = lines.findIndex((l, i) => i > start && /^\s*-\s*name:/.test(l));
  const end = nextStep === -1 ? lines.length : nextStep;
  if (runAt > end) return null;
  return lines.slice(runAt + 1, end).join('\n');
}

// --- self-test: the check must be able to say no ---------------------------
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const GOOD_ROUTE = `import { NextResponse } from 'next/server';
const AT = Date.now();
const UP = Math.round(process.uptime() * 1000);
let answered = 0;
export async function GET() {
  answered += 1;
  return NextResponse.json({
    ok: true, cold: answered === 1, answered,
    process_uptime_ms: Math.round(process.uptime() * 1000),
    runtime_bootstrap_ms: UP,
    module_age_ms: Date.now() - AT,
  }, { headers: { 'cache-control': 'no-store' } });
}`;
check('the probe as written passes', routeProblems(GOOD_ROUTE).length === 0,
  routeProblems(GOOD_ROUTE).join('; '));
check('an import of ours is refused',
  routeProblems(`import { json } from '@/lib/api';\n${GOOD_ROUTE}`).length === 1);
check('a relative import is refused too',
  routeProblems(`import { x } from './helper';\n${GOOD_ROUTE}`).length === 1);
check('a side-effect import with no bindings is still an import',
  importsOf(`import '@/lib/db';`).join() === '@/lib/db');
// Assembled rather than written out, so this fixture's own `import(...)` is not
// a specifier a textual scanner can mistake for a real one. Spelled out, it is
// indistinguishable from an import of './x', and scripts/strip-mode-check.mjs
// said so: it matches dynamic imports unanchored, by necessity, and reported
// this file as dying at import time on a module that was only ever a string.
const Q = String.fromCharCode(39);
const DYNAMIC_FIXTURE = `const a = require(${Q}@/lib/db${Q}); await ` + `import(${Q}./x${Q});`;
check('require() and dynamic import() do not slip past',
  importsOf(DYNAMIC_FIXTURE).join() === '@/lib/db,./x');
check('next/server is not ours', routeProblems(GOOD_ROUTE).length === 0);
check('dropping no-store is refused',
  routeProblems(GOOD_ROUTE.replace("'cache-control': 'no-store'", '')).length === 1);
check('dropping a reported field is refused',
  routeProblems(GOOD_ROUTE.replace('runtime_bootstrap_ms:', 'x:')).length === 1);
check('dropping process.uptime() is refused',
  routeProblems(GOOD_ROUTE.replace(/Math\.round\(process\.uptime\(\) \* 1000\)/g, '0')).length > 0);

const GOOD_RUN = `
  probe() { out=$(curl -s -w '%{http_code} %{time_total}' "$1" || true); code=\${out%% *}; }
  printf '%s\\n' "x" >> "$GITHUB_STEP_SUMMARY"
  for i in 1 2 3; do
    probe "$PREVIEW_URL/api/v1/health"
    if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then warm=$i; break; fi
  done
  [ -z "$warm" ] && { echo no >&2; exit 1; }
  probe "$PREVIEW_URL/api/v1/me"
`;
check('the warm-up as written passes', warmUpProblems(GOOD_RUN).length === 0,
  warmUpProblems(GOOD_RUN).join('; '));
check('a warm-up that does not time anything is refused',
  warmUpProblems(GOOD_RUN.replace('%{time_total}', '')).length === 1);
check('a warm-up that records nothing durable is refused',
  warmUpProblems(GOOD_RUN.replace('GITHUB_STEP_SUMMARY', 'DEV_NULL')).length === 1);
check('THE 000 TRAP: comparing the code without testing for 000 is refused',
  warmUpProblems(GOOD_RUN.replace('[ "$code" != "000" ] && ', '')).length === 1);
check('a warm-up that cannot fail is refused',
  warmUpProblems(GOOD_RUN.replace('exit 1', 'exit 0')).length === 1);
check('probing /api/v1/me first is refused',
  warmUpProblems(GOOD_RUN.replace('/api/v1/health', '/api/v1/ZZZ').replace('/api/v1/me', '/api/v1/health').replace('/api/v1/ZZZ', '/api/v1/me')).length === 1);
check('a warm-up that drops the pooler request is refused',
  warmUpProblems(GOOD_RUN.replace('"$PREVIEW_URL/api/v1/me"', '"$PREVIEW_URL/"')).length === 1);

const WF = `jobs:
  preview:
    steps:
      - name: Deploy preview
        run: |
          echo deploy
      - name: Warm the preview and record its cold start
        env:
          PREVIEW_URL: x
        run: |
          echo warm
          echo more
      - name: Next thing
        run: |
          echo next
`;
check('a step is found by name and stops at the next step',
  stepRun(WF, 'Warm the preview') === '          echo warm\n          echo more');
check('a step that is not there is reported as missing, not as empty',
  stepRun(WF, 'No Such Step') === null);

// --- the real tree ---------------------------------------------------------
const routeSrc = readFileSync(ROUTE, 'utf8');
check('the probe route exists and is not empty', routeSrc.trim().length > 0);
for (const p of routeProblems(routeSrc)) check('probe route', false, p);
check('the probe route measures only itself', routeProblems(routeSrc).length === 0);

const workflow = readFileSync(WORKFLOW, 'utf8');
const run = stepRun(workflow, 'Warm the preview');
check('the warm-up step is still in preview.yml', run !== null);
if (run !== null) {
  for (const p of warmUpProblems(run)) check('warm-up step', false, p);
  check('the warm-up step records the cold start', warmUpProblems(run).length === 0);
}

// The route answers without guard() by design, so that decision has to be
// written down where guard coverage reads it. The source is read rather than
// imported: importing guard-coverage-check.mjs would run its whole suite.
const guardSrc = readFileSync(GUARD_CHECK, 'utf8');
check(`${EXCEPTION_KEY} is on the guard-coverage exception list`,
  guardSrc.includes(`'${EXCEPTION_KEY}'`),
  'an unguarded handler nobody wrote down is indistinguishable from a mistake');

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\ncold start probe ok');
