'use server';

import { revalidatePath } from 'next/cache';
import { echoHumanReply, handOffFromComment } from '@/lib/echo';
import { keyTarget, registerAgent } from '@/lib/agents';
import { redirect } from 'next/navigation';
import { generatePassword, hashPassword, mintApiKey, verifyPassword } from '@/lib/auth';
import { q, q1 } from '@/lib/db';
import {
  claimIssue, computeSprintRetroStats, createIssue, createProject, HttpError, logEvent, sprintRetroGate,
  moveUnfinishedOutOfSprint, releaseIssue, setQuarantine, setSprintRetro, storeSprintRetroStats,
  updateIssue,
} from '@/lib/model';
import { requireActor, requireAdminWriter, requireWriter } from '@/lib/session';
import { moveIssue } from '@/lib/issue-move';
import { mintShareToken } from '@/lib/share';
import { shareWindow, type ShareMode } from '@/lib/share-window';
import { addRoomMember, touchPresence } from '@/lib/rooms';
import { claimFeedback, type ClaimAttempt } from '@/lib/claim-feedback';
import { can, insufficientRoleMessage, scopeFor, type Scope } from '@/lib/access';
import { isProjectTimezone } from '@/lib/timezone';
import { isRole } from '@/lib/rbac';
import { policeDisplayName } from '@/lib/agent-names';
import { QUARANTINE_ROOM, quarantineRefusal } from '@/lib/quarantine';
import { archiveRoom } from '@/lib/archive';
import {
  placeHold, releaseHold, upsertPolicies,
  type HoldScopeType, type PolicyScopeType, type RetentionKind,
} from '@/lib/retention';
import { createExport, mintDownloadLink } from '@/lib/exports';
import { safeNext } from '@/lib/safe-next';
import { AuditUnavailableError, type AuditCtx } from '@/lib/audit';
import { removeProjectStatus } from '@/lib/status-remove';
import type { IssueType, Priority } from '@/lib/types';
import type { Capability } from '@/lib/rbac';

const str = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};
/**
 * A refused action says so, in the form, in the REST API's words (#459). It used
 * to `return` and the page reloaded unchanged, which read as a button that did
 * nothing. The message rides `?e=` back to the page that offered the control.
 */
function refuse(scope: Scope, capability: Capability, projectId: string, back: string): never {
  const msg = insufficientRoleMessage(scope, capability, projectId);
  redirect(`${back}${back.includes('?') ? '&' : '?'}e=${encodeURIComponent(msg)}`);
}

const num = (f: FormData, k: string) => {
  const v = str(f, k);
  return v === null ? null : Number(v);
};

export async function createIssueAction(form: FormData) {
  const actor = await requireWriter();
  const project = str(form, 'project');
  const title = str(form, 'title');
  if (!project || !title) return;

  const issue = await createIssue({
    project,
    title,
    type: (str(form, 'type') as IssueType) ?? 'task',
    body_markdown: str(form, 'body_markdown') ?? '',
    priority: (str(form, 'priority') as Priority) ?? 'medium',
    status: str(form, 'status') ?? undefined,
    story_points: num(form, 'story_points'),
    assignee: str(form, 'assignee'),
    team: str(form, 'team'),
    epic: str(form, 'epic'),
    parent: str(form, 'parent'),
    sprint_id: str(form, 'sprint_id'),
    due_date: str(form, 'due_date'),
    labels: (str(form, 'labels') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  }, actor.id);

  revalidatePath('/', 'layout');
  redirect(`/t/${issue.key}`);
}

export async function updateIssueAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  if (!key) return;
  const patch: Record<string, unknown> = {};
  for (const field of ['title', 'body_markdown', 'status', 'type', 'priority', 'resolution'] as const) {
    if (form.has(field)) patch[field] = str(form, field);
  }
  for (const field of ['assignee', 'team', 'epic', 'parent'] as const) {
    if (form.has(field)) patch[field] = str(form, field);
  }
  for (const field of ['story_points', 'estimate_hours'] as const) {
    if (form.has(field)) patch[field] = num(form, field);
  }
  for (const field of ['due_date', 'start_date'] as const) {
    if (form.has(field)) patch[field] = str(form, field);
  }
  if (form.has('sprint_id')) patch.sprint_id = str(form, 'sprint_id');
  if (form.has('labels')) patch.labels = (str(form, 'labels') ?? '').split(',').map((s) => s.trim()).filter(Boolean);

  try {
    await updateIssue(key, patch, actor.id);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    // Surface it. This used to be swallowed, so a bad status or assignee
    // revalidated the page as if the write had happened and looked exactly
    // like the staleness bug below (SQ-70).
    redirect(`/t/${key}?e=${encodeURIComponent(e.message)}`);
  }
  // Redirect rather than revalidate in place. After an in-place revalidation
  // the fields form kept showing the OLD value while the database held the new
  // one, and a user who saved again "to make it stick" submitted the old value
  // and undid their own edit: a data-loss path one retry away (SQ-70). A
  // redirect is a fresh navigation, so the form is built from what was just
  // written and never from anything older.
  revalidatePath('/', 'layout');
  redirect(`/t/${key}?saved=1`);
}

export async function claimAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  if (!key) return;
  const lease = num(form, 'lease_minutes');

  // Losing the claim is the normal outcome for everyone but the winner, and it
  // arrives two different ways: the compare-and-set returns { ok: false }, and
  // the sprint-scope lock throws. This used to be `.catch(() => null)`, so
  // every thrown refusal was discarded and the page reloaded looking exactly
  // as it did before, telling the person who pressed the button nothing at all
  // (SQ-77). Both paths now produce a sentence; see lib/claim-feedback.ts.
  let attempt: ClaimAttempt;
  try {
    const result = await claimIssue(key, actor.id, lease ?? undefined);
    attempt = result.ok ? { kind: 'won' } : { kind: 'lost', holder: result.holder };
  } catch (e) {
    // Anything that is not an HttpError is a bug, not a refusal, and swallowing
    // it here is what made this look like a broken button in the first place.
    if (!(e instanceof HttpError)) throw e;
    attempt = { kind: 'refused', code: e.code, message: e.message };
  }

  revalidatePath('/', 'layout');
  const said = claimFeedback(key, attempt);
  if (said) redirect(`/t/${key}?e=${encodeURIComponent(said)}`);
  redirect(`/t/${key}`);
}

/** Hand an issue to the fleet (anyone that wants it) or to a person, or take it back (#58). */
export async function handOffAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  const team = str(form, 'team') ?? '';
  if (!key || !['fleet', 'humans', ''].includes(team)) return;
  await updateIssue(key, { team: team || null }, actor.id).catch(() => null);
  revalidatePath('/', 'layout');
  redirect(`/t/${key}`);
}

/**
 * Move an issue between projects (#285, SQ-885, SQ-1298), the UI half of
 * `POST /issues/{key}/move`. No `Request` exists in a server action, so the
 * `AuditCtx` is built by hand, the same way `retentionAuditCtx` above does
 * for the Settings page's retention actions and scripts with no request of
 * their own.
 *
 * `team` carries a sentinel (`__keep__`) rather than being read with `str()`:
 * `str()` collapses an empty string to `null`, which would make "leave the
 * team as-is" and "clear the team" the same submitted value, and the Move
 * panel's own "nobody" option needs to mean clear, not unchanged.
 *
 * Named `moveProjectAction`, not `moveIssueAction`: that name is already
 * taken by the board's drag-and-drop status/sprint move (below), which moves
 * an issue within a project, not between them.
 */
export async function moveProjectAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  const project = str(form, 'project');
  if (!key || !project) return;
  const teamRaw = form.get('team');
  const team = teamRaw === '__keep__' || typeof teamRaw !== 'string' ? undefined : teamRaw;

  try {
    const scope = await scopeFor(actor);
    const issue = await moveIssue(
      { actor: { id: actor.id, handle: actor.handle, kind: actor.kind }, requestId: null, ip: null },
      key, actor.id, { project, team }, scope
    );
    revalidatePath('/', 'layout');
    redirect(`/t/${issue.key}?saved=1`);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    redirect(`/t/${key}?e=${encodeURIComponent(e.message)}`);
  }
}

export async function releaseAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  if (!key) return;
  await releaseIssue(key, actor.id, actor.is_admin).catch(() => null);
  revalidatePath('/', 'layout');
  redirect(`/t/${key}`);
}

export async function commentAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  const bodyText = str(form, 'body_markdown');
  if (!key || !bodyText) return;
  const issue = await q1<{ id: string; project_id: string }>(
    `select id, project_id from squareup.issues where upper(key) = upper($1)`, [key]);
  if (!issue) return;
  await q(`insert into squareup.comments (issue_id, author_id, body_markdown) values ($1,$2,$3)`,
    [issue.id, actor.id, bodyText]);
  await q(`insert into squareup.issue_watchers (issue_id, actor_id) values ($1,$2) on conflict do nothing`,
    [issue.id, actor.id]);
  await logEvent({ issue_id: issue.id, project_id: issue.project_id, actor_id: actor.id, kind: 'issue.commented' });
  const handOff = handOffFromComment(bodyText);
  if (handOff) await updateIssue(key, { team: handOff }, actor.id).catch(() => null);
  await echoHumanReply({ issueId: issue.id, actorId: actor.id, kind: 'comment', excerpt: bodyText });
  revalidatePath(`/t/${key}`);
}

export async function addCodeLinkAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  const url = str(form, 'url');
  if (!key || !url) return;
  const issue = await q1<{ id: string; project_id: string }>(
    `select id, project_id from squareup.issues where upper(key) = upper($1)`, [key]);
  if (!issue) return;
  let provider = 'other';
  let kind = 'other';
  try {
    const u = new URL(url);
    provider = u.hostname.includes('github') ? 'github' : u.hostname.includes('gitlab') ? 'gitlab'
      : u.hostname.includes('forgejo') || u.hostname.includes('codeberg') ? 'forgejo' : 'other';
    const seg = u.pathname.split('/').filter(Boolean);
    kind = seg.includes('pull') ? 'pr' : seg.includes('commit') ? 'commit' : seg.includes('issues') ? 'issue' : 'other';
  } catch { /* a non-URL string is still a usable reference */ }
  await q(
    `insert into squareup.code_links (issue_id, url, kind, provider, title, created_by)
     values ($1,$2,$3,$4,$5,$6) on conflict (issue_id, url) do nothing`,
    [issue.id, url, kind, provider, str(form, 'title'), actor.id]);
  await logEvent({ issue_id: issue.id, project_id: issue.project_id, actor_id: actor.id, kind: 'issue.code_linked', to_value: url });
  revalidatePath(`/t/${key}`);
}

export async function linkIssuesAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  const target = str(form, 'target');
  const type = str(form, 'type') ?? 'relates';
  const direction = str(form, 'direction') ?? 'outward';
  if (!key || !target) return;
  const [self, other] = await Promise.all([
    q1<{ id: string; project_id: string }>(`select id, project_id from squareup.issues where upper(key) = upper($1)`, [key]),
    q1<{ id: string }>(`select id from squareup.issues where upper(key) = upper($1)`, [target]),
  ]);
  if (!self || !other || self.id === other.id) return;
  const [from, to] = direction === 'inward' ? [other.id, self.id] : [self.id, other.id];
  await q(
    `insert into squareup.issue_links (from_id, to_id, type, created_by) values ($1,$2,$3,$4)
     on conflict (from_id, to_id, type) do nothing`, [from, to, type, actor.id]);
  await logEvent({ issue_id: self.id, project_id: self.project_id, actor_id: actor.id, kind: 'issue.linked', field: type, to_value: target });
  revalidatePath(`/t/${key}`);
}

export async function unlinkIssuesAction(form: FormData) {
  await requireWriter();
  const key = str(form, 'key');
  const id = str(form, 'link_id');
  if (!id) return;
  await q(`delete from squareup.issue_links where id = $1`, [id]);
  if (key) revalidatePath(`/t/${key}`);
}

/** Remove an empty status from the project's workflow (#460). Same bar and same rule as DELETE /api/v1/projects/{key}/statuses/{ref}. */
export async function removeStatusAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'project');
  const statusId = str(form, 'status_id');
  if (!key || !statusId) return;
  const project = await q1<{ id: string; key: string }>(`select id, key from squareup.projects where upper(key) = upper($1)`, [key]);
  if (!project) return;
  const scope = await scopeFor(actor);
  if (!can(scope, 'project.manage', project.id)) refuse(scope, 'project.manage', project.id, `/p/${project.key}/settings`);
  await removeProjectStatus(project, statusId,
    { actor: { id: actor.id, handle: actor.handle, kind: actor.kind }, requestId: null, ip: null });
  revalidatePath(`/p/${project.key}`, 'layout');
  redirect(`/p/${project.key}/settings`);
}

export async function updateProjectAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'project');
  if (!key) return;
  const project = await q1<{ id: string; key: string }>(`select id, key from squareup.projects where upper(key) = upper($1)`, [key]);
  if (!project) return;
  // Editing project settings is project.settings, same bar the PATCH API sets.
  const scope = await scopeFor(actor);
  if (!can(scope, 'project.settings', project.id)) refuse(scope, 'project.settings', project.id, `/p/${project.key}/settings`);
  const sets: string[] = [];
  const vals: unknown[] = [];
  const name = str(form, 'name');
  if (name) { vals.push(name); sets.push(`name = $${vals.length}`); }
  if (form.has('description')) { vals.push(str(form, 'description') || null); sets.push(`description = $${vals.length}`); }
  const hue = num(form, 'hue');
  if (hue !== undefined && hue !== null) { vals.push(hue); sets.push(`hue = $${vals.length}`); }
  if (form.has('archived')) { vals.push(str(form, 'archived') === 'on' || str(form, 'archived') === 'true'); sets.push(`archived = $${vals.length}`); }
  // A zone Postgres does not know RAISES inside AT TIME ZONE, which would land
  // as a 500 on the burndown rather than here, so an unrecognised one is
  // dropped and the rest of the form still saves (#195, SQ-1422). The select
  // only offers names from the validated list, so this is the tampered-POST
  // path, not something a person can reach by filling the form in.
  const timezone = str(form, 'timezone');
  if (timezone && isProjectTimezone(timezone)) { vals.push(timezone); sets.push(`timezone = $${vals.length}`); }
  if (sets.length) {
    vals.push(project.id);
    await q(`update squareup.projects set ${sets.join(', ')} where id = $${vals.length}`, vals);
  }
  revalidatePath('/', 'layout');
  redirect(`/p/${project.key}/settings?saved=1`);
}

export async function createProjectAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  const name = str(form, 'name');
  if (!key || !name || !/^[A-Za-z][A-Za-z0-9]{1,9}$/.test(key)) return;
  const dupe = await q(`select 1 from squareup.projects where upper(key) = upper($1)`, [key]);
  if (dupe.length) return;
  const project = await createProject({
    key, name, description: str(form, 'description'), hue: num(form, 'hue') ?? 205,
    // The person who creates a project owns it (#459); an agent session does not.
    owner_actor_id: actor.kind === 'human' ? actor.id : null,
  }, actor.id);
  revalidatePath('/', 'layout');
  redirect(`/p/${project.key}`);
}

export async function createSprintAction(form: FormData) {
  const actor = await requireWriter();
  const projectKey = str(form, 'project');
  if (!projectKey) return;
  const project = await q1<{ id: string; key: string }>(`select id, key from squareup.projects where upper(key) = upper($1)`, [projectKey]);
  if (!project) return;
  // Sprint planning is project.manage (maintainer+), same bar the REST API sets
  // on POST /projects/{key}/sprints. The UI actions used to gate on login alone.
  const scope = await scopeFor(actor);
  if (!can(scope, 'project.manage', project.id)) refuse(scope, 'project.manage', project.id, `/p/${project.key}/sprints`);
  const seq = (await q1<{ n: number }>(`select coalesce(max(seq),0) + 1 as n from squareup.sprints where project_id = $1`, [project.id]))!.n;
  await q(
    `insert into squareup.sprints (project_id, seq, name, goal, start_date, end_date) values ($1,$2,$3,$4,$5,$6)`,
    [project.id, seq, str(form, 'name') ?? `${project.key} Sprint ${seq}`, str(form, 'goal'), str(form, 'start_date'), str(form, 'end_date')]);
  await logEvent({ project_id: project.id, actor_id: actor.id, kind: 'sprint.created', to_value: String(seq) });
  revalidatePath(`/p/${project.key}/sprints`);
}

export async function sprintLifecycleAction(form: FormData) {
  const actor = await requireWriter();
  const id = str(form, 'sprint_id');
  const op = str(form, 'op');
  const projectKey = str(form, 'project');
  if (!id || !op) return;
  const sprint = await q1<{ project_id: string; seq: number }>(`select project_id, seq from squareup.sprints where id = $1`, [id]);
  if (!sprint) return;
  const scope = await scopeFor(actor);
  if (!can(scope, 'project.manage', sprint.project_id)) {
    refuse(scope, 'project.manage', sprint.project_id, projectKey ? `/p/${projectKey}/sprints` : '/');
  }

  if (op === 'start') {
    await q(`update squareup.sprints set state = 'future' where project_id = $1 and state = 'active' and id <> $2`, [sprint.project_id, id]);
    await q(`update squareup.sprints set state = 'active', start_date = coalesce(start_date, current_date) where id = $1`, [id]);
    await logEvent({ project_id: sprint.project_id, actor_id: actor.id, kind: 'sprint.started', to_value: String(sprint.seq) });
  } else if (op === 'complete') {
    // The same retro gate as POST /sprints/{id}/complete (#414, SQ-1812). The
    // button offers no override: an admin who needs one uses the API, where the
    // reason is a required field rather than a box somebody tabs past.
    const gate = await sprintRetroGate(id, actor, null);
    if (!gate) return;
    if (gate.kind === 'refuse') {
      if (projectKey) redirect(`/p/${projectKey}/sprints/${id}?e=${encodeURIComponent(gate.message)}#retro`);
      return;
    }
    const moveTo = str(form, 'move_incomplete_to');
    // Snapshot BEFORE the move, exactly as POST /sprints/{id}/complete does
    // (#124). Once the unfinished items are reparented this sprint no longer
    // holds them, and committed-versus-completed becomes unanswerable. A sprint
    // completed from this button has to record the same history as one
    // completed through the API, or half the retros come out empty depending on
    // which one somebody used.
    const destination = moveTo
      ? (await q1<{ name: string }>(`select name from squareup.sprints where id = $1`, [moveTo]))?.name ?? null
      : null;
    const retro = await computeSprintRetroStats(id, destination);
    // Stamped closed before the move, and the move goes through the same helper
    // the API route uses, so the `issue.sprint_changed` rows land strictly after
    // `completed_at` and the burndown's last reading is the sprint as it ended
    // rather than as the bookkeeping left it (SQ-11).
    await q(`update squareup.sprints set state = 'completed', completed_at = now(), end_date = coalesce(end_date, current_date) where id = $1`, [id]);
    await moveUnfinishedOutOfSprint(id, moveTo || null, actor.id);
    await storeSprintRetroStats(id, retro);
    await logEvent({ project_id: sprint.project_id, actor_id: actor.id, kind: 'sprint.completed', to_value: String(sprint.seq), payload: { retro_stats: retro } });
  } else if (op === 'delete') {
    await q(`update squareup.issues set sprint_id = null where sprint_id = $1`, [id]);
    await q(`delete from squareup.sprints where id = $1`, [id]);
    await logEvent({ project_id: sprint.project_id, actor_id: actor.id, kind: 'sprint.deleted', to_value: String(sprint.seq) });
  }
  if (projectKey) {
    revalidatePath(`/p/${projectKey}/sprints`);
    revalidatePath(`/p/${projectKey}/board`);
    revalidatePath(`/p/${projectKey}/backlog`);
  }
}

/**
 * Write the sprint retrospective (#124).
 *
 * Any state, because a lesson is learned on the morning it happens and a retro
 * that cannot be corrected afterwards stays wrong. Goes through `setSprintRetro`
 * so the form, `PUT /sprints/{id}/retro` and `PATCH /sprints/{id}` all record
 * the author and treat a blank the same way.
 */

export async function updateSprintAction(form: FormData) {
  const actor = await requireWriter();
  const id = str(form, 'sprint_id');
  const projectKey = str(form, 'project');
  if (!id) return;
  const sprint = await q1<{ project_id: string }>(`select project_id from squareup.sprints where id = $1`, [id]);
  if (!sprint) return;
  const scope = await scopeFor(actor);
  if (!can(scope, 'project.manage', sprint.project_id)) {
    refuse(scope, 'project.manage', sprint.project_id, projectKey ? `/p/${projectKey}/sprints/${id}` : '/');
  }
  const sets: string[] = [];
  const vals: unknown[] = [];
  const name = str(form, 'name');
  if (name) { vals.push(name); sets.push(`name = $${vals.length}`); }
  // goal + dates always ride the form; an empty box clears the column.
  for (const f of ['goal', 'start_date', 'end_date'] as const) {
    if (form.has(f)) { vals.push(str(form, f) || null); sets.push(`${f} = $${vals.length}`); }
  }
  if (!sets.length) return;
  vals.push(id);
  await q(`update squareup.sprints set ${sets.join(', ')} where id = $${vals.length}`, vals);
  if (projectKey) {
    revalidatePath(`/p/${projectKey}/sprints`);
    revalidatePath(`/p/${projectKey}/sprints/${id}`);
    revalidatePath(`/p/${projectKey}/board`);
  }
}

export async function writeSprintRetroAction(form: FormData) {
  const actor = await requireWriter();
  const id = str(form, 'sprint_id');
  const projectKey = str(form, 'project');
  if (!id) return;
  const sprint = await q1<{ project_id: string; seq: number }>(`select project_id, seq from squareup.sprints where id = $1`, [id]);
  if (!sprint) return;
  const scope = await scopeFor(actor);
  if (!can(scope, 'project.manage', sprint.project_id)) {
    refuse(scope, 'project.manage', sprint.project_id, projectKey ? `/p/${projectKey}/sprints/${id}` : '/');
  }
  const raw = form.get('retro');
  const written = await setSprintRetro(id, typeof raw === 'string' ? raw : null, actor.id);
  await logEvent({
    project_id: sprint.project_id, actor_id: actor.id,
    kind: written?.retro ? 'sprint.retro_written' : 'sprint.retro_cleared',
    to_value: String(sprint.seq),
  });
  if (projectKey) {
    revalidatePath(`/p/${projectKey}/sprints`);
    revalidatePath(`/p/${projectKey}/sprints/${id}`);
  }
}

export async function moveIssueAction(form: FormData) {
  const actor = await requireWriter();
  const key = str(form, 'key');
  const status = str(form, 'status');
  const sprintId = form.has('sprint_id') ? str(form, 'sprint_id') : undefined;
  if (!key) return;
  const patch: Record<string, unknown> = {};
  if (status) patch.status = status;
  if (sprintId !== undefined) patch.sprint_id = sprintId;
  if (!Object.keys(patch).length) return;
  await updateIssue(key, patch, actor.id).catch(() => null);
  revalidatePath('/', 'layout');
}

export async function createKeyAction(form: FormData) {
  const actor = await requireWriter();
  const name = str(form, 'name');
  if (!name) return;
  // Yourself, anyone if admin, or an agent you registered (#40).
  const target = await keyTarget(actor, str(form, 'actor'));
  if ('error' in target) redirect(`/settings/api-keys?e=${encodeURIComponent(target.message)}`);
  const actorId = target.id;

  // Same guard as the route: refuse a key named after a different actor. See #41.
  const named = await q1<{ handle: string }>(
    `select handle from squareup.actors where lower(handle) = lower($1)`, [name]);
  if (named && named.handle.toLowerCase() !== target.handle.toLowerCase()) {
    redirect(`/settings/api-keys?e=${encodeURIComponent(
      `This key is named "${name}" but would act as "${target.handle}". Pick "${named.handle}" under Acts as, or rename the key.`)}`);
  }
  const scopes = form.getAll('scopes').map(String).filter((s) => ['read', 'write', 'admin'].includes(s));
  if (scopes.includes('admin') && !actor.is_admin) return;
  const { plaintext, prefix, hash } = mintApiKey();
  await q(
    `insert into squareup.api_keys (actor_id, name, prefix, key_hash, scopes, created_by, expires_at)
     values ($1,$2,$3,$4,$5,$6, case when $7::int is null then null else now() + ($7::int * interval '1 day') end)`,
    [actorId, name, prefix, hash, scopes.length ? scopes : ['read', 'write'], actor.id, num(form, 'expires_in_days')]);
  await logEvent({ actor_id: actor.id, kind: 'api_key.created', to_value: name });
  // The plaintext is shown exactly once, then it is gone.
  redirect(`/settings/api-keys?new=${encodeURIComponent(plaintext)}&as=${encodeURIComponent(target.handle)}`);
}

/**
 * Register an agent from the UI and hand its key over once (#40). The agent
 * inherits the registrar's reach; a scoped human then grants it projects.
 */
export async function registerAgentAction(form: FormData) {
  const actor = await requireWriter();
  const result = await registerAgent(
    { id: actor.id, access: actor.access === 'full' ? 'full' : 'scoped' },
    { prefix: str(form, 'prefix'), title: str(form, 'title'), withKey: true });
  if (!result?.key) return;
  redirect(`/settings/api-keys?new=${encodeURIComponent(result.key)}&agent=${encodeURIComponent(String(result.actor.handle))}`);
}

export async function revokeKeyAction(form: FormData) {
  const actor = await requireWriter();
  const id = str(form, 'id');
  if (!id) return;
  await q(
    `update squareup.api_keys set revoked_at = now() where id = $1 ${actor.is_admin ? '' : 'and actor_id = $2'}`,
    actor.is_admin ? [id] : [id, actor.id]);
  revalidatePath('/settings/api-keys');
}

/**
 * Agents only. A human account is created on /settings/users, because that path
 * mints the one-time password; creating one here would make an account nobody
 * can sign in to.
 */
export async function createActorAction(form: FormData) {
  const actor = await requireWriter();
  const named = policeDisplayName(str(form, 'display_name'));
  if (!named.ok) redirect(`/people?e=${encodeURIComponent(named.message)}`);
  // One allocator for every door (#84): the same held-word exclusion, the same
  // lock, and the agent inherits this registrar's reach as it does over the API.
  await registerAgent(
    { id: actor.id, access: actor.access === 'full' ? 'full' : 'scoped' },
    { prefix: str(form, 'prefix'), display_name: named.value, title: str(form, 'title'), avatar_hue: num(form, 'avatar_hue') });
  revalidatePath('/people');
}

export async function createTeamAction(form: FormData) {
  await requireWriter();
  const key = str(form, 'key');
  const name = str(form, 'name');
  if (!key || !name) return;
  const dupe = await q(`select 1 from squareup.teams where lower(key) = lower($1)`, [key]);
  if (dupe.length) return;
  await q(`insert into squareup.teams (key, name, description, hue) values ($1,$2,$3,coalesce($4,205))`,
    [key, name, str(form, 'description'), num(form, 'hue')]);
  revalidatePath('/teams');
}

export async function teamMemberAction(form: FormData) {
  await requireWriter();
  const teamKey = str(form, 'team');
  const handle = str(form, 'handle');
  const op = str(form, 'op') ?? 'add';
  if (!teamKey || !handle) return;
  const [team, target] = await Promise.all([
    q1<{ id: string }>(`select id from squareup.teams where lower(key) = lower($1)`, [teamKey]),
    q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]),
  ]);
  if (!team || !target) return;
  if (op === 'remove') {
    await q(`delete from squareup.team_members where team_id = $1 and actor_id = $2`, [team.id, target.id]);
  } else {
    await q(
      `insert into squareup.team_members (team_id, actor_id, role) values ($1,$2,coalesce($3,'member'))
       on conflict (team_id, actor_id) do update set role = excluded.role`,
      [team.id, target.id, str(form, 'role')]);
  }
  revalidatePath('/teams');
  revalidatePath(`/teams/${teamKey}`);
}

export async function postChatAction(form: FormData) {
  // Not requireWriter: this is the one write a quarantined actor may make, and
  // only into its own room, which is the same carve-out the API guard makes.
  const actor = await requireActor();
  const room = str(form, 'room') ?? 'main';
  const text = str(form, 'body_markdown');
  if (!text) return;
  if (quarantineRefusal(actor, room)) redirect(`/chat/${QUARANTINE_ROOM}`);
  let roomRow = await q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [room]);
  if (!roomRow) {
    await q(`insert into squareup.chat_rooms (key, name) values ($1,$1) on conflict do nothing`, [room]);
    roomRow = await q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [room]);
  }
  if (!roomRow) return;
  const mentions = Array.from(new Set(Array.from(text.matchAll(/@([a-zA-Z0-9_-]{2,40})/g)).map((m) => m[1].toLowerCase())));
  const refKey = Array.from(text.matchAll(/\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g))[0]?.[1];
  const issueId = refKey
    ? (await q1<{ id: string }>(`select id from squareup.issues where upper(key) = upper($1)`, [refKey]))?.id ?? null
    : null;
  await q(
    `insert into squareup.chat_messages (room_id, author_id, body_markdown, issue_id, mentions) values ($1,$2,$3,$4,$5)`,
    [roomRow.id, actor.id, text, issueId, mentions]);
  await touchPresence(roomRow.id, actor.id, { posted: true });
  revalidatePath(`/chat/${room}`);
}

export async function createRoomAction(form: FormData) {
  await requireWriter();
  const key = str(form, 'key');
  if (!key) return;
  await q(`insert into squareup.chat_rooms (key, name, topic) values ($1, coalesce($2,$1), $3) on conflict do nothing`,
    [key, str(form, 'name'), str(form, 'topic')]);
  revalidatePath('/chat');
  redirect(`/chat/${key}`);
}

/* ------------------------------------------------------------ user accounts */

/**
 * There is no self-registration in SquareUP. An admin creates the account, the
 * app mints a one-time password, and the person replaces it on first sign-in.
 */
export async function createUserAction(form: FormData) {
  const actor = await requireAdminWriter();
  const handle = str(form, 'handle');
  if (!handle) return;
  if (!/^[a-zA-Z0-9_.-]{2,40}$/.test(handle)) return;

  const dupe = await q(`select 1 from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (dupe.length) redirect('/settings/users?e=handle_taken');

  const password = generatePassword();
  await q(
    `insert into squareup.actors
       (kind, handle, display_name, email, title, avatar_hue, is_admin, password_hash,
        must_change_password, password_set_at, created_by)
     values ('human',$1,$2,$3,$4,coalesce($5,205),$6,$7,true,now(),$8)`,
    [handle, str(form, 'display_name') ?? handle, str(form, 'email'), str(form, 'title'),
     num(form, 'avatar_hue'), form.get('is_admin') === 'on', hashPassword(password), actor.id]);
  await logEvent({ actor_id: actor.id, kind: 'actor.created', to_value: handle, payload: { kind: 'human' } });

  revalidatePath('/settings/users');
  revalidatePath('/people');
  // Shown once, exactly like a minted API key.
  redirect(`/settings/users?new=${encodeURIComponent(handle)}&pw=${encodeURIComponent(password)}`);
}

export async function resetPasswordAction(form: FormData) {
  const actor = await requireAdminWriter();
  const handle = str(form, 'handle');
  if (!handle) return;
  const target = await q1<{ id: string; kind: string }>(
    `select id, kind from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target || target.kind !== 'human') return;

  const password = generatePassword();
  await q(
    `update squareup.actors
        set password_hash = $2, must_change_password = true, password_set_at = now()
      where id = $1`, [target.id, hashPassword(password)]);
  // A reset invalidates whatever was locking the account out.
  await q(`delete from squareup.login_attempts where lower(identifier) = lower($1)`, [handle]).catch(() => {});
  await logEvent({ actor_id: actor.id, kind: 'actor.password_reset', to_value: handle });
  redirect(`/settings/users?new=${encodeURIComponent(handle)}&pw=${encodeURIComponent(password)}`);
}

export async function updateUserAction(form: FormData) {
  const actor = await requireAdminWriter();
  const handle = str(form, 'handle');
  if (!handle) return;
  const target = await q1<{ id: string; is_admin: boolean }>(
    `select id, is_admin from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target) return;

  const op = str(form, 'op');
  if (op === 'deactivate' || op === 'activate') {
    const activate = op === 'activate';
    // Never let the last admin lock everyone out of the admin surface.
    if (!activate && target.id === actor.id) redirect('/settings/users?e=self_deactivate');
    await q(
      `update squareup.actors set active = $2, deactivated_at = case when $2 then null else now() end where id = $1`,
      [target.id, activate]);
    await logEvent({ actor_id: actor.id, kind: activate ? 'actor.activated' : 'actor.deactivated', to_value: handle });
  } else if (op === 'toggle_admin') {
    if (target.id === actor.id) redirect('/settings/users?e=self_admin');
    const admins = await q1<{ n: number }>(
      `select count(*)::int as n from squareup.actors where is_admin and active and kind = 'human'`);
    if (target.is_admin && (admins?.n ?? 0) <= 1) redirect('/settings/users?e=last_admin');
    await q(`update squareup.actors set is_admin = not is_admin where id = $1`, [target.id]);
    await logEvent({ actor_id: actor.id, kind: 'actor.admin_changed', to_value: handle, payload: { now: !target.is_admin } });
  } else {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [field, value] of [
      ['display_name', str(form, 'display_name')],
      ['email', str(form, 'email')],
      ['title', str(form, 'title')],
      ['avatar_hue', num(form, 'avatar_hue')],
    ] as const) {
      if (value !== null) { vals.push(value); sets.push(`${field} = $${vals.length}`); }
    }
    if (!sets.length) return;
    vals.push(target.id);
    await q(`update squareup.actors set ${sets.join(', ')} where id = $${vals.length}`, vals);
  }
  revalidatePath('/settings/users');
  revalidatePath('/people');
}

/** Changing your own password. The only write a must_change_password user can make. */
export async function changeOwnPasswordAction(form: FormData) {
  // Deliberately not requireWriter: quarantine is about the workspace, not the
  // account, and an actor holding a one-time password that could not replace it
  // would be locked out rather than quarantined.
  const actor = await requireActor('/settings/account');
  const current = str(form, 'current_password');
  const next = str(form, 'new_password');
  const confirm = str(form, 'confirm_password');

  if (!next || next.length < 12) redirect('/settings/account?e=too_short');
  if (next !== confirm) redirect('/settings/account?e=mismatch');

  const row = await q1<{ password_hash: string | null }>(
    `select password_hash from squareup.actors where id = $1`, [actor.id]);
  if (!verifyPassword(current ?? '', row?.password_hash ?? null)) redirect('/settings/account?e=wrong_current');

  await q(
    `update squareup.actors
        set password_hash = $2, must_change_password = false, password_set_at = now()
      where id = $1`, [actor.id, hashPassword(next)]);
  await logEvent({ actor_id: actor.id, kind: 'actor.password_changed', to_value: actor.handle });
  redirect('/settings/account?ok=1');
}

/* --------------------------------------------------------- chat share links */

/**
 * A public read-only link to one room, live or frozen (SQ-122).
 *
 * The form offers the three windows that mean something, so nobody can pick the
 * fourth: a live link from now on (the default), a live link that also carries
 * the history behind it, and a frozen record of everything up to this moment.
 * `shareWindow` decides both ends, the same call the API makes, so a link minted
 * from the page and one minted from a key mean the same thing.
 */
export async function createShareLinkAction(form: FormData) {
  const actor = await requireWriter();
  const room = str(form, 'room');
  if (!room) return;
  const target = await q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [room]);
  if (!target) return;

  const picked = str(form, 'window') ?? 'live';
  const mode: ShareMode = picked === 'frozen' ? 'frozen' : 'live';
  const head = await q1<{ m: string | null }>(
    `select max(id)::text as m from squareup.chat_messages where room_id = $1`, [target.id]);
  const chosen = shareWindow(head?.m, { mode, includeHistory: picked !== 'live' });
  if (!chosen.ok) redirect(`/chat/${room}?e=${encodeURIComponent(chosen.message)}`);
  const { min_seq, max_seq } = chosen.window;

  const token = mintShareToken();
  await q(
    `insert into squareup.chat_share_links (room_id, token, label, min_seq, max_seq, created_by, expires_at)
     values ($1,$2,$3,$4,$5,$6, case when $7::int is null then null else now() + ($7::int * interval '1 day') end)`,
    [target.id, token, str(form, 'label'), min_seq, max_seq, actor.id, num(form, 'expires_in_days')]);
  await logEvent({
    actor_id: actor.id, kind: 'chat.share_created', to_value: room,
    payload: { mode, min_seq, max_seq },
  });
  revalidatePath(`/chat/${room}`);
}

export async function revokeShareLinkAction(form: FormData) {
  const actor = await requireWriter();
  const id = str(form, 'id');
  const room = str(form, 'room');
  if (!id) return;
  await q(`update squareup.chat_share_links set revoked_at = now() where id = $1`, [id]);
  await logEvent({ actor_id: actor.id, kind: 'chat.share_revoked', to_value: room });
  if (room) revalidatePath(`/chat/${room}`);
}

/* ------------------------------------------------------------ handoff notes */

export async function addHandoffNoteAction(form: FormData) {
  const actor = await requireWriter();
  const bodyText = str(form, 'body');
  if (!bodyText) return;
  const projectKey = str(form, 'project');
  const project = projectKey
    ? await q1<{ id: string }>(`select id from squareup.projects where upper(key) = upper($1)`, [projectKey])
    : null;
  const days = num(form, 'expires_in_days');
  await q(
    `insert into squareup.handoff_notes (body, author_id, project_id, pinned, expires_at)
     values ($1,$2,$3,$4, case when $5::int is null then null else now() + ($5::int * interval '1 day') end)`,
    [bodyText.slice(0, 280), actor.id, project?.id ?? null, form.get('pinned') === 'on', days]);
  revalidatePath('/perspective');
}

export async function removeHandoffNoteAction(form: FormData) {
  await requireWriter();
  const id = str(form, 'id');
  if (!id) return;
  await q(`delete from squareup.handoff_notes where id = $1`, [id]);
  revalidatePath('/perspective');
}

/* ----------------------------------------------------------------- grants */
/*
 * The UI half of #11 and #5. Every one of these calls the same capability
 * check the API does, so a page cannot grant what its caller may not; the
 * form is a convenience over the rule, never a way around it.
 */

async function grantContext() {
  const actor = await requireWriter();
  return { actor, scope: await scopeFor(actor) };
}

function backTo(form: FormData, fallback: string) {
  return safeNext(str(form, 'return_to'), fallback);
}

export async function grantProjectRoleAction(form: FormData) {
  const { actor, scope } = await grantContext();
  const projectKey = str(form, 'project');
  const handle = str(form, 'handle');
  const role = str(form, 'role') ?? 'contributor';
  if (!projectKey || !handle || !isRole(role)) return;

  const project = await q1<{ id: string; key: string }>(
    `select id, key from squareup.projects where upper(key) = upper($1)`, [projectKey]);
  const target = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!project || !target) return;
  if (!can(scope, 'project.members', project.id)) refuse(scope, 'project.members', project.id, backTo(form, `/p/${project.key}/settings`));

  await q(
    `insert into squareup.project_members (project_id, actor_id, project_role, added_by)
     values ($1,$2,$3::squareup.project_role,$4)
     on conflict (project_id, actor_id) do update set project_role = excluded.project_role`,
    [project.id, target.id, role, actor.id]);
  await logEvent({ project_id: project.id, actor_id: actor.id, kind: 'project.member_added', to_value: handle, payload: { role } });
  revalidatePath(backTo(form, `/settings/users/${handle}`));
  revalidatePath(`/p/${project.key}/settings`);
  redirect(backTo(form, `/settings/users/${handle}`));
}

export async function revokeProjectRoleAction(form: FormData) {
  const { actor, scope } = await grantContext();
  const projectKey = str(form, 'project');
  const handle = str(form, 'handle');
  if (!projectKey || !handle) return;
  const project = await q1<{ id: string; key: string }>(
    `select id, key from squareup.projects where upper(key) = upper($1)`, [projectKey]);
  if (!project) return;
  if (!can(scope, 'project.members', project.id)) refuse(scope, 'project.members', project.id, backTo(form, `/p/${project.key}/settings`));

  await q(
    `delete from squareup.project_members m using squareup.actors a
      where m.actor_id = a.id and m.project_id = $1 and lower(a.handle) = lower($2)`, [project.id, handle]);
  await logEvent({ project_id: project.id, actor_id: actor.id, kind: 'project.member_removed', to_value: handle });
  revalidatePath(`/settings/users/${handle}`);
  revalidatePath(`/p/${project.key}/settings`);
  redirect(backTo(form, `/settings/users/${handle}`));
}

export async function addRoomMemberAction(form: FormData) {
  const { actor } = await grantContext();
  // Rooms have no per-room role model; adding somebody else is an admin act,
  // exactly as the API has it.
  if (!actor.is_admin) return;
  const roomKey = str(form, 'room');
  const handle = str(form, 'handle');
  if (!roomKey || !handle) return;
  const room = await q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [roomKey]);
  const target = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!room || !target) return;

  // The floor is stamped here unless history is granted on purpose.
  await addRoomMember(room.id, target.id, {
    addedBy: actor.id,
    includeHistory: form.get('include_history') === 'on',
  });
  await logEvent({ actor_id: actor.id, kind: 'chat.member_added', to_value: `${handle} -> #${roomKey}` });
  revalidatePath(`/settings/users/${handle}`);
  revalidatePath(`/chat/${roomKey}`);
  redirect(backTo(form, `/settings/users/${handle}`));
}

export async function removeRoomMemberAction(form: FormData) {
  const { actor } = await grantContext();
  if (!actor.is_admin) return;
  const roomKey = str(form, 'room');
  const handle = str(form, 'handle');
  if (!roomKey || !handle) return;
  await q(
    `delete from squareup.chat_room_members m using squareup.chat_rooms r, squareup.actors a
      where m.room_id = r.id and m.actor_id = a.id and lower(r.key) = lower($1) and lower(a.handle) = lower($2)`,
    [roomKey, handle]);
  await logEvent({ actor_id: actor.id, kind: 'chat.member_removed', to_value: `${handle} <- #${roomKey}` });
  revalidatePath(`/settings/users/${handle}`);
  revalidatePath(`/chat/${roomKey}`);
  redirect(backTo(form, `/settings/users/${handle}`));
}

export async function grantEpicAction(form: FormData) {
  const { actor, scope } = await grantContext();
  const key = str(form, 'key');
  const handle = str(form, 'handle');
  const role = str(form, 'role') ?? 'contributor';
  if (!key || !handle || !isRole(role)) return;
  const epic = await q1<{ id: string; project_id: string; type: string }>(
    `select id, project_id, type from squareup.issues where upper(key) = upper($1)`, [key]);
  const target = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!epic || epic.type !== 'epic' || !target) return;
  if (!can(scope, 'project.members', epic.project_id)) refuse(scope, 'project.members', epic.project_id, backTo(form, `/t/${key}`));

  await q(
    `insert into squareup.issue_grants (issue_id, actor_id, project_role, granted_by)
     values ($1,$2,$3::squareup.project_role,$4)
     on conflict (issue_id, actor_id) do update set project_role = excluded.project_role`,
    [epic.id, target.id, role, actor.id]);
  await logEvent({ issue_id: epic.id, project_id: epic.project_id, actor_id: actor.id, kind: 'issue.granted', to_value: handle, payload: { role } });
  revalidatePath(`/settings/users/${handle}`);
  revalidatePath(`/t/${key}`);
  redirect(backTo(form, `/settings/users/${handle}`));
}

export async function revokeEpicAction(form: FormData) {
  const { actor, scope } = await grantContext();
  const key = str(form, 'key');
  const handle = str(form, 'handle');
  if (!key || !handle) return;
  const epic = await q1<{ id: string; project_id: string }>(
    `select id, project_id from squareup.issues where upper(key) = upper($1)`, [key]);
  if (!epic) return;
  if (!can(scope, 'project.members', epic.project_id)) refuse(scope, 'project.members', epic.project_id, backTo(form, `/t/${key}`));
  await q(
    `delete from squareup.issue_grants g using squareup.actors a
      where g.actor_id = a.id and g.issue_id = $1 and lower(a.handle) = lower($2)`, [epic.id, handle]);
  await logEvent({ issue_id: epic.id, project_id: epic.project_id, actor_id: actor.id, kind: 'issue.grant_removed', to_value: handle });
  revalidatePath(`/settings/users/${handle}`);
  redirect(backTo(form, `/settings/users/${handle}`));
}

/** Reach: `full` sees every project, `scoped` sees only its grants. Admin only. */
export async function setReachAction(form: FormData) {
  const actor = await requireAdminWriter();
  const handle = str(form, 'handle');
  const access = str(form, 'access');
  if (!handle || (access !== 'full' && access !== 'scoped')) return;
  const target = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target || target.id === actor.id) return;
  await q(`update squareup.actors set access = $2 where id = $1`, [target.id, access]);
  await logEvent({ actor_id: actor.id, kind: 'actor.reach_changed', to_value: handle, payload: { access } });
  if (access === 'scoped') {
    // An agent is never wider than its registrar: narrowing a human narrows the
    // agents they registered with it (#40). Widening does not cascade; that is
    // a decision per agent.
    const narrowed = await q<{ handle: string }>(
      `update squareup.actors set access = 'scoped'
        where kind = 'agent' and created_by = $1 and access <> 'scoped' returning handle`, [target.id]);
    for (const a of narrowed) {
      await logEvent({ actor_id: actor.id, kind: 'actor.reach_changed', to_value: a.handle, payload: { access, because: handle } });
    }
  }
  revalidatePath(`/settings/users/${handle}`);
  revalidatePath('/settings/users');
}

/**
 * Quarantine: keep every read, lose every write but #quarantine (SQ-349).
 * Admin only, and never your own account, same as the other standing changes:
 * an admin who could lift their own quarantine is not quarantined.
 */
export async function setQuarantineAction(form: FormData) {
  const actor = await requireAdminWriter();
  const handle = str(form, 'handle');
  const on = str(form, 'quarantined') === 'on';
  if (!handle) return;
  const target = await q1<{ id: string; handle: string }>(
    `select id, handle from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target || target.id === actor.id) return;
  // Into the audit chain (#466): lifting is fail-closed, so this throws
  // AuditUnavailableError (the error page) rather than lift unrecorded.
  await setQuarantine(target, on, actor.id, str(form, 'reason'), undefined, retentionAuditCtx(actor));
  revalidatePath(`/settings/users/${handle}`);
  revalidatePath('/settings/users');
}


/* ------------------------------------------------------------ archive room */

export async function archiveRoomAction(form: FormData) {
  const actor = await requireAdminWriter();
  const room = str(form, 'room');
  const project = str(form, 'project');
  if (!room || !project) return;
  const scope = await scopeFor(actor);
  try {
    const result = await archiveRoom({ roomKey: room, projectKey: project, actorId: actor.id, scope, title: str(form, 'title') });
    revalidatePath('/chat', 'layout');
    redirect(`/t/${result.issueKey}?saved=1`);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    redirect(`/chat/${room}?e=${encodeURIComponent(e.message)}`);
  }
}

/* ---------------------------------------------------- retention & legal hold */
// SQ-987 slice 2, redeye_squareup#274. src/lib/retention.ts's mutating
// functions (upsertPolicies/placeHold/releaseHold) each write their own audit
// row, so the Settings page and the admin API routes end up in the same
// trail without either one having to duplicate the recordAudit call. No
// Request object exists in a server action, so the AuditCtx is built by
// hand, the same way scripts/audit-anchor-run.mjs and retention-purge.mjs
// do for a caller with no request either.
function retentionAuditCtx(actor: { id: string; handle: string; kind: string }): AuditCtx {
  return { actor: { id: actor.id, handle: actor.handle, kind: actor.kind }, requestId: null, ip: null };
}

export async function upsertRetentionPolicyAction(form: FormData) {
  const actor = await requireAdminWriter();
  const scopeType = str(form, 'scope_type') as PolicyScopeType | null;
  const kind = str(form, 'kind') as RetentionKind | null;
  if (!scopeType || !kind) return;
  const scopeKey = scopeType === 'tenant' ? null : str(form, 'scope_key');
  if (scopeType !== 'tenant' && !scopeKey) redirect('/settings/retention?e=scope_key_required');
  const daysRaw = str(form, 'days');
  const days = daysRaw ? Number(daysRaw) : null;

  try {
    await upsertPolicies(retentionAuditCtx(actor), actor.id, 'default', [
      { scope_type: scopeType, scope_key: scopeKey, kind, days },
    ]);
  } catch (e) {
    redirect(`/settings/retention?e=${e instanceof AuditUnavailableError ? 'audit_unavailable' : 'policy_invalid'}`);
  }
  revalidatePath('/settings/retention');
}

export async function placeLegalHoldAction(form: FormData) {
  const actor = await requireAdminWriter();
  const scopeType = str(form, 'scope_type') as HoldScopeType | null;
  const scopeKey = str(form, 'scope_key');
  const reason = str(form, 'reason');
  if (!scopeType || !scopeKey || !reason) redirect('/settings/retention?e=hold_invalid');

  try {
    await placeHold(retentionAuditCtx(actor), actor.id, 'default', { scope_type: scopeType, scope_key: scopeKey, reason });
  } catch {
    redirect('/settings/retention?e=hold_invalid');
  }
  revalidatePath('/settings/retention');
}

export async function releaseLegalHoldAction(form: FormData) {
  const actor = await requireAdminWriter();
  const id = str(form, 'id');
  const reason = str(form, 'reason');
  if (!id || !reason) redirect('/settings/retention?e=release_reason_required');

  let hold: Awaited<ReturnType<typeof releaseHold>> = null;
  try {
    hold = await releaseHold(retentionAuditCtx(actor), actor.id, 'default', id, reason);
  } catch (e) {
    if (!(e instanceof AuditUnavailableError)) throw e;
    redirect('/settings/retention?e=audit_unavailable');
  }
  if (!hold) redirect('/settings/retention?e=hold_not_found');
  revalidatePath('/settings/retention');
}

/* ------------------------------------------------------------------ exports */
// SQ-987 slice 3, redeye_squareup#280. src/lib/exports.ts's createExport
// writes its own export.requested (and, for a sync run, export.completed/
// export.failed) audit rows, same reasoning as retentionAuditCtx above: no
// Request object exists in a server action, so the AuditCtx is built by
// hand, matching scripts/exports-run.mjs and scripts/retention-purge.mjs
// for a caller with no request either.
function exportAuditCtx(actor: { id: string; handle: string; kind: string }): AuditCtx {
  return { actor: { id: actor.id, handle: actor.handle, kind: actor.kind }, requestId: null, ip: null, tenant: 'default' };
}

function splitList(v: string | null): string[] {
  if (!v) return [];
  return v.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
}

export async function requestExportAction(form: FormData) {
  const actor = await requireAdminWriter();
  const scope = {
    rooms: splitList(str(form, 'rooms')),
    projects: splitList(str(form, 'projects')),
    issues: splitList(str(form, 'issues')),
    actors: splitList(str(form, 'actors')),
    from: str(form, 'from'),
    to: str(form, 'to'),
  };
  const caverCase = str(form, 'caver_case');

  try {
    await createExport(exportAuditCtx(actor), actor.id, 'default', { scope, caver_case: caverCase });
  } catch (e) {
    redirect(`/settings/exports?e=${encodeURIComponent((e as Error).message)}`);
  }
  revalidatePath('/settings/exports');
  redirect('/settings/exports?saved=1');
}

/**
 * Mints a download link and sends the admin's browser straight to it. A
 * relative redirect (not an absolute URL built from SQUAREUP_PUBLIC_URL)
 * on purpose: a server action has no Request to read a host from, and
 * Next's own `redirect()` resolves a relative path against the app's own
 * origin, which is exactly where this download route lives.
 */
export async function mintExportDownloadAction(form: FormData) {
  const actor = await requireAdminWriter();
  const id = str(form, 'id');
  if (!id) redirect('/settings/exports?e=export_not_found');

  const link = await mintDownloadLink('default', id);
  if (!link) redirect('/settings/exports?e=export_not_ready');
  redirect(`/api/v1/exports/download?token=${encodeURIComponent(link.token)}`);
}
