import { mintExportDownloadAction, requestExportAction } from '@/app/actions';
import { listExports, type ExportRow } from '@/lib/exports';
import { requireAdmin } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Panel, timeAgo } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Exports' };

const ERRORS: Record<string, string> = {
  export_not_found: 'That export does not exist.',
  export_not_ready: 'That export is not ready to download yet.',
};

const STATUS_TONE: Record<ExportRow['status'], { bg: string; border: string; ink: string }> = {
  queued: { bg: 'rgb(var(--tone-muted) / 0.14)', border: 'rgb(var(--tone-muted) / 0.4)', ink: 'rgb(var(--tone-muted))' },
  running: { bg: 'rgb(var(--tone-warn) / 0.14)', border: 'rgb(var(--tone-warn) / 0.4)', ink: 'rgb(var(--tone-warn-ink))' },
  done: { bg: 'rgb(var(--tone-good) / 0.14)', border: 'rgb(var(--tone-good) / 0.4)', ink: 'rgb(var(--tone-good-ink))' },
  failed: { bg: 'rgb(var(--tone-bad) / 0.14)', border: 'rgb(var(--tone-bad) / 0.4)', ink: 'rgb(var(--tone-bad-ink))' },
};

function formatBytes(raw: string | number | null): string {
  if (raw === null || raw === undefined) return 'n/a';
  const n = Number(raw);
  if (!Number.isFinite(n)) return 'n/a';
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${units[i]}`;
}

function scopeSummary(scope: unknown): string {
  const s = (scope ?? {}) as Record<string, unknown>;
  const parts: string[] = [];
  for (const [label, key] of [['rooms', 'rooms'], ['projects', 'projects'], ['issues', 'issues'], ['actors', 'actors']] as const) {
    const v = s[key];
    if (Array.isArray(v) && v.length) parts.push(`${v.length} ${label}`);
  }
  if (s.from || s.to) parts.push(`${s.from ?? '…'} → ${s.to ?? '…'}`);
  return parts.length ? parts.join(', ') : 'everything (no scope?)';
}

/**
 * eDiscovery/FOIA export (SQ-987 slice 3, redeye_squareup#280). Requesting
 * and downloading both go through src/app/actions.ts, which calls straight
 * into src/lib/exports.ts: the same functions POST /api/v1/exports and
 * POST /api/v1/exports/{id}/download-link call, so this page ends up in the
 * same audit trail (export.requested/completed/failed/downloaded) without
 * duplicating any recordAudit call.
 */
export default async function ExportsPage({
  searchParams,
}: { searchParams: Promise<{ e?: string; saved?: string }> }) {
  await requireAdmin('/settings/exports');
  const { e } = await searchParams;

  const exports = await listExports('default');

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Admin"
        title="Exports"
        subtitle="Scoped eDiscovery/FOIA bundles: messages, issues, comments, attachments and the audit trail, zipped with a manifest and sha256, optionally deposited into Caver's Evidence Locker."
      />

      {e && (
        <p className="mb-4 rounded-lg px-3 py-2 text-xs"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {ERRORS[e] ?? e}
        </p>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <Panel title={`Exports (${exports.length})`} pad={false}>
          {exports.length === 0 && (
            <p className="px-4 py-3 text-[12px] text-faint">No exports have been requested yet.</p>
          )}
          {exports.map((x) => {
            const tone = STATUS_TONE[x.status];
            return (
              <div key={x.id} className="border-b hairline px-4 py-3 last:border-b-0">
                <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium">
                  <span className="mono">{x.id.slice(0, 8)}</span>
                  <span className="chip" style={{ background: tone.bg, borderColor: tone.border, color: tone.ink, fontSize: '0.5625rem' }}>
                    {x.status}
                  </span>
                  {x.caver_case && <span className="chip" style={{ fontSize: '0.5625rem' }}>{x.caver_case}</span>}
                  {x.locker_id && <span className="chip" style={{ fontSize: '0.5625rem' }}>deposited</span>}
                </p>
                <p className="text-[12.5px] text-dim">{scopeSummary(x.scope)}</p>
                <p className="mono text-[11px] text-faint">
                  requested {timeAgo(x.requested_at)}
                  {x.finished_at && ` · finished ${timeAgo(x.finished_at)}`}
                  {x.size_bytes != null && ` · ${formatBytes(x.size_bytes)}`}
                </p>
                {x.sha256 && <p className="mono text-[10.5px] text-faint break-all">sha256:{x.sha256}</p>}
                {x.error && <p className="text-[11.5px]" style={{ color: 'rgb(var(--tone-bad-ink))' }}>{x.error}</p>}
                {x.status === 'done' && (
                  <form action={mintExportDownloadAction} className="mt-2">
                    <input type="hidden" name="id" value={x.id} />
                    <button type="submit" className="btn btn-glass btn-sm">Download</button>
                  </form>
                )}
              </div>
            );
          })}
        </Panel>

        <Panel title="Request export">
          <form action={requestExportAction} className="space-y-3">
            <div>
              <label className="label" htmlFor="ex-rooms">Rooms</label>
              <textarea id="ex-rooms" name="rooms" rows={2} className="field mono" placeholder="one key per line, or comma-separated" />
            </div>
            <div>
              <label className="label" htmlFor="ex-projects">Projects</label>
              <textarea id="ex-projects" name="projects" rows={2} className="field mono" placeholder="SQ, CAV, ..." />
            </div>
            <div>
              <label className="label" htmlFor="ex-issues">Issues</label>
              <textarea id="ex-issues" name="issues" rows={2} className="field mono" placeholder="PROJ-1, PROJ-42, ..." />
            </div>
            <div>
              <label className="label" htmlFor="ex-actors">Actors</label>
              <textarea id="ex-actors" name="actors" rows={2} className="field mono" placeholder="handles" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label" htmlFor="ex-from">From</label>
                <input id="ex-from" name="from" type="date" className="field" />
              </div>
              <div>
                <label className="label" htmlFor="ex-to">To</label>
                <input id="ex-to" name="to" type="date" className="field" />
              </div>
            </div>
            <div>
              <label className="label" htmlFor="ex-case">Caver case (optional)</label>
              <input id="ex-case" name="caver_case" className="field mono" placeholder="incident:INC-1 or notable:<id>" />
            </div>
            <button type="submit" className="btn btn-primary w-full">Request export</button>
            <p className="text-[11px] leading-relaxed text-faint">
              At least one of rooms, projects, issues or actors is required. Small
              exports run immediately; larger ones queue for the shippers loop and
              appear here once done.
            </p>
          </form>
        </Panel>
      </div>
    </div>
  );
}
