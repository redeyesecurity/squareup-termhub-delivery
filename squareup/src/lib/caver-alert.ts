import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Caver alerts in: the pure half (SQ-992, part of SQ-982).
 *
 * SquareUP is Caver's comms plane. A Caver or SLAM detection is POSTed to
 * /api/v1/webhooks/caver, and this module turns that delivery into two decided
 * things: WHAT one line says in a SOC room, and WHETHER it posts, opens a case,
 * or pages the room. The route and the receiver stay thin around it, the same
 * split webhook-adapters.ts and gate-stage.ts already use, so this file takes no
 * import beyond node's crypto and scripts/caver-alert-check.mjs can load it with
 * no database and no bundler.
 *
 * This is an INBOUND contract SquareUP owns, not a reading of Caver's internal
 * schema. The collector or SLAM formats a detection to the fields below. Every
 * field is optional and read defensively, because a comms plane that drops a
 * critical detection over a missing key is worse than one that posts a thin
 * line. The contract mirrors OCSF so a straight OCSF finding also lands: both a
 * string `severity` and a numeric OCSF `severity_id` are accepted, and a title
 * or entity nested under `finding_info` / `src_endpoint` / `device` / `user` is
 * found where OCSF puts it.
 *
 * Actions OUT (a chat action calling back into Caver) is the other half of
 * SQ-992 and needs a Caver-side endpoint to exist first; it is not in here.
 */

export type CaverSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical';

/** Rank so a policy threshold is a comparison, not a switch. */
const SEV_RANK: Record<CaverSeverity, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

export interface NormalizedAlert {
  /** Stable across redeliveries of the same detection: the receiver dedupes on it. */
  dedupeKey: string;
  /** The detection's own id when it carried one, else null (dedupeKey is then derived). */
  detectionId: string | null;
  severity: CaverSeverity;
  title: string;
  summary: string | null;
  /** The host, user, or asset the detection is about, when the payload named one. */
  entity: string | null;
  /** The rule or analytic that fired, when named. */
  ruleId: string | null;
  /** A link back into Caver for the detection, when provided. */
  url: string | null;
  /** ISO-8601 when parseable, else null. Never invented from the clock. */
  occurredAt: string | null;
  /** How many raw events this detection rolled up, when the payload said. */
  count: number | null;
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const str = (v: unknown): string | null => {
  if (typeof v === 'string') { const t = v.trim(); return t ? t : null; }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};

/** First non-null of several possibly-nested lookups. */
const pick = (...vals: (string | null)[]): string | null => vals.find((v) => v !== null) ?? null;

/**
 * OCSF severity_id is the authority when present (0 Unknown, 1 Informational,
 * 2 Low, 3 Medium, 4 High, 5 Critical, 6 Fatal, 99 Other). A string severity is
 * the fallback. Anything unrecognized is `info`, never dropped: an
 * unclassifiable detection still reaches the room, just at the floor.
 */
export function toSeverity(sevString: unknown, sevId: unknown): CaverSeverity {
  const id = typeof sevId === 'number' ? sevId : (typeof sevId === 'string' && sevId.trim() !== '' ? Number(sevId) : NaN);
  if (Number.isFinite(id)) {
    switch (id) {
      case 2: return 'low';
      case 3: return 'medium';
      case 4: return 'high';
      case 5: return 'critical';
      case 6: return 'critical';
      case 0: case 1: return 'info';
      default: break; // 99/Other and anything unknown fall through to the string
    }
  }
  const s = (str(sevString) ?? '').toLowerCase();
  if (s.startsWith('crit') || s === 'fatal' || s === 'severe') return 'critical';
  if (s === 'high') return 'high';
  if (s.startsWith('med')) return 'medium';
  if (s === 'low' || s === 'minor') return 'low';
  return 'info';
}

const clip = (s: string, n: number): string => {
  const v = s.replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n - 3)}...` : v;
};

const toIso = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) {
    // OCSF `time` is epoch ms; a 10-digit value is seconds.
    const ms = v > 1e12 ? v : v * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const derivedKey = (title: string, ruleId: string | null, entity: string | null, occurredAt: string | null): string => {
  const basis = [ruleId ?? '', entity ?? '', occurredAt ?? '', title].join('|');
  return `d:${createHmac('sha256', 'caver-alert-dedupe').update(basis).digest('hex').slice(0, 24)}`;
};

/**
 * Normalize a Caver/SLAM delivery. Returns null only when the payload carries
 * nothing that could be a detection (no title, message, rule, or id): a skip the
 * receiver records, distinct from a posted alert.
 */
export function normalizeCaverAlert(payload: unknown): NormalizedAlert | null {
  const p = obj(payload);
  if (!p) return null;
  const finding = obj(p.finding_info);
  const meta = obj(p.metadata);

  const detectionId = pick(
    str(p.detection_id), str(p.finding_id), str(p.uid), str(p.id),
    finding ? str(finding.uid) : null,
  );

  const title = pick(
    str(p.title),
    finding ? str(finding.title) : null,
    str(p.message), str(p.name),
  );
  const ruleId = pick(
    str(p.rule_uid), str(p.rule), str(p.analytic), str(p.rule_id),
    finding ? str(finding.uid) : null,
  );

  // Nothing that could be a detection: not an error, a non-event.
  if (!title && !detectionId && !ruleId) return null;

  const src = obj(p.src_endpoint);
  const device = obj(p.device);
  const user = obj(p.user) ?? (obj(p.actor) ? obj(obj(p.actor)!.user) : undefined);
  const entity = pick(
    str(p.entity), str(p.asset), str(p.host), str(p.hostname),
    src ? pick(str(src.hostname), str(src.ip)) : null,
    device ? pick(str(device.hostname), str(device.name)) : null,
    user ? str(user.name) : null,
  );

  const summary = pick(
    str(p.summary), str(p.desc), str(p.description),
    finding ? str(finding.desc) : null,
    // Only fall back to message for the summary if it was not already the title.
    title && str(p.message) && str(p.message) !== title ? str(p.message) : null,
  );

  const url = pick(str(p.url), str(p.src_url), finding ? str(finding.src_url) : null);
  const occurredAt = toIso(p.time ?? p.occurred_at ?? p.timestamp ?? (meta ? meta.original_time : undefined));
  const countN = Number(p.count ?? p.event_count);
  const count = Number.isFinite(countN) && countN > 0 ? Math.floor(countN) : null;

  const resolvedTitle = title ?? (ruleId ? `Detection ${ruleId}` : `Detection ${detectionId}`);
  const severity = toSeverity(p.severity, p.severity_id);

  const dedupeKey = detectionId
    ? `id:${clip(detectionId, 180)}`
    : derivedKey(resolvedTitle, ruleId, entity, occurredAt);

  return {
    dedupeKey,
    detectionId,
    severity,
    title: clip(resolvedTitle, 200),
    summary: summary ? clip(summary, 400) : null,
    entity: entity ? clip(entity, 120) : null,
    ruleId: ruleId ? clip(ruleId, 120) : null,
    url,
    occurredAt,
    count,
  };
}

/** The single line an alert becomes in a SOC room. ASCII, one line, bounded. */
export function alertLine(a: NormalizedAlert): string {
  const parts = [`[CAVER ${a.severity.toUpperCase()}] ${a.title}`];
  if (a.entity) parts.push(a.entity);
  if (a.count && a.count > 1) parts.push(`x${a.count}`);
  if (a.url) parts.push(a.url);
  return clip(parts.join(' | '), 300);
}

export interface AlertPolicy {
  /** SOC room key alerts post into. */
  room: string;
  /** Post to the room at or above this severity; below it, the delivery is recorded but silent. */
  postAtOrAbove: CaverSeverity;
  /** Open a case (issue) at or above this severity. */
  caseAtOrAbove: CaverSeverity;
  /** Prefix the room line with @fleet at or above this severity. */
  mentionAtOrAbove: CaverSeverity;
}

/**
 * A safe default: everything low and up is visible, high and up pages the room
 * and opens a case, info is recorded but does not post. Tuned by env in the
 * receiver, never hardcoded to one deployment's room.
 */
export const DEFAULT_ALERT_POLICY: AlertPolicy = {
  room: 'main',
  postAtOrAbove: 'low',
  caseAtOrAbove: 'high',
  mentionAtOrAbove: 'high',
};

export interface AlertRouting {
  post: boolean;
  openCase: boolean;
  /** '@fleet' when the room should be paged, else null. */
  mention: string | null;
}

const atOrAbove = (s: CaverSeverity, floor: CaverSeverity): boolean => SEV_RANK[s] >= SEV_RANK[floor];

export function routeAlert(a: NormalizedAlert, policy: AlertPolicy = DEFAULT_ALERT_POLICY): AlertRouting {
  const post = atOrAbove(a.severity, policy.postAtOrAbove);
  return {
    post,
    openCase: atOrAbove(a.severity, policy.caseAtOrAbove),
    // A page with nothing posted would be a mention nobody can see, so it is
    // gated on `post` as well as its own threshold.
    mention: post && atOrAbove(a.severity, policy.mentionAtOrAbove) ? '@fleet' : null,
  };
}

export type Verdict = 'ok' | 'bad_signature' | 'not_configured';

/**
 * HMAC-SHA256 over the raw body, the same scheme the VCS webhooks verify with
 * (webhook-adapters.ts). The header value may carry a `sha256=` prefix or be a
 * bare hex digest; both verify. No secret configured means the receiver refuses
 * everything, which is reported distinctly from a bad signature so an operator
 * looks in the right place.
 */
export function verifyCaverSignature(raw: string, sent: string | null, secret: string | undefined): Verdict {
  if (!secret) return 'not_configured';
  if (!sent) return 'bad_signature';
  const digest = createHmac('sha256', secret).update(raw).digest('hex');
  const got = sent.startsWith('sha256=') ? sent.slice('sha256='.length) : sent;
  const a = Buffer.from(got);
  const b = Buffer.from(digest);
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'bad_signature';
}

/**
 * The board priority a case takes, mapped from severity. The issues table
 * accepts critical|high|medium|low|trivial; info maps to trivial so an info-floor
 * detection that is nonetheless made a case does not read as medium.
 */
export type CasePriority = 'critical' | 'high' | 'medium' | 'low' | 'trivial';

export function casePriority(sev: CaverSeverity): CasePriority {
  return sev === 'info' ? 'trivial' : sev;
}

/** The case (issue) title for a detection. ASCII, one line, bounded. */
export function caseTitle(a: NormalizedAlert): string {
  return clip(`[Caver ${a.severity.toUpperCase()}] ${a.title}`, 200);
}

/**
 * The case body: what the detection said, as markdown, from the fields the
 * payload actually carried. Nothing is invented; a missing field is omitted, not
 * guessed. ASCII only, so the tree's no-em-dash rule holds.
 */
export function caseBody(a: NormalizedAlert): string {
  const lines: string[] = [`Opened from a Caver detection (severity **${a.severity}**).`, ''];
  const row = (label: string, value: string | number | null) => {
    if (value === null || value === '') return;
    lines.push(`- **${label}:** ${String(value)}`);
  };
  row('Detection', a.detectionId);
  row('Rule', a.ruleId);
  row('Entity', a.entity);
  row('Occurred', a.occurredAt);
  row('Events', a.count);
  row('Link', a.url);
  if (a.summary) { lines.push('', a.summary); }
  return lines.join('\n');
}
