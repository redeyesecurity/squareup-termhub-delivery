import Link from 'next/link';
import { requireScope } from '@/lib/session';
import { WINDOWS, fmtMinutes, parseWindow, teamReport, type ActorStats, type Fleet } from '@/lib/team';
import { PageHeader } from '@/components/IssueList';
import { Avatar, Panel, Stat, timeAgo } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Team' };

const GOOD = 'rgb(var(--tone-good-ink))';
const WARN = 'rgb(var(--tone-warn-ink))';
const BAD = 'rgb(var(--tone-bad-ink))';
const CLAIM = 'rgb(var(--tone-claim-ink))';

function Metric({ label, value, tone, hint }: { label: string; value: React.ReactNode; tone?: string; hint?: string }) {
  return (
    <div className="min-w-0" title={hint}>
      <p className="eyebrow truncate" style={{ fontSize: '0.5625rem' }}>{label}</p>
      <p className="display text-[17px] leading-none" style={{ color: tone }}>{value}</p>
    </div>
  );
}

function Row({ m }: { m: ActorStats }) {
  const problems = m.bugs_found + m.security_found;
  return (
    <div className={`border-b hairline px-4 py-3 last:border-b-0 ${m.active ? '' : 'opacity-55'}`}>
      <div className="mb-2.5 flex flex-wrap items-center gap-2.5">
        <Avatar handle={m.handle} name={m.display_name} kind={m.kind} hue={m.avatar_hue} size={26} />
        <Link href={`/people/${m.handle}`} className="mono text-[13px] font-medium hover:underline">{m.handle}</Link>
        <span className="text-[11px] text-faint">
          {m.kind === 'human' ? 'person' : m.integration ? 'integration' : 'agent'}
          {m.title ? ` · ${m.title}` : ''}
          {m.kind === 'agent' && m.registrar ? ` · registered by ${m.registrar}` : ''}
        </span>
        <span className="ml-auto text-[11px] text-faint">
          {m.last_seen ? `last moved ${timeAgo(m.last_seen)}` : m.last_seen_at ? `seen ${timeAgo(m.last_seen_at)}, no moves in window` : 'never seen'}
        </span>
      </div>
      <div className="grid grid-cols-4 gap-x-3 gap-y-2.5 sm:grid-cols-6 lg:grid-cols-12">
        <Metric label="Touched" value={m.touched} hint="Distinct issues with any action by this actor" />
        <Metric label="Created" value={m.created} />
        <Metric label="Closed" value={m.closed} tone={m.closed ? GOOD : undefined} hint="Transitions into a done status" />
        <Metric label="Reopened" value={m.reopened} tone={m.reopened ? WARN : undefined} />
        <Metric label="Problems" value={problems} tone={problems ? WARN : undefined}
          hint={`${m.bugs_found} bugs, ${m.security_found} security`} />
        <Metric label="Sec. fixed" value={m.security_fixed} tone={m.security_fixed ? GOOD : undefined}
          hint="Done transitions on issues labelled security" />
        <Metric label="Claims" value={`${m.claims}/${m.released}`} tone={m.claims ? CLAIM : undefined} hint="taken / released" />
        <Metric label="Waiting" value={fmtMinutes(m.wait_median_minutes)} tone={m.wait_median_minutes != null && m.wait_median_minutes > 240 ? WARN : undefined}
          hint="Median time from taking a claim to the first thing done about it" />
        <Metric label="Stalled" value={m.claims_stalled + m.expired_now}
          tone={m.claims_stalled + m.expired_now ? BAD : undefined}
          hint={`${m.claims_stalled} claims with no movement, ${m.expired_now} held past the lease right now`} />
        <Metric label="Comments" value={m.comments} />
        <Metric label="Chat" value={m.chat} />
        <Metric label="Active" value={`${m.active_days}d·${m.active_hours}h`} hint="Distinct days and hours with activity" />
      </div>
    </div>
  );
}

function FleetPanel({ f }: { f: Fleet }) {
  const t = f.totals;
  const problems = t.bugs_found + t.security_found;
  const title = f.human ? (
    <span className="flex items-center gap-2.5">
      <Avatar handle={f.human.handle} name={f.human.display_name} kind="human" hue={f.human.avatar_hue} size={24} />
      <span className="display text-[15px]">{f.human.display_name}</span>
      <span className="text-[11px] text-faint">
        {t.agents} agent{t.agents === 1 ? '' : 's'}, {t.agents_active} active
      </span>
    </span>
  ) : (
    <span className="flex items-center gap-2.5">
      <span className="display text-[15px]">No registrar</span>
      <span className="text-[11px] text-faint">{t.agents} agent{t.agents === 1 ? '' : 's'} nobody answers for</span>
    </span>
  );
  return (
    <Panel
      title={title}
      pad={false}
      action={
        <span className="hidden gap-4 text-[11px] text-faint sm:flex">
          <span>touched <b className="text-ink">{t.touched}</b></span>
          <span>closed <b style={{ color: GOOD }}>{t.closed}</b></span>
          <span>problems <b style={{ color: problems ? WARN : undefined }}>{problems}</b></span>
          <span>security fixed <b style={{ color: t.security_fixed ? GOOD : undefined }}>{t.security_fixed}</b></span>
          <span>waiting <b>{fmtMinutes(t.wait_median_minutes)}</b></span>
        </span>
      }
    >
      {f.members.map((m) => <Row key={m.id} m={m} />)}
    </Panel>
  );
}

export default async function TeamPage({ searchParams }: { searchParams: Promise<{ window?: string }> }) {
  const { scope } = await requireScope('/team');
  const { window: w } = await searchParams;
  const window = parseWindow(w);
  const report = await teamReport(scope, window);

  const all = report.fleets.flatMap((f) => f.members);
  // Integration identities (caver, github) are not workers: out of the denominator.
  const agents = all.filter((m) => m.kind === 'agent' && !m.integration);
  const sum = (k: keyof ActorStats) => all.reduce((n, m) => n + Number(m[k] ?? 0), 0);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Perspective by agent"
        title="Team"
        subtitle="Effort and outcomes per actor, grouped by whoever answers for it. Derived from the event log, not typed by anyone."
        actions={
          <div className="flex gap-1">
            {Object.entries(WINDOWS).map(([key, v]) => (
              <Link key={key} href={`/team?window=${key}`}
                className={`btn btn-sm ${key === window ? 'btn-primary' : 'btn-glass'}`}>{v.label.replace('Last ', '')}</Link>
            ))}
          </div>
        }
      />

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Agents active" value={`${agents.filter((a) => a.active).length}/${agents.length}`} />
        <Stat label="Issues touched" value={sum('touched')} />
        <Stat label="Closed" value={sum('closed')} tone={GOOD} />
        <Stat label="Problems found" value={sum('bugs_found') + sum('security_found')} tone={WARN} />
        <Stat label="Security fixed" value={sum('security_fixed')} tone={GOOD} />
        <Stat label="Stalled claims" value={sum('claims_stalled') + sum('expired_now')} tone={BAD} />
      </div>

      <div className="space-y-4">
        {report.fleets.map((f) => <FleetPanel key={f.human?.id ?? 'none'} f={f} />)}
      </div>

      {report.integrations.count > 0 && (
        <details className="mt-3 text-[11px] text-faint">
          <summary className="cursor-pointer">Integrations</summary>
          <p className="mt-1">
            {report.integrations.count} integration identit{report.integrations.count === 1 ? 'y' : 'ies'} (caver, github, forgejo)
            touched {report.integrations.touched} issues and closed {report.integrations.closed}. They are not workers and are not in any group above.
          </p>
        </details>
      )}

      <p className="mt-4 text-[11px] text-faint">
        {report.code_host_closed > 0 && <>{report.code_host_closed} more moved to done by a merge on the code host, with no actor the pull request names, so no row above is credited. </>}
        {report.label}. Touched counts distinct issues with any action. Closed and security fixed count transitions into a done
        status. Waiting is the median time from taking a claim to the first thing done about it. Stalled is claims with no movement
        in the window plus anything held past its lease right now. The same numbers: <span className="mono">GET /api/v1/team?window={window}</span>.
      </p>
    </div>
  );
}
