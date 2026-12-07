import { placeLegalHoldAction, releaseLegalHoldAction, upsertRetentionPolicyAction } from '@/app/actions';
import { q } from '@/lib/db';
import { requireAdmin } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Panel, timeAgo } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Retention & legal hold' };

const ERRORS: Record<string, string> = {
  scope_key_required: 'A room or project policy needs a scope key.',
  policy_invalid: 'That policy was not valid.',
  hold_invalid: 'A hold needs a scope, a scope key, and a reason.',
  release_reason_required: 'Releasing a hold needs a reason.',
  hold_not_found: 'That hold is already released, or does not exist.',
  audit_unavailable: 'Not saved: its audit record could not be written, so nothing was changed. Try again shortly.',
};

const KINDS = ['messages', 'comments', 'attachments', 'audit'] as const;
const POLICY_SCOPES = ['tenant', 'room', 'project'] as const;
const HOLD_SCOPES = ['room', 'project', 'issue', 'actor'] as const;

interface PolicyRow {
  id: string; scope_type: string; scope_key: string | null; kind: string; days: number | null;
  updated_at: string; updated_by_handle: string | null;
}
interface HoldRow {
  id: string; scope_type: string; scope_key: string; reason: string;
  placed_at: string; placed_by_handle: string | null;
  released_at: string | null; released_by_handle: string | null;
}

const scopeChip = (scope_type: string, scope_key: string | null) => (
  <span className="chip" style={{ fontSize: '0.5625rem' }}>{scope_type}{scope_key ? `:${scope_key}` : ''}</span>
);

/**
 * Retention & legal hold (SQ-987 slice 2, redeye_squareup#274). Policy edits
 * and hold place/release all go through src/app/actions.ts, which calls
 * straight into src/lib/retention.ts: the same functions
 * PUT/POST/DELETE /api/v1/admin/retention/{policies,holds} call, so this
 * page and the API end up in the same audit trail without duplicating any
 * recordAudit call.
 */
export default async function RetentionPage({
  searchParams,
}: { searchParams: Promise<{ e?: string }> }) {
  await requireAdmin('/settings/retention');
  const { e } = await searchParams;

  const [policies, holds] = await Promise.all([
    q<PolicyRow>(
      `select p.id, p.scope_type, p.scope_key, p.kind, p.days, p.updated_at, u.handle as updated_by_handle
         from squareup.retention_policies p
         left join squareup.actors u on u.id = p.updated_by
        where p.tenant = 'default'
        order by p.kind, p.scope_type, p.scope_key nulls first`),
    q<HoldRow>(
      `select h.id, h.scope_type, h.scope_key, h.reason, h.placed_at, pl.handle as placed_by_handle,
              h.released_at, rl.handle as released_by_handle
         from squareup.legal_holds h
         left join squareup.actors pl on pl.id = h.placed_by
         left join squareup.actors rl on rl.id = h.released_by
        where h.tenant = 'default'
        order by h.released_at is null desc, h.placed_at desc`),
  ]);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Admin"
        title="Retention & legal hold"
        subtitle="How long messages, comments, attachments and audit rows live, and what a legal hold freezes regardless of policy."
      />

      {e && (
        <p className="mb-4 rounded-lg px-3 py-2 text-xs"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {ERRORS[e] ?? 'That did not work.'}
        </p>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-5">
          <Panel title={`Retention policies (${policies.length})`} pad={false}>
            {policies.length === 0 && (
              <p className="px-4 py-3 text-[12px] text-faint">
                No policies configured. Retention is opt-in: nothing purges, for any kind, until a policy exists.
              </p>
            )}
            {policies.map((p) => (
              <form key={p.id} action={upsertRetentionPolicyAction}
                className="flex flex-wrap items-center gap-2.5 border-b hairline px-4 py-3 last:border-b-0">
                <input type="hidden" name="scope_type" value={p.scope_type} />
                <input type="hidden" name="scope_key" value={p.scope_key ?? ''} />
                <input type="hidden" name="kind" value={p.kind} />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium">
                    {scopeChip(p.scope_type, p.scope_key)} <span className="mono">{p.kind}</span>
                  </p>
                  <p className="mono text-[11px] text-faint">
                    updated {timeAgo(p.updated_at)}{p.updated_by_handle ? ` by @${p.updated_by_handle}` : ''}
                  </p>
                </div>
                <label className="flex items-center gap-1.5 text-[12px]">
                  <input name="days" type="number" min={1} defaultValue={p.days ?? ''} placeholder="forever" className="field w-20" />
                  days
                </label>
                <button type="submit" className="btn btn-glass btn-sm">Save</button>
              </form>
            ))}
          </Panel>

          <Panel title={`Legal holds (${holds.length})`} pad={false}>
            {holds.length === 0 && <p className="px-4 py-3 text-[12px] text-faint">No holds have ever been placed.</p>}
            {holds.map((h) => (
              <div key={h.id} className="border-b hairline px-4 py-3 last:border-b-0">
                <p className="flex items-center gap-1.5 text-[13px] font-medium">
                  {scopeChip(h.scope_type, h.scope_key)}
                  {h.released_at
                    ? <span className="chip" style={{ fontSize: '0.5625rem' }}>released</span>
                    : (
                      <span className="chip" style={{ background: 'rgb(var(--tone-warn) / 0.14)', borderColor: 'rgb(var(--tone-warn) / 0.4)', color: 'rgb(var(--tone-warn-ink))', fontSize: '0.5625rem' }}>
                        held
                      </span>
                    )}
                </p>
                <p className="text-[12.5px] text-dim">{h.reason}</p>
                <p className="mono text-[11px] text-faint">
                  placed {timeAgo(h.placed_at)}{h.placed_by_handle ? ` by @${h.placed_by_handle}` : ''}
                  {h.released_at && ` · released ${timeAgo(h.released_at)}${h.released_by_handle ? ` by @${h.released_by_handle}` : ''}`}
                </p>
                {!h.released_at && (
                  <form action={releaseLegalHoldAction} className="mt-2 flex items-center gap-1.5">
                    <input type="hidden" name="id" value={h.id} />
                    <input name="reason" required placeholder="Release reason" className="field flex-1 text-[12px]" />
                    <button type="submit" className="btn btn-ghost btn-sm">Release</button>
                  </form>
                )}
              </div>
            ))}
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel title="Add / edit policy">
            <form action={upsertRetentionPolicyAction} className="space-y-3">
              <div>
                <label className="label" htmlFor="rp-scope">Scope</label>
                <select id="rp-scope" name="scope_type" className="field" defaultValue="tenant">
                  {POLICY_SCOPES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="rp-key">Scope key</label>
                <input id="rp-key" name="scope_key" className="field mono" placeholder="room or project key (blank for tenant)" />
              </div>
              <div>
                <label className="label" htmlFor="rp-kind">Kind</label>
                <select id="rp-kind" name="kind" className="field" defaultValue="messages">
                  {KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="rp-days">Days</label>
                <input id="rp-days" name="days" type="number" min={1} className="field" placeholder="blank = forever" />
              </div>
              <button type="submit" className="btn btn-primary w-full">Save policy</button>
              <p className="text-[11px] leading-relaxed text-faint">
                Same key (scope + kind) as an existing row updates it in place. A room or project policy beats the
                tenant policy for the same kind.
              </p>
            </form>
          </Panel>

          <Panel title="Place hold">
            <form action={placeLegalHoldAction} className="space-y-3">
              <div>
                <label className="label" htmlFor="lh-scope">Scope</label>
                <select id="lh-scope" name="scope_type" className="field" defaultValue="room">
                  {HOLD_SCOPES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="lh-key">Scope key</label>
                <input id="lh-key" name="scope_key" required className="field mono" placeholder="room/project/issue key or actor id" />
              </div>
              <div>
                <label className="label" htmlFor="lh-reason">Reason</label>
                <textarea id="lh-reason" name="reason" required rows={3} className="field" placeholder="Why this is under hold" />
              </div>
              <button type="submit" className="btn btn-primary w-full">Place hold</button>
              <p className="text-[11px] leading-relaxed text-faint">
                Blocks purge for this scope across every kind, regardless of any retention policy, until released.
              </p>
            </form>
          </Panel>
        </div>
      </div>
    </div>
  );
}
