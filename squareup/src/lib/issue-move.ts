// EXTENSION IS REQUIRED, not style: every script that imports a lib file
// directly relies on Node's stripper rather than a bundler, which does not
// resolve an extensionless specifier (db.ts's own comment, SQ-809;
// scripts/strip-mode-check.mjs guards it in CI).
import { tx } from './db.ts';
import { auditCtx, recordAudit, type AuditCtx } from './audit.ts';
import { echoHumanReply } from './echo.ts';
import { HttpError, getIssueById, type IssueRow } from './model.ts';
import { planIssueMove, type MoveStatusCategory } from './issue-move-plan.ts';
import { roleOn, type Scope } from './access.ts';
import { closeCaseRefusal } from './consequential-action.ts';
import { caverDetectionOf } from './caver-sync-plan.ts';

/**
 * Move an issue between projects, keeping every row and redirecting the old
 * key (#285, SQ-885, SQ-1298).
 *
 * The apply half of `src/lib/issue-move-plan.ts`'s pure decision: this
 * fetches the issue, the target project and its workflow, and the caller's
 * roles, hands them to `planIssueMove`, and applies whatever it decides
 * inside ONE transaction that locks both the issue row and the target
 * project row, the same `for update` reasoning `createIssue` (model.ts) gives
 * for its own number allocation: two concurrent writes into the same target
 * project must not both read the same `next_number`.
 *
 * Same shape as `src/lib/retention.ts`'s `upsertPolicies`/`placeHold`: this is
 * called from BOTH the API route (`POST /issues/{key}/move`) and the ticket
 * page's server action, and a route has a `Request` to build an `AuditCtx`
 * from while a server action does not (`retentionAuditCtx` in actions.ts
 * explains why a server action builds one by hand), so the audit write lives
 * HERE rather than being duplicated at each call site.
 *
 * Children (`parent_id`/`epic_id` pointing AT this issue) and epic links are
 * untouched: the issue keeps its `id`, only its key/project/number/status
 * change, so a row that references the id needs no rewrite at all. Older
 * aliases that already pointed at this issue need no rewrite either, for the
 * same reason: they name `issue_id`, which never changes, so a twice-moved
 * issue already answers to every key it has ever held without this function
 * touching a single alias row it did not just create.
 *
 * This issue's OWN `epic_id`/`parent_id`/`sprint_id` ARE cleared, per
 * SQ-1298: those name rows that belong to the OLD project's tree, and a move
 * that kept a foreign epic or sprint id would be worse than the
 * close-and-recreate workaround it replaces. `team` is left alone unless the
 * caller explicitly asks to change it, because `squareup.teams` carries no
 * `project_id` (001_init.sql): a team is not a project-scoped field.
 *
 * `scope` is the caller's already-loaded `Scope` (`guard()`'s result on the
 * API route, `scopeFor(actor)` in the server action), not a precomputed role:
 * the source and target project ids are only known once this transaction has
 * locked both rows, so `roleOn` runs from in here rather than asking the
 * caller to resolve it twice against two ids it may not have had yet either.
 */
export async function moveIssue(
  ctx: AuditCtx,
  key: string,
  actorId: string,
  input: { project: string; team?: string | null },
  scope: Scope
): Promise<IssueRow> {
  const result = await tx(async (c) => {
    const source = await c.q1<{
      id: string; key: string; project_id: string; project_key: string;
      status_category: MoveStatusCategory; status_name: string;
      epic_key: string | null; parent_key: string | null; sprint_id: string | null;
      claim_actor_id: string | null; claim_handle: string | null; external_ref: string | null;
    }>(
      `select i.id, i.key, i.project_id, p.key as project_key, i.external_ref,
              s.category as status_category, s.name as status_name,
              e.key as epic_key, pr.key as parent_key, i.sprint_id,
              i.claim_actor_id, cl.handle as claim_handle
         from squareup.issues i
         join squareup.projects p on p.id = i.project_id
         join squareup.statuses s on s.id = i.status_id
         left join squareup.issues e on e.id = i.epic_id
         left join squareup.issues pr on pr.id = i.parent_id
         left join squareup.actors cl on cl.id = i.claim_actor_id
        where upper(i.key) = upper($1)
        for update of i`,
      [key]
    );
    if (!source) throw new HttpError(404, 'issue_not_found', `No issue ${key}`);

    const targetRow = await c.q1<{ id: string; key: string }>(
      `select id, key from squareup.projects where upper(key) = upper($1) for update`,
      [input.project]
    );

    // The number allocation, locked before planIssueMove ever sees it, so the
    // key the plan builds is the one this transaction actually commits, never
    // recomputed afterward. `greatest(counter, max+1)` is the same
    // self-correction createIssue applies (SQ-811): a target project whose
    // counter fell behind its own max(number), for any reason, must not hand
    // this move a number that collides with an existing row.
    let nextNumber = 0;
    let statuses: Array<{ id: string; name: string; category: MoveStatusCategory; position: number; is_default: boolean }> = [];
    if (targetRow) {
      nextNumber = (await c.q1<{ next_number: number }>(
        `update squareup.projects
            set next_number = greatest(
                  next_number,
                  coalesce((select max(i.number) from squareup.issues i where i.project_id = projects.id), 0) + 1
                ) + 1
          where id = $1
         returning next_number`,
        [targetRow.id]
      ))!.next_number - 1;
      statuses = await c.q(
        `select id, name, category, position, is_default from squareup.statuses where project_id = $1`,
        [targetRow.id]
      );
    }

    const team = input.team === undefined
      ? { requested: false as const }
      : input.team === null || input.team === ''
        ? { requested: true as const, key: '', found: true, id: null }
        : await (async () => {
            const t = await c.q1<{ id: string }>(`select id from squareup.teams where lower(key) = lower($1)`, [input.team as string]);
            return { requested: true as const, key: input.team as string, found: Boolean(t), id: t?.id ?? null };
          })();

    const decision = planIssueMove({
      source: {
        id: source.id, key: source.key, projectId: source.project_id, projectKey: source.project_key,
        statusCategory: source.status_category, statusName: source.status_name,
        epicKey: source.epic_key, parentKey: source.parent_key, sprintId: source.sprint_id,
        claimActorId: source.claim_actor_id, claimHandle: source.claim_handle,
      },
      target: targetRow
        ? {
            id: targetRow.id, key: targetRow.key, nextNumber,
            statuses: statuses.map((s) => ({ id: s.id, name: s.name, category: s.category, position: s.position, isDefault: s.is_default })),
          }
        : { id: null, key: input.project, nextNumber: 0, statuses: [] },
      caller: {
        actorId, isAdmin: scope.isAdmin,
        sourceRole: roleOn(scope, source.project_id),
        targetRole: targetRow ? roleOn(scope, targetRow.id) : null,
      },
      team,
    });
    // Any refusal rolls this transaction back (tx() catches and rolls back
    // whatever this throws), so the next_number bump above never lands.
    if (!decision.ok) throw new HttpError(decision.status, decision.code, decision.message);

    // A move maps the status by category, and falls back to the target's
    // default when it has no status in the same category. A case whose
    // fallback lands in a done status would be closed by the move, which is
    // close_case without an approval (SQ-1555). Same pure check updateIssue
    // runs (SQ-1518); refusing here rolls back the next_number bump too.
    const mover = await c.q1<{ kind: string }>(`select kind from squareup.actors where id = $1`, [actorId]);
    const toCategory = statuses.find((s) => s.id === decision.targetStatusId)?.category ?? 'done';
    const closeRefused = closeCaseRefusal({
      actorKind: mover?.kind ?? 'agent',
      isCase: caverDetectionOf(source.external_ref) !== null,
      fromCategory: source.status_category,
      toCategory,
      issueKey: source.key,
    });
    if (closeRefused) throw new HttpError(403, closeRefused.code, closeRefused.message);

    await c.q(
      `update squareup.issues
          set project_id = $2, number = $3, key = $4, status_id = $5,
              team_id = case when $6 then $7::uuid else team_id end,
              epic_id = null, parent_id = null, sprint_id = null,
              version = version + 1
        where id = $1`,
      [source.id, targetRow!.id, decision.toNumber, decision.toKey, decision.targetStatusId,
       decision.teamId !== undefined, decision.teamId ?? null]
    );

    await c.q(
      `insert into squareup.issue_key_aliases (old_key, issue_id, moved_by) values (upper($1), $2, $3)
       on conflict (old_key) do nothing`,
      [source.key, source.id, actorId]
    );

    await c.q(
      `insert into squareup.events (issue_id, project_id, actor_id, kind, payload)
       values ($1,$2,$3,$4,$5::jsonb)`,
      [source.id, targetRow!.id, actorId, decision.event.kind, JSON.stringify(decision.event.payload)]
    );

    await c.q(
      `insert into squareup.comments (issue_id, author_id, body_markdown) values ($1,$2,$3)`,
      [source.id, actorId, decision.commentBody]
    );

    return { issueId: source.id, fromKey: decision.fromKey, toKey: decision.toKey, toProjectKey: decision.toProjectKey, auditDetail: decision.auditDetail };
  });

  await recordAudit(ctx, {
    action: 'issue.move', objectType: 'issue', objectId: result.toKey, projectKey: result.toProjectKey,
    detail: result.auditDetail,
  });

  // After commit, same reasoning updateIssue gives for echoing after its own
  // transaction commits: reaching the room from inside a transaction holds
  // the connection open on a round trip, and would announce a move a
  // rollback then undid. Reuses the board's existing transition echo (#56),
  // same as #285 asks for, so a moved ticket answers back in chat the same
  // way a status change does: "<who> moved it BIDS-48 -> CAVER-233".
  await echoHumanReply({ issueId: result.issueId, actorId, kind: 'transition', from: result.fromKey, to: result.toKey });

  return (await getIssueById(result.issueId))!;
}

/** Re-exported so a caller with a Request (the API route) builds its AuditCtx the usual way. */
export { auditCtx };
