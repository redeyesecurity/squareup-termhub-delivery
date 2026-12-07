#!/usr/bin/env node
/**
 * #459: whoever creates a project owns it, and a refused action says so.
 *
 * Two things that both failed silently. A person who made a project held no
 * `project_members` row, so they were only a contributor on their own project
 * and could not run sprints or edit its workflow. And the sprint and settings
 * server actions answered a refusal with a bare `return`, so the button looked
 * dead while the REST API said 403 insufficient_role in words.
 *
 * Source-level, like delete-trace-check: the routes need a database, and what
 * can regress is the wiring, not the arithmetic.
 */
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fails = [];
const ok = (m) => console.log(`  ok    ${m}`);
const fn = (src, name) => {
  const at = src.indexOf(`export async function ${name}(`);
  if (at < 0) return '';
  const next = src.indexOf('\nexport async function ', at + 1);
  return src.slice(at, next < 0 ? undefined : next);
};

const model = read('src/lib/model.ts');
const create = fn(model, 'createProject');
const txStart = create.indexOf('tx(async');
const insert = create.indexOf(`'owner'`);
if (txStart < 0 || insert < txStart || !/project_members/.test(create.slice(txStart))) {
  fails.push('createProject must insert the owner row inside its transaction');
} else if (!/kind:\s*'project\.member_added'/.test(create) || !/\}, c\);/.test(create)) {
  fails.push('createProject must audit the owner row as project.member_added on the same transaction handle');
} else {
  ok('createProject makes the owner in its transaction and audits it as project.member_added');
}

const route = read('src/app/api/v1/projects/route.ts');
const actions = read('src/app/actions.ts');
for (const [name, src] of [['POST /projects', route], ['createProjectAction', fn(actions, 'createProjectAction')]]) {
  if (!/owner_actor_id:\s*\S+\.kind === 'human'\s*\?\s*\S+\.id\s*:\s*null/.test(src)) {
    fails.push(`${name} must pass owner_actor_id for a person and null for an agent`);
  } else {
    ok(`${name} owns the project for a person, never for an agent`);
  }
}

// A project capability check in a server action may not end in a bare return.
const silent = actions.split('\n').filter((l) =>
  /can\([^)]*'project\.(manage|settings|members)'/.test(l) && /\breturn;\s*$/.test(l));
if (silent.length) {
  fails.push(`server actions return silently on a refused project capability:\n    ${silent.join('\n    ')}`);
} else {
  ok('no project.manage / settings / members check in a server action ends in a bare return');
}
for (const name of ['createSprintAction', 'sprintLifecycleAction', 'updateSprintAction', 'writeSprintRetroAction',
  'removeStatusAction', 'updateProjectAction', 'grantProjectRoleAction', 'revokeProjectRoleAction',
  'grantEpicAction', 'revokeEpicAction']) {
  if (!/refuse\(scope,/.test(fn(actions, name))) fails.push(`${name} must refuse() with the role message`);
}
if (!fails.length) ok('every sprint and project-settings action surfaces the refusal');

// One sentence for both surfaces.
if (!/insufficientRoleMessage\(/.test(read('src/lib/api.ts')) || !/insufficientRoleMessage\(/.test(actions)) {
  fails.push('the REST 403 and the server actions must share insufficientRoleMessage');
} else {
  ok('REST and the forms share one refusal sentence');
}
for (const page of ['src/app/p/[key]/sprints/page.tsx', 'src/app/p/[key]/settings/page.tsx']) {
  if (!/searchParams/.test(read(page)) || !/actionError/.test(read(page))) fails.push(`${page} must render ?e=`);
}

if (fails.length) {
  console.error('\nFAIL');
  for (const f of fails) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('creator-owner-check passed');
