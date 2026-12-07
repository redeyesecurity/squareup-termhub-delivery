/**
 * A forge issue opened in a work repo becomes its SquareUP ticket: the pure
 * half (SQ-1410, #326).
 *
 * The rule has always been that a GitHub issue has a SquareUP ticket, and it
 * was kept by hand, so it was not kept: the audit behind #326 found 1,116 open
 * caver-go issues and 137 open caver-collector issues with no ticket at all,
 * and pm-atlas_57 had to import 52 of them one at a time. The webhook that
 * could have done it subscribed only to `check_suite` and `pull_request`, so
 * nothing created anything. This module decides what an `issues` delivery does;
 * issue-intake-receiver.ts applies it.
 *
 * No imports, the same rule gate-stage.ts, vcs-refs.ts and caver-alert.ts
 * follow, so scripts/issue-intake-check.mjs runs every decision below with no
 * database and no bundler.
 *
 * It is written against the NORMALIZED delivery, not against GitHub's payload,
 * so it is the forge-agnostic half of SQ-10 rather than a third place that
 * knows where GitHub puts things. The word "forge" is deliberate throughout:
 * the day the repos move, the mapping and the plan below do not change.
 */

/** Deployment setting, never hardcoded: which repo files into which project. */
export const PROJECT_MAP_ENV = 'SQUAREUP_ISSUE_INTAKE_PROJECTS';

/** The forge event that carries an issue being opened, closed or reopened. */
export const ISSUE_EVENT = 'issues';

/**
 * Where a ticket waits when its forge issue closes (SQ-1415). Never Done: a
 * closed issue says the code landed, not that anyone checked the acceptance
 * criteria, and the [done-evidence] comment is what says that.
 */
export const CLOSE_NOTES_STATUS = 'In Review'; // same status as in-review-move.ts IN_REVIEW_STATUS (pinned by the check)

/** How much of the issue's own text the ticket quotes. */
export const EXCERPT_MAX = 1200;

/** One repo's destination project. */
export interface RepoProject {
  /** As configured: `owner/repo`, or just `repo`. */
  repo: string;
  /** Project key, e.g. `CAVER`. */
  project: string;
}

/** What the receiver hands the planner, read off a NormalizedDelivery. */
export interface ForgeIssueFacts {
  event: string;
  /** `opened`, `closed`, `reopened`, or anything else the forge sends. */
  action: string | null;
  /** `owner/repo`. */
  repoFullName: string;
  /** The forge's own base URL, read off the payload (webhook-adapters.ts). */
  origin: string;
  number: number | null;
  title: string | null;
  body: string | null;
  url: string | null;
  state: 'open' | 'closed';
  /**
   * The payload's own timestamp for this change (`closed_at`, else
   * `updated_at`), which is what makes a redelivery produce a byte-identical
   * comment and a genuine second close produce a different one. Never `now()`:
   * a clock read here would make every redelivery look like news.
   */
  at: string | null;
}

/**
 * The shape of a NormalizedDelivery this module reads, written structurally so
 * the no-imports rule holds (webhook-adapters.ts owns the real type and a
 * NormalizedDelivery satisfies this). That is what lets
 * scripts/issue-intake-check.mjs run a REAL captured delivery through the
 * adapter and then through the planner, with no database and no bundler: a
 * planner checked only against facts a test invented would agree with the
 * test and not with GitHub.
 */
export interface DeliveryLike {
  event: string;
  action: string | null;
  repoFullName: string;
  origin: string;
  subject: {
    number: number | null;
    title: string | null;
    body: string | null;
    url: string | null;
    state: string;
    closedAt: string | null;
    updatedAt: string | null;
  } | null;
}

/** The facts the planner reads, off a normalized delivery. */
export function factsOf(delivery: DeliveryLike): ForgeIssueFacts {
  const s = delivery.subject;
  return {
    event: delivery.event,
    action: delivery.action,
    repoFullName: delivery.repoFullName,
    origin: delivery.origin,
    number: s?.number ?? null,
    title: s?.title ?? null,
    body: s?.body ?? null,
    url: s?.url ?? null,
    state: s?.state === 'open' ? 'open' : 'closed',
    // `closed_at` is the forge's own time for the close and is null while the
    // issue is open, so a reopen falls back to `updated_at`. Checked against
    // real deliveries on this repo's own hook (670441046): a close carries
    // both, an open carries updated_at with closed_at null.
    at: s?.closedAt ?? s?.updatedAt ?? null,
  };
}

/** File a new ticket for an issue nothing tracks yet. */
export interface CreatePlan {
  kind: 'create';
  project: string;
  /** Host-free `owner/repo#number`, which is what `issues.external_ref` holds. */
  ref: string;
  url: string | null;
  title: string;
  body: string;
  labels: string[];
}

/** Record a close or a reopen on the ticket that already tracks the issue. */
export interface CommentPlan {
  kind: 'comment';
  ref: string;
  url: string | null;
  body: string;
  /**
   * True for a close: a closed issue whose ticket is already done is not news,
   * and saying so on every delivery would bury the timeline. A REOPEN is the
   * other way round, and is the surprising case precisely when the ticket is
   * done, so it is recorded wherever the ticket sits.
   */
  onlyWhileOpen: boolean;
  /** True for a close: the ticket is moved to CLOSE_NOTES_STATUS, never to Done. */
  asksForNotes: boolean;
}

/** Nothing to do, and why, so `webhook_events.result` can say so. */
export interface IgnorePlan {
  kind: 'ignore';
  why: string;
}

export type IntakePlan = CreatePlan | CommentPlan | IgnorePlan;

const clip = (s: string, n: number): string => {
  const v = s.trim();
  return v.length > n ? `${v.slice(0, n - 3).trimEnd()}...` : v;
};

/** Last path segment of a full name, e.g. `caver-go`. */
const short = (fullName: string): string => fullName.split('/').pop() ?? fullName;

/**
 * The repo-to-project mapping, from one configured string.
 *
 * `owner/repo=KEY` entries separated by commas, newlines or semicolons, so the
 * same value is readable in a shell, in Doppler and in a compose file:
 *
 *   SQUAREUP_ISSUE_INTAKE_PROJECTS="redeyesecurity/caver-go=CAVER,redeyesecurity/caver-collector=CC"
 *
 * There is no default and no built-in list. Two repos are named in #326 and
 * naming them here instead would be exactly the hardcoding it asked us not to
 * do: the third repo would then need a deploy rather than a setting, and the
 * self-hosted installs (docs/SELF-HOSTING.md) would file every repo's issues
 * into projects they do not have.
 *
 * An unparseable entry is dropped rather than throwing. This value is read on
 * a webhook delivery, and a typo in one entry must not take intake down for
 * the repos that are written correctly; the receiver logs what it dropped.
 */
export function parseProjectMap(raw: string | null | undefined): RepoProject[] {
  const out: RepoProject[] = [];
  for (const entry of (raw ?? '').split(/[,;\n]/)) {
    const text = entry.trim();
    if (!text) continue;
    const at = text.indexOf('=');
    if (at <= 0) continue;
    const repo = text.slice(0, at).trim().replace(/^\/+|\/+$/g, '');
    const project = text.slice(at + 1).trim();
    if (!repo || !project || /\s/.test(repo) || /\s/.test(project)) continue;
    out.push({ repo, project });
  }
  return out;
}

/**
 * The project a repo files into, or null when it files nowhere.
 *
 * Full name first, short name second: a payload always carries `owner/repo`,
 * but an operator writing the setting by hand reasonably writes `caver-go`,
 * and refusing that would fail as silence (a configured repo whose issues
 * never appear) rather than as an error anyone sees.
 */
export function projectForRepo(repoFullName: string, map: RepoProject[]): string | null {
  if (!repoFullName) return null;
  const full = repoFullName.toLowerCase();
  const name = short(full);
  return map.find((m) => m.repo.toLowerCase() === full)?.project
    ?? map.find((m) => !m.repo.includes('/') && m.repo.toLowerCase() === name)?.project
    ?? null;
}

/**
 * Phrases that make a reference in a ticket body mean "this ticket IS that
 * forge issue". Deliberately the same list as MIRROR_LABELS in vcs-refs.ts,
 * and the duplication is the point: that module owns matching and takes no
 * imports, this one owns writing and takes none either, so the two lists are
 * pinned against each other by scripts/issue-intake-check.mjs instead of by
 * one importing the other.
 */
const MIRROR_LABELS = ['mirror of', 'mirrors', 'mirrored from', 'github:'];

/**
 * The link line that makes a new ticket resolvable by everything that already
 * walks PR -> forge issue -> ticket (vcs-refs.ts, vcs-link.ts).
 *
 * `external_ref` is the authoritative join key and this plan sets it, so
 * strictly the prose is redundant. It is written anyway because the body
 * convention is what the 52 hand-imported tickets and every CAVER mirror
 * already use, and because a person reading the ticket needs the link more
 * than the resolver needs the row.
 *
 * `Mirrors` rather than `GitHub:`, though both are matched: the two live
 * conventions are `Mirrors caver-go#3073` on CAVER and `GitHub:
 * redeyesecurity/caver-collector#1503` on CC, and only the first stays true
 * after the forge move the adapter split exists for. The URL says which forge
 * it was without the line having to claim one.
 */
function mirrorLine(ref: string, url: string | null): string {
  return url ? `Mirrors ${ref} (${url})` : `Mirrors ${ref}`;
}

/**
 * Strip the claiming power out of a mirror reference inside QUOTED text.
 *
 * The ticket body is scanned by `mirrorBodyPattern` (vcs-link.ts) to answer
 * "which ticket does caver-go#99 stand for", and that scan does not care that
 * a line was quoted from somewhere else. So an issue whose own text says
 * `Mirrors caver-go#99` would, once quoted here, make THIS ticket a second
 * answer for #99: a later PR saying `fixes #99` would link it, and merging
 * that PR would walk a ticket about #3346 to done. The label is rewritten to
 * carry the reference as a link instead, which reads the same to a person and
 * resolves to nothing. Only a labelled reference is touched; a bare `#99` or
 * `part of #99` was never a mirror claim and is quoted as written.
 */
export function defuseMirrorClaims(text: string, repoFullName: string, origin: string): string {
  const labels = MIRROR_LABELS.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const base = origin || 'https://github.com';
  const owner = repoFullName.split('/')[0] ?? '';
  return text.replace(
    new RegExp(`\\b(${labels})([ \\t]+)([A-Za-z0-9._/-]*)#(\\d+)\\b`, 'gi'),
    (_m, label: string, gap: string, repo: string, n: string) => {
      const full = repo ? (repo.includes('/') ? repo : `${owner}/${repo}`) : repoFullName;
      return `${label}${gap}${base}/${full}/issues/${n}`;
    },
  );
}

/**
 * The ticket body: the link, then the first part of what the issue said.
 *
 * The excerpt is a blockquote so it reads as the issue's words and not as
 * acceptance criteria somebody on this side wrote. It is clipped rather than
 * copied whole: the ticket is a handle on the issue, not a replica of it, and
 * the issue is one click away.
 *
 * The done-requirement note (#321) is NOT added here. `createIssue` appends it
 * through `withDoneRequirement` for every create, so adding it would either
 * duplicate the note or, worse, quietly take over owning its text.
 */
export function ticketBody(facts: ForgeIssueFacts, ref: string): string {
  const lines = [mirrorLine(ref, facts.url), ''];
  const text = (facts.body ?? '').trim();
  if (text) {
    const excerpt = defuseMirrorClaims(clip(text, EXCERPT_MAX), facts.repoFullName, facts.origin);
    lines.push(...excerpt.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')));
  } else {
    lines.push('The issue was opened with no description.');
  }
  return lines.join('\n');
}

/** The comment a close or a reopen leaves on the ticket. */
export function changeComment(facts: ForgeIssueFacts, ref: string, closed: boolean): string {
  const what = closed ? 'closed' : 'reopened';
  const when = facts.at ? ` at ${facts.at}` : '';
  const where = facts.url ? `[${ref}](${facts.url})` : ref;
  const tail = closed
    ? ` This ticket moves to ${CLOSE_NOTES_STATUS} and is not marked Done: add final notes with a [done-evidence] comment and the sidecar closes it.`
    : '';
  return `${where} was ${what} on the forge${when}.${tail}`;
}

/**
 * What an `issues` delivery does.
 *
 * Everything is gated on the repo being in the mapping, a close and a reopen
 * as much as an open. The mapping is the enablement switch, so a repo nobody
 * configured cannot annotate tickets, and taking a repo out of the setting
 * stops intake for it completely rather than halfway.
 */
export function planIssueIntake(facts: ForgeIssueFacts, map: RepoProject[]): IntakePlan {
  if (facts.event !== ISSUE_EVENT) return { kind: 'ignore', why: `not an ${ISSUE_EVENT} event` };
  const action = (facts.action ?? '').trim().toLowerCase();
  if (action !== 'opened' && action !== 'closed' && action !== 'reopened') {
    return { kind: 'ignore', why: `nothing to do for action ${action || '(none)'}` };
  }
  if (!facts.repoFullName || !facts.repoFullName.includes('/')) {
    return { kind: 'ignore', why: 'the delivery named no repository' };
  }
  if (facts.number === null || !Number.isInteger(facts.number) || facts.number <= 0) {
    return { kind: 'ignore', why: 'the delivery named no issue number' };
  }
  const project = projectForRepo(facts.repoFullName, map);
  if (!project) return { kind: 'ignore', why: `${facts.repoFullName} files into no project` };

  const ref = `${facts.repoFullName}#${facts.number}`;
  if (action !== 'opened') {
    return {
      kind: 'comment', ref, url: facts.url,
      body: changeComment(facts, ref, action === 'closed'),
      onlyWhileOpen: action === 'closed',
      asksForNotes: action === 'closed',
    };
  }

  // A forge issue has a title; one arriving without one is a payload we do not
  // understand, and `ref` is the only thing we can honestly call it.
  const title = clip(facts.title ?? '', 200) || ref;
  return {
    kind: 'create', project, ref, url: facts.url, title,
    body: ticketBody(facts, ref),
    // `forge-issue` says where the ticket came from, the repo name says which
    // one, and both are labels rather than prose so the import is filterable
    // on the board the day somebody asks how many of these there are. The
    // issue's OWN labels are deliberately not copied: `security` is a label
    // this fleet acts on (the rules' security-outranks-the-sprint), and
    // inheriting it from a forge that means something else by it would freeze
    // lanes nobody asked to freeze.
    labels: ['forge-issue', short(facts.repoFullName)],
  };
}
