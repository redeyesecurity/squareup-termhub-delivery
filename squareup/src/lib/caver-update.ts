/**
 * Caver state changes in: the pure half (#246, the SquareUP side of caver-go
 * #4309; part of SQ-992 / SQ-982).
 *
 * When a notable or incident that a case is linked to is closed, reopened,
 * acknowledged, given a verdict or reassigned in Caver, Caver delivers a signed
 * `case_update` on the same webhook as detections (caver-go
 * docs/contracts/case-tool-api.md, "Events out"). This module decides WHAT that
 * delivery does to the case: which status it moves to, what resolution it
 * carries, who it is assigned to, which label it gains, and the one comment
 * that records the change. No imports, so scripts/caver-update-check.mjs runs it
 * with no database and no bundler, the same split caver-alert.ts and
 * caver-sync-plan.ts keep.
 *
 * Caver stays tracker-agnostic: it sends the fields that changed and their
 * previous values, and the mapping onto SquareUP's statuses lives here, where
 * the statuses do. The reverse mapping (a case moving in SquareUP acting on the
 * notable) is caver-sync-plan.ts; the two are written to agree, so a close in
 * either place lands in both without a second round trip.
 */

export const CASE_UPDATE_KIND = 'case_update';

export type CaverObject = 'notable' | 'incident';

export interface CaverChange {
  /** From closed_at on both objects (caver-go #4364): the primary close/reopen signal. */
  closed?: boolean | null;
  status?: string | null;
  state?: string | null;
  disposition?: string | null;
  owner?: string | null;
  acknowledged?: boolean | null;
  urgency?: string | null;
  severity?: string | null;
  summary?: string | null;
}

export interface NormalizedUpdate {
  object: CaverObject;
  /** The Caver id; the case that points at it carries external_ref "caver:<id>". */
  id: string;
  /** The case key Caver believes it is linked to, when it sent one. */
  caseKey: string | null;
  change: CaverChange;
  prev: CaverChange;
  actor: string;
  note: string | null;
  /** ISO-8601 when the payload carried a parseable time, else null. */
  at: string | null;
  caverUrl: string | null;
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const str = (v: unknown): string | null => {
  if (typeof v === 'string') { const t = v.trim(); return t ? t : null; }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const clip = (s: string, n: number): string => {
  const v = s.replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n - 3)}...` : v;
};

function changeOf(v: unknown): CaverChange {
  const c = obj(v) ?? {};
  const out: CaverChange = {};
  if ('closed' in c) out.closed = bool(c.closed);
  if ('status' in c) out.status = str(c.status) ?? '';
  if ('state' in c) out.state = str(c.state) ?? '';
  if ('disposition' in c) out.disposition = str(c.disposition) ?? '';
  if ('owner' in c) out.owner = str(c.owner) ?? '';
  if ('acknowledged' in c) out.acknowledged = bool(c.acknowledged);
  if ('urgency' in c) out.urgency = str(c.urgency) ?? '';
  if ('severity' in c) out.severity = str(c.severity) ?? '';
  if ('summary' in c) out.summary = str(c.summary) ?? '';
  return out;
}

/** True when the payload is a Caver case_update, whatever else it carries. */
export function isCaseUpdate(payload: unknown, eventHeader: string | null | undefined): boolean {
  const p = obj(payload);
  return (eventHeader ?? '').trim().toLowerCase() === CASE_UPDATE_KIND || (p !== undefined && str(p.kind) === CASE_UPDATE_KIND);
}

/**
 * Normalize a case_update. Returns null when the delivery is not one, or names
 * no Caver object (nothing to act on). Every other field is optional and read
 * defensively: an update with a change SquareUP does not understand still
 * records a comment, it never drops on the floor.
 */
export function normalizeCaverUpdate(payload: unknown): NormalizedUpdate | null {
  const p = obj(payload);
  if (!p || str(p.kind) !== CASE_UPDATE_KIND) return null;
  const objectRaw = (str(p.object) ?? '').toLowerCase();
  const object: CaverObject | null = objectRaw === 'notable' || objectRaw === 'incident' ? objectRaw : null;
  const id = str(p.id);
  if (!object || !id || id.includes('/')) return null;
  const ref = obj(p.external_ref);
  const caseKey = ref ? str(ref.key) : null;
  const links = obj(p.links);
  const atRaw = p.at;
  let at: string | null = null;
  if (typeof atRaw === 'number' && Number.isFinite(atRaw)) {
    const d = new Date(atRaw > 1e12 ? atRaw : atRaw * 1000);
    at = Number.isNaN(d.getTime()) ? null : d.toISOString();
  } else if (str(atRaw)) {
    const d = new Date(str(atRaw)!);
    at = Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return {
    object, id,
    caseKey: caseKey ? caseKey.toUpperCase() : null,
    change: changeOf(p.change),
    prev: changeOf(p.prev),
    actor: clip(str(p.actor) ?? 'caver', 80),
    note: str(p.note) ? clip(str(p.note)!, 1000) : null,
    at,
    caverUrl: links ? str(links.caver) : null,
  };
}

/** Caver's terminal notable statuses (case-tool-api.md) and incident states. */
const TERMINAL = new Set(['resolved', 'closed', 'dismissed']);

/** The verdict a Caver disposition becomes as a SquareUP resolution; null when there is none. */
export function resolutionFor(disposition: string | null | undefined): string | null {
  const d = (disposition ?? '').trim().toLowerCase();
  switch (d) {
    case 'true_positive': return 'true positive';
    case 'benign_positive': return 'benign positive';
    case 'false_positive': return 'false positive';
    case 'duplicate': return 'duplicate';
    default: return null;
  }
}

export type CaseMove = 'close' | 'reopen' | 'acknowledge' | null;

/** Which way the case moves for this update: closed, reopened, taken up, or nowhere. */
export function moveFor(u: NormalizedUpdate): CaseMove {
  const now = u.object === 'notable' ? u.change.status : u.change.state;
  const before = u.object === 'notable' ? u.prev.status : u.prev.state;
  // The closed flag is the primary signal when Caver sent it; the status text is the fallback.
  const nowTerminal = u.change.closed === true || (u.change.closed !== false && now !== undefined && now !== null && TERMINAL.has(now.toLowerCase()));
  const wasTerminal = u.prev.closed === true || (u.prev.closed !== false && before !== undefined && before !== null && TERMINAL.has(before.toLowerCase()));
  if (u.change.closed === false && wasTerminal) return 'reopen';
  // A verdict with no status in the same write closes (case-tool-api.md: close-as-verdict is one call).
  if (nowTerminal || (now === undefined && (u.change.disposition ?? '') !== '' && !wasTerminal && u.object === 'notable')) return 'close';
  if (now !== undefined && now !== null && !nowTerminal && wasTerminal) return 'reopen';
  if (u.change.acknowledged === true && u.prev.acknowledged !== true) return 'acknowledge';
  return null;
}

export interface CasePlanContext {
  /** The case's current status name and category. */
  statusName: string;
  statusCategory: string;
  /** Status names the project has, in board order. */
  statuses: Array<{ name: string; category: string }>;
  /** True when a SquareUP actor with the owner's handle exists (the handle map, #4313). */
  ownerIsActor: boolean;
}

export interface CasePlan {
  /** Status to move to, when the update moves the case. */
  status: string | null;
  resolution: string | null;
  /** Assignee handle, '' to unassign, null to leave alone. */
  assignee: string | null;
  /** Label to add, e.g. "caver:false_positive". */
  label: string | null;
  /** The one comment that records the change, always present. */
  comment: string;
}

function firstStatus(statuses: CasePlanContext['statuses'], names: string[], category: string): string | null {
  for (const n of names) {
    const hit = statuses.find((s) => s.name.toLowerCase() === n.toLowerCase());
    if (hit) return hit.name;
  }
  return statuses.find((s) => s.category === category)?.name ?? null;
}

/** The comment line, built the same way whatever else the plan does. */
export function updateLine(u: NormalizedUpdate, move: CaseMove): string {
  const what = u.object === 'notable' ? 'notable' : 'incident';
  const parts: string[] = [];
  if (move === 'close') parts.push(`closed the ${what}${u.change.disposition ? ` as ${u.change.disposition}` : ''}`);
  else if (move === 'reopen') parts.push(`reopened the ${what}`);
  else if (move === 'acknowledge') parts.push(`acknowledged the ${what}`);
  if (move !== 'close' && u.change.disposition !== undefined) parts.push(u.change.disposition ? `set the verdict to ${u.change.disposition}` : 'cleared the verdict');
  if (u.change.owner !== undefined) parts.push(u.change.owner ? `assigned it to ${u.change.owner}` : 'unassigned it');
  if (u.change.urgency) parts.push(`set urgency ${u.change.urgency}`);
  if (u.change.severity) parts.push(`set severity ${u.change.severity}`);
  if (u.change.summary) parts.push(`updated the summary`);
  if (parts.length === 0) parts.push(`updated the ${what}`);
  const head = `[caver] ${u.actor} ${parts.join(', ')} in Caver`;
  const note = u.note ? `: ${u.note}` : '';
  const link = u.caverUrl ? ` (${u.caverUrl})` : '';
  return clip(`${head}${note}${link}`, 1500);
}

/**
 * Decide the case's move. Mapping (issue #246): closed -> Done with the verdict
 * as resolution; reopened -> In Progress; acknowledged -> In Progress; a
 * verdict on its own -> a caver:<verdict> label; an owner -> the assignee when
 * that handle is a SquareUP actor, else the comment names them. A case already
 * in the target category is not moved again (a redelivery or a second close in
 * Caver stays one comment).
 */
export function planCaseUpdate(u: NormalizedUpdate, ctx: CasePlanContext): CasePlan {
  const move = moveFor(u);
  const plan: CasePlan = { status: null, resolution: null, assignee: null, label: null, comment: updateLine(u, move) };
  if (move === 'close' && ctx.statusCategory !== 'done') {
    plan.status = firstStatus(ctx.statuses, ['Done', 'Closed'], 'done');
    plan.resolution = resolutionFor(u.change.disposition);
  } else if (move === 'close') {
    plan.resolution = resolutionFor(u.change.disposition);
  } else if ((move === 'reopen' && ctx.statusCategory === 'done') || (move === 'acknowledge' && ctx.statusCategory === 'todo')) {
    plan.status = firstStatus(ctx.statuses, ['In Progress'], 'in_progress');
  }
  if (u.change.disposition) plan.label = `caver:${u.change.disposition.toLowerCase().replace(/[^a-z0-9_]+/g, '_')}`;
  if (u.change.owner !== undefined) {
    if (u.change.owner === '' ) plan.assignee = '';
    else if (ctx.ownerIsActor) plan.assignee = u.change.owner;
  }
  return plan;
}
