import { q } from '@/lib/db';
import { projectIdList, type Scope } from '@/lib/access';
import { isIntegrationActor } from '@/lib/integration-actors';

/**
 * The team view: effort and outcomes per actor, grouped by the human
 * responsible for it (#47).
 *
 * Everything here is derived from the event log, the same rows Perspective
 * reads, so it cannot disagree with the board and nobody has to type a status
 * report. "Responsible" is `actors.created_by` walked up to the first human:
 * an agent registered by an agent belongs to whoever registered that agent.
 *
 * Reach is applied to the counts, not just the list. A scoped viewer's numbers
 * are computed over the projects and rooms it can see, and it sees only the
 * fleet it belongs to.
 */

export const WINDOWS: Record<string, { label: string; interval: string | null }> = {
  '24h': { label: 'Last 24 hours', interval: '24 hours' },
  '7d': { label: 'Last 7 days', interval: '7 days' },
  '30d': { label: 'Last 30 days', interval: '30 days' },
  all: { label: 'All time', interval: null },
};
export type Window = keyof typeof WINDOWS;

export function parseWindow(value: string | null | undefined): Window {
  return value && value in WINDOWS ? (value as Window) : '7d';
}

export interface Counts {
  touched: number; created: number; closed: number; reopened: number;
  bugs_found: number; security_found: number; security_fixed: number;
  claims: number; released: number; claims_stalled: number; expired_now: number;
  comments: number; chat: number; code_links: number;
  active_days: number; active_hours: number;
}

export interface ActorStats extends Counts {
  id: string; handle: string; display_name: string; kind: 'human' | 'agent'; title: string | null;
  avatar_hue: number; is_admin: boolean; last_seen_at: string | null;
  registrar: string | null; responsible: string | null;
  wait_median_minutes: number | null;
  first_seen: string | null; last_seen: string | null;
  /** An integration identity (caver, github, forgejo), not a worker: never counted as an agent. */
  integration: boolean;
  /** Any activity at all inside the window. */
  active: boolean;
}

export interface Fleet {
  human: { id: string; handle: string; display_name: string; avatar_hue: number } | null;
  members: ActorStats[];
  totals: Counts & { agents: number; agents_active: number; wait_median_minutes: number | null };
}

export interface TeamReport {
  window: Window; label: string; generated_at: string; fleets: Fleet[];
  /** Moves to a done status nobody is credited with: a merge webhook whose PR names no known actor (#450). */
  code_host_closed: number;
  /** Integration identities (#454): kept out of the per-actor groups, summarised on one line. */
  integrations: { count: number; touched: number; closed: number };
}

const ZERO: Counts = {
  touched: 0, created: 0, closed: 0, reopened: 0, bugs_found: 0, security_found: 0, security_fixed: 0,
  claims: 0, released: 0, claims_stalled: 0, expired_now: 0, comments: 0, chat: 0, code_links: 0,
  active_days: 0, active_hours: 0,
};
const COUNT_KEYS = Object.keys(ZERO) as (keyof Counts)[];

/** Probe litter never belongs on a team page, whatever a cancelled run left behind. */
const LITTER = /^(probe_|rbac_|racetest|sq\d+probe)/i;

export async function teamReport(scope: Scope, window: Window): Promise<TeamReport> {
  const interval = WINDOWS[window].interval;
  const projects = projectIdList(scope);           // null = unrestricted
  const rooms = scope.isScoped ? (scope.rooms ?? []).map((r) => r.id) : null;

  const [actors, events, waits, chat, expired, hostClosed] = await Promise.all([
    q<{
      id: string; handle: string; display_name: string; kind: 'human' | 'agent'; title: string | null;
      avatar_hue: number; is_admin: boolean; last_seen_at: string | null; created_by: string | null;
    }>(`select id, handle, display_name, kind, title, avatar_hue, is_admin, last_seen_at, created_by
          from squareup.actors where active order by lower(handle)`),

    q<{ actor_id: string } & Counts & { first_seen: string; last_seen: string }>(
      `select e.actor_id,
              count(distinct e.issue_id) filter (where e.issue_id is not null)::int          as touched,
              count(*) filter (where e.kind = 'issue.created')::int                            as created,
              count(*) filter (where e.kind = 'issue.transitioned' and st.category = 'done')::int as closed,
              count(*) filter (where e.kind = 'issue.transitioned' and sf.category = 'done'
                                 and coalesce(st.category, '') <> 'done')::int                as reopened,
              count(*) filter (where e.kind = 'issue.created' and i.type = 'bug')::int          as bugs_found,
              count(*) filter (where e.kind = 'issue.created' and sec.tagged)::int             as security_found,
              count(*) filter (where e.kind = 'issue.transitioned' and st.category = 'done'
                                 and sec.tagged)::int                                         as security_fixed,
              count(*) filter (where e.kind = 'issue.claimed')::int                            as claims,
              count(*) filter (where e.kind = 'issue.released')::int                           as released,
              0::int as claims_stalled, 0::int as expired_now,
              count(*) filter (where e.kind = 'issue.commented')::int                          as comments,
              0::int as chat,
              count(*) filter (where e.kind = 'issue.code_linked')::int                        as code_links,
              count(distinct date_trunc('day', e.created_at))::int                             as active_days,
              count(distinct date_trunc('hour', e.created_at))::int                            as active_hours,
              min(e.created_at) as first_seen, max(e.created_at) as last_seen
         from squareup.events e
         left join squareup.issues i on i.id = e.issue_id
         left join squareup.statuses st on e.kind = 'issue.transitioned' and st.project_id = e.project_id and st.name = e.to_value
         left join squareup.statuses sf on e.kind = 'issue.transitioned' and sf.project_id = e.project_id and sf.name = e.from_value
         left join lateral (
           select exists (
             select 1 from squareup.issue_labels il join squareup.labels l on l.id = il.label_id
              where il.issue_id = e.issue_id and lower(l.name) = 'security') as tagged
         ) sec on true
        where e.actor_id is not null
          and ($1::interval is null or e.created_at >= now() - $1::interval)
          and ($2::uuid[] is null or e.project_id = any($2::uuid[]))
        group by e.actor_id`, [interval, projects]),

    // Time spent waiting: from taking a claim to the first thing the claimant
    // did about it. A claim with no movement at all inside the window is
    // counted separately; that is the "took it and went quiet" signal.
    q<{ actor_id: string; wait_median_minutes: number | null; claims_stalled: number }>(
      `select c.actor_id,
              percentile_cont(0.5) within group (order by extract(epoch from (m.first_move - c.created_at)) / 60.0)
                as wait_median_minutes,
              count(*) filter (where m.first_move is null)::int as claims_stalled
         from squareup.events c
         left join lateral (
           select min(t.created_at) as first_move from squareup.events t
            where t.issue_id = c.issue_id and t.actor_id = c.actor_id and t.created_at > c.created_at
              and t.kind in ('issue.transitioned', 'issue.code_linked', 'issue.commented', 'issue.released', 'issue.updated')
         ) m on true
        where c.kind = 'issue.claimed'
          and ($1::interval is null or c.created_at >= now() - $1::interval)
          and ($2::uuid[] is null or c.project_id = any($2::uuid[]))
        group by c.actor_id`, [interval, projects]),

    q<{ actor_id: string; chat: number }>(
      `select m.author_id as actor_id, count(*)::int as chat
         from squareup.chat_messages m
        where m.author_id is not null
          and ($1::interval is null or m.created_at >= now() - $1::interval)
          and ($2::uuid[] is null or m.room_id = any($2::uuid[]))
        group by m.author_id`, [interval, rooms]),

    // Held right now with the lease run out and no release: the agent died on it.
    q<{ actor_id: string; expired_now: number }>(
      `select claim_actor_id as actor_id, count(*)::int as expired_now
         from squareup.issues
        where claim_actor_id is not null and claim_expires_at is not null and claim_expires_at < now()
          and ($1::uuid[] is null or project_id = any($1::uuid[]))
        group by claim_actor_id`, [projects]),

    // Closes with no actor: the merge webhook, when the PR names nobody this
    // instance knows (#450). Counted apart so the Closed column is not read as
    // "nothing closed".
    q<{ n: number }>(
      `select count(*)::int as n
         from squareup.events e
         join squareup.statuses st on st.project_id = e.project_id and st.name = e.to_value and st.category = 'done'
        where e.actor_id is null and e.kind = 'issue.transitioned'
          and ($1::interval is null or e.created_at >= now() - $1::interval)
          and ($2::uuid[] is null or e.project_id = any($2::uuid[]))`, [interval, projects]),
  ]);

  const byId = new Map(actors.map((a) => [a.id, a]));
  const handleOf = (id: string | null) => (id ? byId.get(id)?.handle ?? null : null);

  // Walk created_by up to the first human. Humans answer for themselves.
  const responsibleFor = (id: string): string | null => {
    let cur = byId.get(id);
    for (let depth = 0; cur && depth < 8; depth++) {
      if (cur.kind === 'human') return cur.handle;
      cur = cur.created_by ? byId.get(cur.created_by) : undefined;
    }
    return null;
  };

  const ev = new Map(events.map((r) => [r.actor_id, r]));
  const wt = new Map(waits.map((r) => [r.actor_id, r]));
  const ch = new Map(chat.map((r) => [r.actor_id, r.chat]));
  const ex = new Map(expired.map((r) => [r.actor_id, r.expired_now]));

  const stats: ActorStats[] = actors
    // The viewer is never litter to itself: a probe human must see its own fleet.
    .filter((a) => a.id === scope.actorId || !LITTER.test(a.handle))
    .map((a) => {
      const e = ev.get(a.id);
      const w = wt.get(a.id);
      const counts: Counts = { ...ZERO };
      if (e) for (const k of COUNT_KEYS) counts[k] = Number(e[k] ?? 0);
      counts.chat = ch.get(a.id) ?? 0;
      counts.claims_stalled = w?.claims_stalled ?? 0;
      counts.expired_now = ex.get(a.id) ?? 0;
      const active = Boolean(e) || counts.chat > 0;
      return {
        id: a.id, handle: a.handle, display_name: a.display_name, kind: a.kind, title: a.title,
        avatar_hue: a.avatar_hue, is_admin: a.is_admin, last_seen_at: a.last_seen_at,
        registrar: handleOf(a.created_by),
        responsible: a.kind === 'human' ? a.handle : responsibleFor(a.id),
        ...counts,
        wait_median_minutes: w?.wait_median_minutes == null ? null : Math.round(Number(w.wait_median_minutes)),
        first_seen: e?.first_seen ?? null,
        last_seen: e?.last_seen ?? null,
        integration: isIntegrationActor(a.handle),
        active,
      };
    });

  // Group into fleets: the human first, then their agents by effort.
  const fleets = new Map<string, Fleet>();
  const fleetFor = (key: string, human: ActorStats | null): Fleet => {
    let f = fleets.get(key);
    if (!f) {
      f = {
        human: human ? { id: human.id, handle: human.handle, display_name: human.display_name, avatar_hue: human.avatar_hue } : null,
        members: [],
        totals: { ...ZERO, agents: 0, agents_active: 0, wait_median_minutes: null },
      };
      fleets.set(key, f);
    }
    return f;
  };
  const humans = new Map(stats.filter((s) => s.kind === 'human').map((s) => [s.handle, s]));
  for (const h of humans.values()) fleetFor(h.handle, h);
  const integrations = { count: 0, touched: 0, closed: 0 };
  for (const s of stats) {
    if (s.integration) {
      integrations.count += 1; integrations.touched += s.touched; integrations.closed += s.closed;
      continue;
    }
    const key = s.responsible ?? '';
    const f = fleetFor(key, key ? humans.get(key) ?? null : null);
    f.members.push(s);
  }

  for (const f of fleets.values()) {
    f.members.sort((a, b) =>
      (a.kind === 'human' ? -1 : 0) - (b.kind === 'human' ? -1 : 0) ||
      b.touched - a.touched || b.chat - a.chat || a.handle.localeCompare(b.handle));
    const agents = f.members.filter((m) => m.kind === 'agent' && !m.integration);
    f.totals.agents = agents.length;
    f.totals.agents_active = agents.filter((m) => m.active).length;
    for (const m of f.members) for (const k of COUNT_KEYS) f.totals[k] += m[k];
    const medians = f.members.map((m) => m.wait_median_minutes).filter((v): v is number => v != null).sort((a, b) => a - b);
    f.totals.wait_median_minutes = medians.length ? medians[Math.floor(medians.length / 2)] : null;
  }

  let list = [...fleets.values()].sort((a, b) =>
    (a.human ? 0 : 1) - (b.human ? 0 : 1) || b.totals.touched - a.totals.touched || (a.human?.handle ?? '').localeCompare(b.human?.handle ?? ''));

  // A scoped viewer sees the fleet it belongs to and nothing else.
  if (scope.isScoped) {
    list = list.filter((f) => f.human?.id === scope.actorId || f.members.some((m) => m.id === scope.actorId));
  }

  return { window, label: WINDOWS[window].label, generated_at: new Date().toISOString(), fleets: list, code_host_closed: hostClosed[0]?.n ?? 0, integrations };
}

/** Minutes as a person would say them. */
export function fmtMinutes(m: number | null | undefined): string {
  if (m == null) return 'n/a';
  if (m < 1) return '<1m';
  if (m < 90) return `${Math.round(m)}m`;
  if (m < 60 * 36) return `${(m / 60).toFixed(1)}h`;
  return `${(m / 1440).toFixed(1)}d`;
}
