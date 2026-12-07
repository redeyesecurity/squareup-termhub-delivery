#!/usr/bin/env node
/**
 * Status removal and integration assignees (#460). Pure rules plus a read of
 * the route, action and page so the wiring cannot be dropped. No database.
 *
 *   node --experimental-strip-types scripts/status-delete-check.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { canOfferRemove, findStatus, statusDeleteRefusal } from '../src/lib/status-delete.ts';
import { assigneeChoices, assigneeRefusal } from '../src/lib/integration-actors.ts';

let failed = 0;
const ok = (cond, msg) => { if (!cond) { failed++; console.error(`FAIL: ${msg}`); } };
const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

const ID = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const S = [
  { id: ID(1), name: 'Open', category: 'todo', is_default: true },
  { id: ID(2), name: 'In Progress', category: 'in_progress' },
  { id: ID(3), name: 'Waiting: Security', category: 'in_progress' },
  { id: ID(4), name: 'Evidence Retention', category: 'todo' },
  { id: ID(5), name: 'Done', category: 'done' },
];
const counts = (m) => (id) => m[id] ?? 0;

// Lookup by name (any case) and by id.
ok(findStatus(S, 'waiting: security')?.id === ID(3), 'name lookup ignores case');
ok(findStatus(S, ID(4))?.name === 'Evidence Retention', 'id lookup');
ok(findStatus(S, 'nope') === null && findStatus(S, '') === null, 'unknown or empty ref finds nothing');

// Empty and not the last of its category: allowed.
ok(statusDeleteRefusal(S, 'Evidence Retention', counts({})) === null, 'an empty extra todo status can go');
ok(statusDeleteRefusal(S, ID(3), counts({})) === null, 'an empty extra in-progress status can go');

// In use: 409 with the count, closed and archived tickets count because the caller counts every row.
const used = statusDeleteRefusal(S, 'Waiting: Security', counts({ [ID(3)]: 3 }));
ok(used && used.http === 409 && used.code === 'status_in_use' && used.tickets === 3, `in use is 409 status_in_use with the count: ${JSON.stringify(used)}`);
ok(used && /3 tickets/.test(used.message), 'message names the count');
const one = statusDeleteRefusal(S, 'Waiting: Security', counts({ [ID(3)]: 1 }));
ok(one && /1 ticket is/.test(one.message), 'singular reads right');

// In use wins over last-in-category, so the caller learns about the tickets first.
const both = statusDeleteRefusal(S, 'Done', counts({ [ID(5)]: 2 }));
ok(both && both.code === 'status_in_use', 'a used last status reports the tickets');

// Last of a needed category.
for (const [list, ref, cat] of [
  [S, 'Done', 'done'],
  [S.filter((s) => s.id !== ID(3)), 'In Progress', 'in_progress'],
  [S.filter((s) => s.id !== ID(4)), 'Open', 'todo'],
]) {
  const r = statusDeleteRefusal(list, ref, counts({}));
  ok(r && r.http === 409 && r.code === 'last_in_category' && r.category === cat, `last ${cat} is refused: ${JSON.stringify(r)}`);
}

// Unknown.
const nf = statusDeleteRefusal(S, 'Ghost', counts({}));
ok(nf && nf.http === 404 && nf.code === 'status_not_found', 'unknown status is 404');

// The settings control uses the same rule.
ok(canOfferRemove(S, ID(4), 0) === true, 'Remove offered on an empty removable status');
ok(canOfferRemove(S, ID(4), 2) === false, 'Remove hidden when tickets are in it');
ok(canOfferRemove(S, ID(5), 0) === false, 'Remove hidden on the last done status');

// Integration actors as assignees.
const actors = [{ handle: 'matt' }, { handle: 'caver' }, { handle: 'github' }, { handle: 'forgejo' }, { handle: 'otter_47' }];
ok(assigneeChoices(actors, null).map((a) => a.handle).join() === 'matt,otter_47', 'dropdown leaves integration actors out');
ok(assigneeChoices(actors, 'caver').map((a) => a.handle).includes('caver'), 'a ticket already on caver keeps its option so a save does not clear it');
ok(!assigneeChoices(actors, 'caver').some((a) => a.handle === 'github'), 'only the current integration is kept');
ok(assigneeRefusal('caver', null) !== null && assigneeRefusal('Caver', 'matt') !== null, 'assigning to caver is refused, any case');
ok(assigneeRefusal('caver', 'caver') === null, 'an unchanged integration assignee is not an assignment');
ok(assigneeRefusal('matt', null) === null, 'a person is fine');

// Wiring: each surface still goes through the shared rule.
const route = read('src/app/api/v1/projects/[key]/statuses/[ref]/route.ts');
ok(/export async function DELETE/.test(route), 'DELETE handler exists');
ok(/guard\(req, \{ write: true \}\)/.test(route) && /requireCapability\(ctx, 'project\.manage'/.test(route), 'DELETE is a guarded write that needs project.manage');
ok(/removeProjectStatus/.test(route), 'route uses the shared remover');
const remover = read('src/lib/status-remove.ts');
ok(/recordAudit/.test(remover) && /project\.status_removed/.test(remover), 'removal is audited');
ok(/23503/.test(remover), 'the FK backstop is handled');
ok(/removeProjectStatus/.test(read('src/app/actions.ts')) && /'project\.manage'/.test(read('src/app/actions.ts').split('removeStatusAction')[1] ?? ''), 'the settings action uses the same remover and bar');
const page = read('src/app/p/[key]/settings/page.tsx');
ok(/removeStatusAction/.test(page) && /canOfferRemove/.test(page) && /canManageWorkflow/.test(page), 'settings page offers Remove only when allowed and empty');
const model = read('src/lib/model.ts');
ok((model.match(/assignee_is_integration/g) ?? []).length >= 2, 'create and update both refuse integration assignees');
ok(/assigneeChoices/.test(read('src/app/t/[key]/page.tsx')), 'ticket page uses the filtered assignee list');
ok(/assigneeChoices/.test(read('src/app/new/page.tsx')) && /assigneeChoices/.test(read('src/components/NewIssueDialog.tsx')), 'new ticket surfaces use it too');
ok(/project\.status_removed/.test(read('docs/AUDIT.md')) && /status_in_use/.test(read('docs/API.md')), 'docs name the action and the codes');

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log('status-delete-check: ok');
