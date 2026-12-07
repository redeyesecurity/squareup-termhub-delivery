/**
 * The sprint-closed report (#414, SQ-1812): one HTML document that is both the
 * email Matt receives when a sprint completes and the page at
 * GET /api/v1/sprints/{id}/report.html, so the two can never disagree.
 *
 * Matt, 2026-11-05: "a beautiful email with visuals and graphs HTML etc about
 * the Sprint when it's closed and all the details I'm fine with it being quite
 * long as long as it's not unnecessary I'm looking for a management level
 * perspective of the Sprint".
 *
 * WHY TABLES AND INLINE STYLES. Gmail strips <script>, ignores most of <style>,
 * and blocks remote images until the reader clicks; iOS Mail is kinder but not
 * by enough to build on. So every chart here is table cells with a background
 * colour and a width or height, every style is inline, and there is no image
 * and no script at all. That renders the same in Gmail web, iOS Mail and a
 * browser, which is the acceptance line on the issue.
 *
 * WHY EVERY CHART PRINTS ITS NUMBERS. An email has no hover, and the ideal line
 * colour sits below 3:1 against the page. So each bar carries its value as
 * text, and the burndown names its opening and closing readings, so nothing is
 * read off a colour alone.
 *
 * Pure, same split as sprint-retro.ts and burndown.ts: the database half is in
 * model.ts (sprintReportData), and this half is checked by
 * scripts/sprint-report-check.mjs with no database and no running app.
 */
import type { RetroStats } from './sprint-retro';
import type { Burndown } from './burndown';

/* ----------------------------------------------------------------- the data */

export interface ReportIssue {
  key: string;
  title: string;
  /** Project key, which is the grouping a manager reads first. */
  project: string;
  type: string;
  /** Epic key and title, or null when the ticket hangs off nothing. */
  epic: { key: string; title: string } | null;
  points: number | null;
  /** Pull request URLs linked to the ticket. */
  prs: string[];
  security: boolean;
  /** Hours from first being picked up to being resolved, or null when unknown. */
  cycleHours: number | null;
}

export interface ReportCarried {
  key: string;
  title: string;
  project: string;
  /** Destination sprint name, or null for the backlog. */
  to: string | null;
  /** Why it did not finish, derived from the board, never typed. */
  reason: string;
}

export interface ReportRisk {
  key: string;
  title: string;
  why: string;
}

export interface ReportVelocityPoint {
  name: string;
  /** Points completed. */
  velocity: number;
  /** Items completed, beside points because most fleet work is unpointed. */
  items: number;
  /** True for the sprint this report is about. */
  current: boolean;
}

export interface SprintReportData {
  /** Absolute base for links, no trailing slash. */
  baseUrl: string;
  sprint: {
    id: string;
    name: string;
    goal: string | null;
    startDate: string | null;
    endDate: string | null;
    completedAt: string | null;
    /** Project key, or null for an org sprint (#270). */
    projectKey: string | null;
  };
  stats: RetroStats;
  /** Whether `stats` is the snapshot taken at completion or computed now. */
  statsSource: 'stored' | 'live';
  burndown: Burndown | null;
  /** Oldest first, this sprint last. Up to six. */
  velocity: ReportVelocityPoint[];
  shipped: ReportIssue[];
  carried: ReportCarried[];
  security: { opened: ReportIssue[]; closed: ReportIssue[] };
  risks: ReportRisk[];
  retro: string | null;
  retroAuthor: string | null;
}

/* ------------------------------------------------------------- the derivations */

export interface CycleBucket {
  label: string;
  count: number;
}

/** Edges in hours. Fleet work is mostly same-day, so the low end is fine-grained. */
const CYCLE_EDGES: readonly { label: string; upTo: number }[] = [
  { label: 'under 1h', upTo: 1 },
  { label: '1 to 4h', upTo: 4 },
  { label: '4 to 24h', upTo: 24 },
  { label: '1 to 3 days', upTo: 72 },
  { label: '3 to 7 days', upTo: 168 },
  { label: 'over a week', upTo: Infinity },
];

/** Completed work by how long it took, every bucket present even when empty. */
export function cycleBuckets(issues: readonly ReportIssue[]): { buckets: CycleBucket[]; unknown: number; medianHours: number | null } {
  const buckets = CYCLE_EDGES.map((e) => ({ label: e.label, count: 0 }));
  const known: number[] = [];
  let unknown = 0;
  for (const i of issues) {
    if (i.cycleHours === null || !Number.isFinite(i.cycleHours) || i.cycleHours < 0) { unknown += 1; continue; }
    known.push(i.cycleHours);
    const at = CYCLE_EDGES.findIndex((e) => i.cycleHours! < e.upTo);
    buckets[at].count += 1;
  }
  known.sort((a, b) => a - b);
  const mid = known.length / 2;
  const medianHours = known.length === 0 ? null
    : known.length % 2 ? known[Math.floor(mid)] : (known[mid - 1] + known[mid]) / 2;
  return { buckets, unknown, medianHours };
}

/**
 * This sprint's velocity against the average of the three before it, or null
 * when there is nothing before it to compare with. Items as well as points,
 * because a sprint of unpointed tooling work has a velocity of zero and still
 * shipped.
 */
export function velocityVsPrior(history: readonly ReportVelocityPoint[]): {
  points: number | null; items: number | null; priorPoints: number | null; priorItems: number | null;
} {
  const idx = history.findIndex((h) => h.current);
  const current = idx >= 0 ? history[idx] : history[history.length - 1];
  const prior = (idx >= 0 ? history.slice(0, idx) : history.slice(0, -1)).slice(-3);
  if (!current || prior.length === 0) return { points: null, items: null, priorPoints: null, priorItems: null };
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const priorPoints = avg(prior.map((p) => p.velocity));
  const priorItems = avg(prior.map((p) => p.items));
  const pct = (now: number, then: number) => (then > 0 ? Math.round(((now - then) / then) * 100) : null);
  return { points: pct(current.velocity, priorPoints), items: pct(current.items, priorItems), priorPoints, priorItems };
}

/** Group by a key, preserving first-seen order, largest group first. */
export function groupCount<T>(items: readonly T[], keyOf: (t: T) => string): { label: string; count: number }[] {
  const m = new Map<string, number>();
  for (const i of items) m.set(keyOf(i), (m.get(keyOf(i)) ?? 0) + 1);
  return [...m.entries()].map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * Why a carried ticket did not finish, from what the board knows. Ordered by
 * what a manager would act on first: a blocker is somebody else's problem, an
 * untouched ticket was never really in the sprint, a stalled one needs asking
 * about, and the rest were simply still going.
 */
export function carriedReason(f: {
  openBlockers: string[];
  statusCategory: 'todo' | 'in_progress' | 'done';
  idleHours: number;
  claimed: boolean;
}): string {
  if (f.openBlockers.length) return `blocked by ${f.openBlockers.join(', ')}`;
  if (f.statusCategory === 'todo' && !f.claimed) return 'never started';
  if (f.idleHours >= 24) return `no movement for ${f.idleHours >= 48 ? `${Math.floor(f.idleHours / 24)} days` : `${Math.floor(f.idleHours)} hours`}`;
  if (f.statusCategory === 'todo') return 'claimed but not started';
  return 'in progress, not finished';
}

/**
 * The one-paragraph verdict. Deterministic, from the numbers: did it deliver.
 * Says the completion rate first because that is the question, then the two
 * facts that most change how to read it.
 */
export function verdict(d: Pick<SprintReportData, 'stats' | 'velocity'>): { tone: 'good' | 'mixed' | 'poor' | 'empty'; text: string } {
  const s = d.stats;
  if (s.total.items === 0) return { tone: 'empty', text: 'This sprint held no work, so there is nothing to judge it on.' };
  const rate = s.completionRate ?? 0;
  const tone = rate >= 80 ? 'good' : rate >= 50 ? 'mixed' : 'poor';
  const lead = tone === 'good' ? 'Delivered.' : tone === 'mixed' ? 'Partly delivered.' : 'Did not deliver.';
  const parts = [`${lead} ${s.completed.items} of ${s.total.items} items finished (${rate}%).`];
  if (s.added.items) {
    parts.push(`${s.added.items} of those ${s.total.items} were added after it started, so the commitment was ${s.committed.items}.`);
  }
  if (s.carried.items) {
    const where = s.carried.destinations.map((x) => `${x.items} to ${x.to ?? 'the backlog'}`).join(', ');
    parts.push(`${s.carried.items} carried over (${where}).`);
  }
  const v = velocityVsPrior(d.velocity);
  if (v.items !== null) {
    parts.push(`Throughput was ${Math.abs(v.items)}% ${v.items >= 0 ? 'above' : 'below'} the average of the last ${Math.min(3, d.velocity.length - 1)} sprints.`);
  }
  return { tone, text: parts.join(' ') };
}

/* --------------------------------------------------------------- rendering */

/** The validated reference palette (dataviz skill references/palette.md), light mode. */
const C = {
  surface: '#fcfcfb',
  page: '#f0efec',
  ink: '#0b0b0b',
  dim: '#52514e',
  faint: '#8a8984',
  rule: '#e3e2de',
  track: '#ecebe7',
  series1: '#2a78d6',
  series2: '#eb6834',
  good: '#0ca30c',
  warning: '#b37a00',
  critical: '#d03b3b',
} as const;

const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`;

export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const hours = (h: number) => (h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${fmt(Math.round(h * 10) / 10)}h` : `${fmt(Math.round(h / 2.4) / 10)}d`);
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : 'not set');

function section(title: string, inner: string, note = ''): string {
  return `<tr><td style="padding:22px 28px 6px 28px;">
<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${C.dim};font-weight:600;">${esc(title)}</div>
${note ? `<div style="font-size:12px;color:${C.faint};margin-top:2px;">${esc(note)}</div>` : ''}
<div style="margin-top:10px;">${inner}</div></td></tr>`;
}

function tile(label: string, value: string, sub: string): string {
  return `<td width="33%" valign="top" style="padding:6px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.surface};border:1px solid ${C.rule};border-radius:8px;">
<tr><td style="padding:12px 14px;">
<div style="font-size:11px;color:${C.dim};text-transform:uppercase;letter-spacing:.06em;">${esc(label)}</div>
<div style="font-size:24px;font-weight:700;color:${C.ink};margin-top:4px;">${esc(value)}</div>
<div style="font-size:11px;color:${C.faint};margin-top:2px;">${esc(sub)}</div>
</td></tr></table></td>`;
}

/** Horizontal bars, one series, value printed at the end of every bar. */
export function hbars(rows: readonly { label: string; count: number }[], unit: string): string {
  if (!rows.length) return `<div style="font-size:13px;color:${C.faint};">Nothing to show.</div>`;
  const max = Math.max(1, ...rows.map((r) => r.count));
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.map((r) => {
    const pct = Math.max(r.count > 0 ? 2 : 0, Math.round((r.count / max) * 100));
    return `<tr>
<td width="30%" style="font-size:13px;color:${C.ink};padding:3px 8px 3px 0;white-space:nowrap;">${esc(r.label)}</td>
<td style="padding:3px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
${pct > 0 ? `<td width="${pct}%" style="background:${C.series1};height:12px;border-radius:0 4px 4px 0;font-size:0;line-height:0;">&nbsp;</td>` : ''}
<td style="padding-left:6px;font-size:12px;color:${C.dim};white-space:nowrap;">${esc(r.count)} ${esc(r.count === 1 ? unit.replace(/s$/, '') : unit)}</td>
</tr></table></td></tr>`;
  }).join('')}</table>`;
}

const CHART_PX = 120;

/** Vertical columns, single series, value above each column and label below. */
export function columns(rows: readonly { label: string; value: number; highlight?: boolean }[], unit: string): string {
  if (!rows.length) return `<div style="font-size:13px;color:${C.faint};">No completed sprints to compare with yet.</div>`;
  const max = Math.max(1, ...rows.map((r) => r.value));
  const cells = rows.map((r) => {
    const h = Math.round((r.value / max) * CHART_PX);
    return `<td valign="bottom" align="center" style="padding:0 4px;">
<div style="font-size:11px;color:${C.dim};padding-bottom:3px;">${esc(fmt(r.value))}</div>
${h > 0 ? `<div style="height:${h}px;width:28px;background:${r.highlight ? C.series1 : '#86b6ef'};border-radius:4px 4px 0 0;font-size:0;line-height:0;">&nbsp;</div>` : ''}
</td>`;
  }).join('');
  const labels = rows.map((r) => `<td align="center" valign="top" style="padding:4px 2px 0 2px;font-size:10px;color:${r.highlight ? C.ink : C.faint};${r.highlight ? 'font-weight:600;' : ''}">${esc(r.label)}</td>`).join('');
  // Labels in the same table as the columns, so each sits under its own bar.
  return `<table role="presentation" cellpadding="0" cellspacing="0"><tr style="height:${CHART_PX + 18}px;">${cells}</tr>
<tr>${labels.replace(/padding:4px 2px 0 2px;/g, `padding:4px 2px 0 2px;border-top:1px solid ${C.rule};`)}</tr></table>
<div style="font-size:11px;color:${C.faint};margin-top:4px;">${esc(unit)}</div>`;
}

/** At most this many burndown readings, so the columns stay readable on a phone. */
const BURN_SAMPLES = 14;

/**
 * Ideal versus actual, as paired columns per reading: the ideal in the second
 * series colour, actual remaining in the first. Two series, so a legend, and
 * the opening and closing readings are printed so the shape is never read off
 * colour alone.
 */
export function burndownChart(b: Burndown | null): string {
  if (!b || !b.points.length) return `<div style="font-size:13px;color:${C.faint};">No burndown: the sprint has no readings.</div>`;
  const real = b.points.filter((p) => p.remaining !== null);
  const step = Math.max(1, Math.ceil(real.length / BURN_SAMPLES));
  const picked = real.filter((_, i) => i % step === 0 || i === real.length - 1);
  const max = Math.max(1, ...picked.map((p) => Math.max(p.ideal, p.remaining ?? 0, p.scope ?? 0)));
  const px = (v: number) => Math.round((v / max) * CHART_PX);
  const bar = (v: number, colour: string) => (px(v) > 0
    ? `<div style="display:inline-block;vertical-align:bottom;height:${px(v)}px;width:9px;background:${colour};border-radius:3px 3px 0 0;font-size:0;line-height:0;">&nbsp;</div>`
    : `<div style="display:inline-block;vertical-align:bottom;height:1px;width:9px;font-size:0;line-height:0;">&nbsp;</div>`);
  const cells = picked.map((p) => `<td valign="bottom" align="center" style="padding:0 2px;white-space:nowrap;">${bar(p.ideal, C.series2)}<span style="font-size:0;">&nbsp;</span>${bar(p.remaining ?? 0, C.series1)}</td>`).join('');
  const first = picked[0];
  const last = picked[picked.length - 1];
  const unit = b.measure === 'points' ? 'points' : 'items';
  const legend = `<span style="display:inline-block;width:10px;height:10px;background:${C.series1};border-radius:2px;"></span> actual remaining
&nbsp;&nbsp;<span style="display:inline-block;width:10px;height:10px;background:${C.series2};border-radius:2px;"></span> ideal`;
  return `<div style="font-size:12px;color:${C.dim};margin-bottom:6px;">${legend}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid ${C.rule};"><tr style="height:${CHART_PX}px;">${cells}</tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-size:10px;color:${C.faint};padding-top:3px;">${esc(first.at.slice(0, 16).replace('T', ' '))}</td>
<td align="right" style="font-size:10px;color:${C.faint};padding-top:3px;">${esc(last.at.slice(0, 16).replace('T', ' '))}</td></tr></table>
<div style="font-size:12px;color:${C.dim};margin-top:6px;">Opened at ${esc(fmt(b.opening))} ${unit}, closed with ${esc(fmt(b.remaining))} of ${esc(fmt(b.scope))} remaining. ${esc(b.forecast.detail)}</div>`;
}

function link(href: string, text: string): string {
  return `<a href="${esc(href)}" style="color:${C.series1};text-decoration:none;">${esc(text)}</a>`;
}

function prLinks(prs: readonly string[]): string {
  return prs.map((u) => {
    const m = /\/pull\/(\d+)/.exec(u);
    return link(u, m ? `PR #${m[1]}` : 'PR');
  }).join(', ');
}

/** What shipped, grouped by project then epic, one line each. */
export function shippedList(d: SprintReportData): string {
  if (!d.shipped.length) return `<div style="font-size:13px;color:${C.faint};">Nothing finished in this sprint.</div>`;
  const byProject = new Map<string, ReportIssue[]>();
  for (const i of d.shipped) byProject.set(i.project, [...(byProject.get(i.project) ?? []), i]);
  const out: string[] = [];
  for (const [project, items] of [...byProject.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    out.push(`<div style="font-size:14px;font-weight:700;color:${C.ink};margin:12px 0 4px 0;">${esc(project)} <span style="font-weight:400;color:${C.faint};font-size:12px;">${items.length} item${items.length === 1 ? '' : 's'}</span></div>`);
    const byEpic = new Map<string, ReportIssue[]>();
    for (const i of items) {
      const k = i.epic ? `${i.epic.key}\u0000${i.epic.title}` : '';
      byEpic.set(k, [...(byEpic.get(k) ?? []), i]);
    }
    for (const [epic, rows] of [...byEpic.entries()].sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : a[0].localeCompare(b[0])))) {
      const [ek, et] = epic.split('\u0000');
      out.push(`<div style="font-size:12px;color:${C.dim};margin:6px 0 2px 0;">${epic ? `Epic ${link(`${d.baseUrl}/t/${ek}`, ek)}: ${esc(et)}` : 'No epic'}</div>`);
      out.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.map((i) => `<tr>
<td valign="top" width="90" style="font-size:13px;padding:2px 8px 2px 0;white-space:nowrap;">${link(`${d.baseUrl}/t/${i.key}`, i.key)}</td>
<td valign="top" style="font-size:13px;color:${C.ink};padding:2px 0;">${i.security ? `<span style="color:${C.critical};font-weight:600;">[security]</span> ` : ''}${esc(i.title)}${i.prs.length ? ` <span style="color:${C.faint};">·</span> ${prLinks(i.prs)}` : ''}</td>
</tr>`).join('')}</table>`);
    }
  }
  return out.join('\n');
}

function issueTable(rows: readonly { key: string; title: string; extra: string }[], baseUrl: string, empty: string): string {
  if (!rows.length) return `<div style="font-size:13px;color:${C.faint};">${esc(empty)}</div>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.map((r) => `<tr>
<td valign="top" width="90" style="font-size:13px;padding:3px 8px 3px 0;white-space:nowrap;">${link(`${baseUrl}/t/${r.key}`, r.key)}</td>
<td valign="top" style="font-size:13px;color:${C.ink};padding:3px 0;">${esc(r.title)}<div style="font-size:12px;color:${C.dim};">${esc(r.extra)}</div></td>
</tr>`).join('')}</table>`;
}

function retroBlock(text: string | null, author: string | null): string {
  if (!text) return `<div style="font-size:13px;color:${C.critical};">No retro was written for this sprint.</div>`;
  const paras = text.split(/\n{2,}/).map((p) => `<p style="margin:0 0 10px 0;font-size:14px;line-height:1.55;color:${C.ink};">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  return `${paras}${author ? `<div style="font-size:12px;color:${C.faint};">Written by ${esc(author)}</div>` : ''}`;
}

/** The subject line the sender uses, here so the page title and the email agree. */
export function reportSubject(d: Pick<SprintReportData, 'sprint' | 'stats'>): string {
  const rate = d.stats.completionRate === null ? 'empty' : `${d.stats.completionRate}% done`;
  return `Sprint closed: ${d.sprint.name} (${d.stats.completed.items}/${d.stats.total.items} items, ${rate})`;
}

/** The whole report as one HTML document. */
export function renderSprintReport(input: SprintReportData): string {
  const d = { ...input, baseUrl: input.baseUrl.replace(/\/+$/, '') };
  const s = d.stats;
  const v = verdict(d);
  const vv = velocityVsPrior(d.velocity);
  const toneColour = { good: C.good, mixed: C.warning, poor: C.critical, empty: C.faint }[v.tone];
  const sprintUrl = d.sprint.projectKey
    ? `${d.baseUrl}/p/${d.sprint.projectKey}/sprints/${d.sprint.id}`
    : `${d.baseUrl}/sprint`;
  const cycle = cycleBuckets(d.shipped);
  const delta = (pct: number | null) => (pct === null ? 'no prior sprints' : `${pct >= 0 ? '+' : ''}${pct}% vs last 3`);

  const kpis = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
${tile('Completed', `${s.completed.items} / ${s.total.items}`, `${fmt(s.completed.points)} of ${fmt(s.total.points)} points`)}
${tile('Completion rate', s.completionRate === null ? 'n/a' : `${s.completionRate}%`, `committed ${s.committed.items} items, ${fmt(s.committed.points)} pts`)}
${tile('Added mid-sprint', String(s.added.items), `${fmt(s.added.points)} points`)}
</tr><tr>
${tile('Carried over', String(s.carried.items), `${fmt(s.carried.points)} points`)}
${tile('Velocity', `${fmt(s.velocity)} pts`, `${delta(vv.points)}; items ${delta(vv.items)}`)}
${tile('Unestimated', String(s.unpointed.items), `${s.unpointed.completed} of them completed`)}
</tr></table>${d.statsSource === 'live'
    ? `<div style="font-size:11px;color:${C.faint};padding:4px 6px;">These numbers are reconstructed from the event log: the sprint closed before snapshots were taken.</div>`
    : ''}`;

  const securityRows = [
    ...d.security.opened.map((i) => ({ key: i.key, title: i.title, extra: d.security.closed.some((c) => c.key === i.key) ? 'opened and closed in the sprint' : 'opened in the sprint, still open' })),
    ...d.security.closed.filter((c) => !d.security.opened.some((o) => o.key === c.key)).map((i) => ({ key: i.key, title: i.title, extra: 'closed in the sprint' })),
  ];

  const body = [
    section('Burndown', burndownChart(d.burndown), 'Ideal against actual remaining, sampled across the sprint.'),
    section('Velocity trend', columns(d.velocity.map((p) => ({ label: p.name.length > 14 ? `${p.name.slice(0, 13)}.` : p.name, value: p.items, highlight: p.current })), 'Items completed per sprint, this sprint highlighted. Points: ' +
      d.velocity.map((p) => fmt(p.velocity)).join(', ') + '.')),
    section('Completed work by project', hbars(groupCount(d.shipped, (i) => i.project), 'items')),
    section('Completed work by type', hbars(groupCount(d.shipped, (i) => (i.security ? 'security' : i.type)), 'items')),
    section('Cycle time', hbars(cycle.buckets, 'items'),
      `From first pickup to resolved.${cycle.medianHours !== null ? ` Median ${hours(cycle.medianHours)}.` : ''}${cycle.unknown ? ` ${cycle.unknown} without a recorded start are not counted.` : ''}`),
    section('What shipped', shippedList(d)),
    section('What slipped', issueTable(d.carried.map((c) => ({ key: c.key, title: c.title, extra: `${c.reason}; moved to ${c.to ?? 'the backlog'}` })), d.baseUrl, 'Nothing carried over.')),
    section('Security', issueTable(securityRows, d.baseUrl, 'No security findings were opened or closed in this sprint.'),
      `${d.security.opened.length} opened, ${d.security.closed.length} closed. Security freezes every lane, so this is always shown.`),
    section('Risks and blockers going into next sprint', issueTable(d.risks.map((r) => ({ key: r.key, title: r.title, extra: r.why })), d.baseUrl, 'Nothing flagged.')),
    section('Retro', retroBlock(d.retro, d.retroAuthor)),
  ].join('\n');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><title>${esc(reportSubject(d))}</title></head>
<body style="margin:0;padding:0;background:${C.page};font-family:${FONT};color:${C.ink};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page};"><tr><td align="center" style="padding:20px 10px;">
<table role="presentation" width="680" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%;background:#ffffff;border:1px solid ${C.rule};border-radius:10px;">
<tr><td style="padding:26px 28px 8px 28px;border-bottom:1px solid ${C.rule};">
<div style="font-size:12px;color:${C.dim};letter-spacing:.08em;text-transform:uppercase;">SquareUP sprint report${d.sprint.projectKey ? ` · ${esc(d.sprint.projectKey)}` : ' · org sprint'}</div>
<div style="font-size:24px;font-weight:700;color:${C.ink};margin-top:4px;">${esc(d.sprint.name)}</div>
<div style="font-size:13px;color:${C.dim};margin-top:4px;">${esc(day(d.sprint.startDate))} to ${esc(day(d.sprint.endDate))}, closed ${esc(day(d.sprint.completedAt))}</div>
${d.sprint.goal ? `<div style="font-size:14px;color:${C.ink};margin-top:10px;"><b>Goal:</b> ${esc(d.sprint.goal)}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0 14px 0;"><tr>
<td width="4" style="background:${toneColour};border-radius:2px;font-size:0;">&nbsp;</td>
<td style="padding:4px 12px;font-size:14px;line-height:1.5;color:${C.ink};">${esc(v.text)}</td></tr></table>
</td></tr>
<tr><td style="padding:14px 22px 0 22px;">${kpis}</td></tr>
${body}
<tr><td style="padding:22px 28px 26px 28px;border-top:1px solid ${C.rule};font-size:12px;color:${C.faint};">
${link(sprintUrl, 'Open the sprint in SquareUP')} · this report is also at ${link(`${d.baseUrl}/api/v1/sprints/${d.sprint.id}/report.html`, 'report.html')}
</td></tr>
</table></td></tr></table></body></html>`;
}
