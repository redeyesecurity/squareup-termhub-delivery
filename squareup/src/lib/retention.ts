// Extensions required, not style: scripts/retention-purge.mjs and
// scripts/retention-check.mjs import this file (and its own imports) directly,
// and Node strips rather than compiles a script's imports, so an
// extensionless specifier is a hard ERR_MODULE_NOT_FOUND at import time
// (db.ts's own comment, SQ-809; same pattern as src/lib/audit-anchor.ts).
import { q, q1, tx } from './db.ts';
import { auditCtx, auditedTx, recordAudit, type AuditCtx } from './audit.ts';
import { logger } from './logger.ts';
import {
  planRow,
  type RetentionKind, type RetentionPolicy, type LegalHold, type RetentionRow,
  type PolicyScopeType, type HoldScopeType, type AuditAnchor,
} from './retention-plan.ts';

export type { RetentionRow, PolicyScopeType, HoldScopeType, AuditAnchor };

/**
 * Retention policies, legal holds, and the purge that applies them (SQ-987
 * slice 2, redeye_squareup#274). This is the impure half of the feature:
 * fetch policies/holds/the anchor from Postgres, hand each candidate row to
 * `retention-plan.ts`'s pure `planRow`, and act on the verdict. The planner
 * has no imports and is pinned by scripts/retention-check.mjs; this module
 * is where those answers turn into SQL.
 */

const DEFAULT_TENANT = 'default';
export const DEFAULT_PURGE_CAP = 10_000;

export { type RetentionKind, type RetentionPolicy, type LegalHold };

/* ------------------------------------------------------------- policies */

export interface PolicyInput {
  scope_type: PolicyScopeType;
  scope_key: string | null;
  kind: RetentionKind;
  days: number | null;
}

export async function listPolicies(tenant = DEFAULT_TENANT): Promise<RetentionPolicy[]> {
  return q<RetentionPolicy>(
    `select tenant, scope_type, scope_key, kind, days
       from squareup.retention_policies
      where tenant = $1
      order by kind, scope_type, scope_key nulls first`,
    [tenant]
  );
}

function assertValidPolicyInput(p: PolicyInput): void {
  if (!['tenant', 'room', 'project'].includes(p.scope_type)) {
    throw new Error(`invalid scope_type: ${p.scope_type}`);
  }
  if (!['messages', 'comments', 'attachments', 'audit'].includes(p.kind)) {
    throw new Error(`invalid kind: ${p.kind}`);
  }
  if (p.scope_type === 'tenant' && p.scope_key != null) {
    throw new Error(`a tenant-scoped policy must not carry a scope_key`);
  }
  if (p.scope_type !== 'tenant' && !p.scope_key) {
    throw new Error(`a ${p.scope_type}-scoped policy needs a scope_key`);
  }
  if (p.days != null && !(Number.isInteger(p.days) && p.days > 0)) {
    throw new Error(`days must be a positive integer or null`);
  }
}

/**
 * Upsert a whole list of policies in one call (the Settings table and
 * `PUT /api/v1/admin/retention/policies` both edit as a batch). One
 * `retention.policy.update` audit row for the whole call, naming what
 * changed, not one per row: an operator editing five rows at once should not
 * flood the chain with five near-identical entries for a single click.
 */
export async function upsertPolicies(
  ctx: AuditCtx,
  actorId: string | null,
  tenant: string,
  items: PolicyInput[]
): Promise<RetentionPolicy[]> {
  for (const p of items) assertValidPolicyInput(p);

  // Fail-closed (#466): a policy decides what the purge deletes, so the
  // change and its `retention.policy.update` row commit together, or the
  // change is refused (AuditUnavailableError, 503 `audit_unavailable`).
  await auditedTx({ ...ctx, tenant }, async (c) => {
    for (const p of items) {
      await c.q(
        `insert into squareup.retention_policies (tenant, scope_type, scope_key, kind, days, updated_by, updated_at)
         values ($1,$2,$3,$4,$5,$6, now())
         on conflict (tenant, scope_type, coalesce(scope_key, ''), kind) do update
           set days = excluded.days, updated_by = excluded.updated_by, updated_at = now()`,
        [tenant, p.scope_type, p.scope_key, p.kind, p.days, actorId]
      );
    }
    return {
      value: undefined,
      audit: {
        action: 'retention.policy.update',
        objectType: 'retention_policy',
        objectId: tenant,
        detail: { tenant, count: items.length, policies: items },
      },
    };
  });

  return listPolicies(tenant);
}

/* ----------------------------------------------------------------- holds */

export interface LegalHoldRow extends LegalHold {
  id: string;
  reason: string;
  placed_by: string | null;
  placed_at: string;
  released_by: string | null;
}

export interface HoldInput {
  scope_type: HoldScopeType;
  scope_key: string;
  reason: string;
}

export async function listHolds(tenant = DEFAULT_TENANT, activeOnly = false): Promise<LegalHoldRow[]> {
  return q<LegalHoldRow>(
    `select id, tenant, scope_type, scope_key, reason, placed_by, placed_at, released_by, released_at
       from squareup.legal_holds
      where tenant = $1 ${activeOnly ? 'and released_at is null' : ''}
      order by released_at is null desc, placed_at desc`,
    [tenant]
  );
}

export async function placeHold(
  ctx: AuditCtx,
  actorId: string | null,
  tenant: string,
  input: HoldInput
): Promise<LegalHoldRow> {
  if (!['room', 'project', 'issue', 'actor'].includes(input.scope_type)) {
    throw new Error(`invalid scope_type: ${input.scope_type}`);
  }
  if (!input.scope_key?.trim()) throw new Error('scope_key is required');
  if (!input.reason?.trim()) throw new Error('reason is required');

  const row = await q1<LegalHoldRow>(
    `insert into squareup.legal_holds (tenant, scope_type, scope_key, reason, placed_by, placed_at)
     values ($1,$2,$3,$4,$5, now())
     returning id, tenant, scope_type, scope_key, reason, placed_by, placed_at, released_by, released_at`,
    [tenant, input.scope_type, input.scope_key.trim(), input.reason.trim(), actorId]
  );
  if (!row) throw new Error('legal hold insert returned no row');

  await recordAudit({ ...ctx, tenant }, {
    action: 'retention.hold.place',
    objectType: 'legal_hold',
    objectId: row.id,
    detail: { tenant, scope_type: input.scope_type, scope_key: input.scope_key, reason: input.reason },
  });

  return row;
}

/** Releases a hold (sets released_by/released_at). Never deletes the row: the hold's own history is part of the record. */
export async function releaseHold(
  ctx: AuditCtx,
  actorId: string | null,
  tenant: string,
  id: string,
  reason: string
): Promise<LegalHoldRow | null> {
  if (!reason?.trim()) throw new Error('a release reason is required');

  // Fail-closed (#466): releasing a hold makes what it protected purgeable
  // again, so the release and its `retention.hold.release` row commit
  // together, or the release is refused (AuditUnavailableError, 503
  // `audit_unavailable`). Placing a hold stays fail-open: it is the
  // protective half.
  return auditedTx({ ...ctx, tenant }, async (c) => {
    const row = (await c.q1(
      `update squareup.legal_holds
          set released_by = $1, released_at = now()
        where id = $2 and tenant = $3 and released_at is null
        returning id, tenant, scope_type, scope_key, reason, placed_by, placed_at, released_by, released_at`,
      [actorId, id, tenant]
    )) as LegalHoldRow | null;
    if (!row) return { value: null, audit: null };
    return {
      value: row,
      audit: {
        action: 'retention.hold.release',
        objectType: 'legal_hold',
        objectId: row.id,
        detail: { tenant, scope_type: row.scope_type, scope_key: row.scope_key, release_reason: reason.trim() },
      },
    };
  });
}

/* ------------------------------------------------------------------ purge */

interface Candidate {
  id: string | number;
  row: RetentionRow;
}

/**
 * The tenant's current chain head, `{seq, at}`. `at` comes straight off
 * `audit_chain_heads` (the anchored row's own timestamp, stored there at
 * anchor time, db/035), never by joining back to `audit_events`: a prior
 * purge may already have removed the row at `seq`, and the whole point of
 * storing `at` on the head is that this lookup keeps working once it has.
 */
async function fetchAnchor(tenant: string): Promise<AuditAnchor | null> {
  const head = await q1<{ seq: string; at: string | null }>(
    `select seq, at from squareup.audit_chain_heads where tenant = $1`,
    [tenant]
  );
  if (!head || head.at == null) return null; // no anchor, or one taken before `at` existed: not yet usable
  return { seq: Number(head.seq), at: head.at };
}

/** Smallest configured `days` across every policy for this tenant+kind, or null if none is configured (nothing to purge, so the caller skips the kind entirely). A row's own resolved policy can only be one of these, so filtering on the minimum is always a safe superset (see retention-plan.ts's module doc). */
function minDays(policies: RetentionPolicy[], tenant: string, kind: RetentionKind): number | null {
  const days = policies
    .filter((p) => p.tenant === tenant && p.kind === kind && p.days != null)
    .map((p) => p.days as number);
  return days.length ? Math.min(...days) : null;
}

/** The three ordinary, age-only kinds. Audit has its own fetch (`fetchAuditCandidates`): its bound is a chain position, not a date. */
async function fetchCandidates(
  kind: 'messages' | 'comments' | 'attachments',
  tenant: string,
  cutoff: Date,
  limit: number
): Promise<Candidate[]> {
  if (kind === 'messages') {
    const rows = await q<{ id: string; created_at: string; room_key: string; project_key: string | null; issue_key: string | null; actor_id: string | null }>(
      `select m.id::text as id, m.created_at, r.key as room_key, p.key as project_key, i.key as issue_key, m.author_id as actor_id
         from squareup.chat_messages m
         join squareup.chat_rooms r on r.id = m.room_id
         left join squareup.issues i on i.id = m.issue_id
         left join squareup.projects p on p.id = i.project_id
        where m.created_at < $1
        order by m.created_at asc
        limit $2`,
      [cutoff.toISOString(), limit]
    );
    return rows.map((r) => ({
      id: r.id,
      row: { tenant, kind, created_at: r.created_at, room_key: r.room_key, project_key: r.project_key, issue_key: r.issue_key, actor_id: r.actor_id },
    }));
  }
  if (kind === 'comments') {
    const rows = await q<{ id: string; created_at: string; project_key: string; issue_key: string; actor_id: string }>(
      `select c.id::text as id, c.created_at, p.key as project_key, i.key as issue_key, c.author_id as actor_id
         from squareup.comments c
         join squareup.issues i on i.id = c.issue_id
         join squareup.projects p on p.id = i.project_id
        where c.created_at < $1
        order by c.created_at asc
        limit $2`,
      [cutoff.toISOString(), limit]
    );
    return rows.map((r) => ({
      id: r.id,
      row: { tenant, kind, created_at: r.created_at, room_key: null, project_key: r.project_key, issue_key: r.issue_key, actor_id: r.actor_id },
    }));
  }
  // kind === 'attachments'
  const rows = await q<{ id: string; created_at: string; project_key: string; issue_key: string; actor_id: string | null }>(
    `select a.id::text as id, a.created_at, p.key as project_key, i.key as issue_key, a.uploaded_by as actor_id
       from squareup.attachments a
       join squareup.issues i on i.id = a.issue_id
       join squareup.projects p on p.id = i.project_id
      where a.created_at < $1
      order by a.created_at asc
      limit $2`,
    [cutoff.toISOString(), limit]
  );
  return rows.map((r) => ({
    id: r.id,
    row: { tenant, kind, created_at: r.created_at, room_key: null, project_key: r.project_key, issue_key: r.issue_key, actor_id: r.actor_id },
  }));
}

/**
 * Audit candidates are bounded by chain position, never by date: eligibility
 * is `seq <= anchor.seq` (see retention-plan.ts's module doc), so there is
 * no reason to scan anything past the anchor at all. `maxSeq` is null when
 * there is no usable anchor yet, in which case there are, by definition, no
 * candidates.
 */
async function fetchAuditCandidates(tenant: string, maxSeq: number | null, limit: number): Promise<Candidate[]> {
  if (maxSeq == null) return [];
  const rows = await q<{ id: string; at: string; room_key: string | null; project_key: string | null; actor_id: string | null; seq: string }>(
    `select id::text as id, at, room_key, project_key, actor_id::text as actor_id, seq
       from squareup.audit_events
      where tenant = $1 and seq <= $2
      order by seq asc
      limit $3`,
    [tenant, maxSeq, limit]
  );
  return rows.map((r) => ({
    id: r.id,
    // audit_events carries no issue_key column, so an issue-scoped hold does
    // not reach audit rows today; room/project/actor holds do.
    row: { tenant, kind: 'audit', created_at: r.at, room_key: r.room_key, project_key: r.project_key, issue_key: null, actor_id: r.actor_id, seq: Number(r.seq) },
  }));
}

async function deleteRows(kind: RetentionKind, ids: (string | number)[]): Promise<void> {
  if (!ids.length) return;
  if (kind === 'messages') {
    await q(`delete from squareup.chat_messages where id = any($1::bigint[])`, [ids.map(Number)]);
    return;
  }
  if (kind === 'comments') {
    await q(`delete from squareup.comments where id = any($1::uuid[])`, [ids]);
    return;
  }
  if (kind === 'attachments') {
    await q(`delete from squareup.attachments where id = any($1::uuid[])`, [ids]);
    return;
  }
  await purgeAuditRows(ids);
}

/**
 * The one path in this codebase allowed to delete a row from
 * squareup.audit_events. That table refuses DELETE by trigger
 * (`squareup.audit_events_immutable()`, db/034 + the carve-out in db/035)
 * unless `squareup.allow_audit_purge` is `SET LOCAL`'d to `'on'` for the
 * length of the deleting transaction, which is exactly what this function
 * does and nothing else in the app does. `runPurge` only ever calls this
 * with ids that `planRow` already confirmed sit at or before a qualifying
 * anchor (never anything after it); this is not itself a second check of
 * that, on purpose, so there is exactly one place (`retention-plan.ts`)
 * that decides which audit rows are eligible.
 */
async function purgeAuditRows(ids: (string | number)[]): Promise<void> {
  if (!ids.length) return;
  await tx(async (c) => {
    await c.q(`set local squareup.allow_audit_purge = 'on'`);
    await c.q(`delete from squareup.audit_events where id = any($1::bigint[])`, [ids.map(Number)]);
  });
}

export interface PurgeKindCounts {
  candidates: number;
  held: number;
  expired: number;
  purged: number;
}

export interface PurgeResult {
  tenant: string;
  dry_run: boolean;
  cap: number;
  at: string;
  counts: Record<RetentionKind, PurgeKindCounts>;
  policies_snapshot: RetentionPolicy[];
}

const KINDS: RetentionKind[] = ['messages', 'comments', 'attachments', 'audit'];

/**
 * Run one purge pass. Per kind, in order, up to a shared `cap` (default
 * 10,000) spent across the whole run, not per kind: a run that finds 10,000
 * expired messages does zero more work on comments/attachments/audit that
 * pass, rather than multiplying the cap by four kinds.
 *
 * `dryRun: true` runs every step (fetch, plan, count) and skips only the
 * DELETE, so the counts a dry run reports are exactly what a real run would
 * do against the same data. Always records one `retention.purge` audit row,
 * dry run or not: "we checked and found nothing to do" is itself worth a
 * record for an operator reading the chain later.
 */
export async function runPurge(
  ctx: AuditCtx,
  opts: { tenant?: string; dryRun?: boolean; cap?: number } = {}
): Promise<PurgeResult> {
  const tenant = opts.tenant ?? DEFAULT_TENANT;
  const dryRun = opts.dryRun ?? false;
  const cap = opts.cap ?? DEFAULT_PURGE_CAP;
  const now = new Date();

  const [policies, holds, anchor] = await Promise.all([
    listPolicies(tenant),
    listHolds(tenant, true),
    fetchAnchor(tenant),
  ]);

  const counts = {} as Record<RetentionKind, PurgeKindCounts>;
  let budget = cap;

  for (const kind of KINDS) {
    counts[kind] = { candidates: 0, held: 0, expired: 0, purged: 0 };
    if (budget <= 0) continue;
    const days = minDays(policies, tenant, kind);
    if (days == null) continue; // no policy configured for this kind: keep forever, skip the scan entirely

    let candidates: Candidate[];
    if (kind === 'audit') {
      // Bounded by chain position, not date: eligibility is seq <= anchor.seq
      // (retention-plan.ts's module doc), so nothing past the anchor is even
      // fetched. Whether the anchor is actually old enough is re-checked per
      // row by planRow below, against that ROW's own resolved policy: `days`
      // above is only the least permissive configured window, used to decide
      // whether to scan at all, and a room/project-scoped audit policy can
      // name a different (and binding) `days` than the tenant-wide one.
      candidates = await fetchAuditCandidates(tenant, anchor?.seq ?? null, budget);
    } else {
      const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
      candidates = await fetchCandidates(kind, tenant, cutoff, budget);
    }
    counts[kind].candidates = candidates.length;

    const toDelete: (string | number)[] = [];
    for (const cand of candidates) {
      const verdict = planRow(cand.row, policies, holds, now, kind === 'audit' ? anchor : undefined);
      if (verdict.held) counts[kind].held++;
      if (verdict.expired) counts[kind].expired++;
      if (verdict.purge) toDelete.push(cand.id);
    }
    counts[kind].purged = toDelete.length;

    if (!dryRun && toDelete.length) {
      try {
        await deleteRows(kind, toDelete);
      } catch (err) {
        logger.error('retention.purge_delete_failed', `deleting ${kind} rows failed: ${(err as Error).message}`, { tenant, kind, count: toDelete.length });
        counts[kind].purged = 0;
        continue;
      }
    }
    budget -= toDelete.length;
  }

  const result: PurgeResult = { tenant, dry_run: dryRun, cap, at: now.toISOString(), counts, policies_snapshot: policies };

  await recordAudit({ ...ctx, tenant }, {
    action: 'retention.purge',
    objectType: 'retention_purge',
    objectId: tenant,
    detail: { tenant, dry_run: dryRun, cap, counts, policies_snapshot: policies },
  });

  return result;
}

export { auditCtx };
