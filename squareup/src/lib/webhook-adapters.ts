import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The adapter half of the webhook receiver (SQ-10).
 *
 * One receiver, one adapter per provider. Everything a forge does differently
 * lives here: which header carries the event name, how the signature is
 * written, and where each field sits in the payload. Everything a forge does
 * the SAME lives in webhook-receiver.ts: resolve a code link, apply the state
 * change, record why. That split is what makes "VCS-agnostic" a property of the
 * code rather than a claim in the README.
 *
 * WHY NOW, BEFORE THE VCS MOVES. A second adapter written during a migration is
 * written against one forge's payloads with the other one already gone, so
 * every place the receiver quietly assumed GitHub is found by the outage rather
 * than by reading. Written first, the assumptions are findable: they were
 * `https://github.com/...` built by hand in three places, `provider` hard-coded
 * to `'github'` on the INSERT, and `by: 'github-webhook'` on the transition
 * event. All three are parameters now.
 *
 * This module takes no imports beyond node's own crypto, the same rule
 * gate-stage.ts and vcs-refs.ts follow, so scripts/webhook-adapter-check.mjs
 * can load it with no database and no bundler.
 */

export type WebhookProvider = 'github' | 'forgejo';

export type SubjectKind = 'pr' | 'issue';

/** What the forge says about the pull request or issue right now. */
export type SubjectState = 'open' | 'merged' | 'closed';

/** The pull request or issue an event is about. */
export interface NormalizedSubject {
  kind: SubjectKind;
  number: number | null;
  url: string | null;
  title: string | null;
  body: string | null;
  /** The forge login that opened it (`user.login`), null when the payload did not say. */
  author?: string | null;
  /** The source branch of a pull request, null for an issue. */
  branch: string | null;
  /**
   * The branch a pull request merges INTO, and the repository's default branch
   * (#373). Both forges send them on every pull request delivery. null when the
   * payload did not say, which is read as "unknown", never as "not default".
   */
  baseBranch: string | null;
  defaultBranch: string | null;
  state: SubjectState;
  /** null when the forge has not computed mergeability yet, which is not "no". */
  mergeable: boolean | null;
  mergeableState: string | null;
  /**
   * The payload's own timestamps, not the receiver's clock (SQ-1410).
   *
   * Issue intake writes one comment per close and per reopen, and a forge
   * redelivers: GitHub resends a delivery on demand and after a 5xx. A
   * timestamp read here would differ on every attempt and the duplicate would
   * read as a second close, so the comment carries the forge's own time and a
   * redelivery is then byte-identical and droppable.
   */
  closedAt: string | null;
  updatedAt: string | null;
}

/**
 * One CI result, in the vocabulary gate-stage.ts already reads.
 *
 * `name` is null for a suite-level event, which carries no per-gate name and so
 * only triggers a recompute. That is the all-green -> `Waiting: Merge` moment.
 */
export interface NormalizedCheck {
  name: string | null;
  status: string | null;
  conclusion: string | null;
  sha: string;
  branch: string;
  prNumbers: number[];
}

/** A delivery, in the shape the receiver works in. */
export interface NormalizedDelivery {
  provider: WebhookProvider;
  event: string;
  /** `owner/repo`. Empty when the payload named no repository. */
  repoFullName: string;
  /**
   * The forge's own base URL, e.g. `https://github.com` or
   * `https://code.example.com`, read off the payload rather than configured.
   * A self-hosted Forgejo has no well-known host, and asking an operator to
   * name it in an env var is one more thing to get wrong on the day of a move.
   */
  origin: string;
  /**
   * What the forge says happened: `opened`, `closed`, `reopened`, `labeled`
   * and so on. Both forges carry it in the same top-level field, and issue
   * intake is the first reader that needs it, because "an issue exists" and
   * "an issue was just opened" are different deliveries (SQ-1410).
   */
  action: string | null;
  subject: NormalizedSubject | null;
  /** Non-null only for a CI event, which takes its own path and returns early. */
  check: NormalizedCheck | null;
  /** The head commit message of a push. */
  commitMessage: string | null;
  /** The pushed ref, e.g. `refs/heads/feat/12-thing`. */
  pushRef: string | null;
}

/**
 * A signature header and the encoding it is written in.
 *
 * Kept as a list per provider because Forgejo sends its own header AND
 * GitHub's compatibility one, in two different encodings, and which arrives
 * depends on the Forgejo version. Accepting either costs nothing: the HMAC has
 * to verify whichever header carried it.
 */
interface SignatureHeader {
  header: string;
  /** What precedes the hex digest. GitHub writes `sha256=`, Forgejo writes nothing. */
  prefix: string;
}

export interface WebhookAdapter {
  provider: WebhookProvider;
  /** Env var holding the shared secret. Unset means this receiver refuses everything. */
  secretEnv: string;
  /** Headers carrying the event name, most specific first. */
  eventHeaders: readonly string[];
  deliveryHeaders: readonly string[];
  signatureHeaders: readonly SignatureHeader[];
  /** Where a pull request lives on this forge. GitHub says `pull`, Forgejo `pulls`. */
  prPath: string;
  normalize(event: string, payload: Record<string, unknown>): NormalizedDelivery;
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * The forge's base URL, from the repository's own page URL.
 *
 * `html_url` is `<origin>/<owner>/<repo>`, so removing the full name leaves the
 * origin. Falling back to the URL's own origin covers a payload whose
 * `full_name` and `html_url` disagree, and an unparseable value yields the
 * empty string, which every caller reads as "cannot build a URL, use the one
 * the payload gave us".
 */
export function originOf(repo: Record<string, unknown> | undefined, fullName: string): string {
  const htmlUrl = str(repo?.html_url);
  if (!htmlUrl) return '';
  const suffix = `/${fullName}`;
  const trimmed = fullName && htmlUrl.endsWith(suffix) ? htmlUrl.slice(0, -suffix.length) : '';
  try {
    return trimmed || new URL(htmlUrl).origin;
  } catch {
    return '';
  }
}

/** The canonical page for a pull request on this forge. */
export function prUrl(adapter: WebhookAdapter, origin: string, repoFullName: string, number: number): string {
  if (!origin || !repoFullName) return '';
  return `${origin}/${repoFullName}/${adapter.prPath}/${number}`;
}

/**
 * A pull request's state, from the two flags every forge carries.
 *
 * `merged` outranks `state`, because a merged pull request is also closed and
 * reporting it as merely closed would skip the transition to done.
 */
function prState(pr: Record<string, unknown>): SubjectState {
  if (pr.merged) return 'merged';
  return str(pr.state) === 'closed' ? 'closed' : 'open';
}

/**
 * Mergeability, when the forge has told us.
 *
 * GitHub computes it asynchronously and sends null until it has, and Forgejo
 * omits the field on some event types. Both are "unknown", which is a different
 * answer from "not mergeable": a conflicting pull request needs its author, a
 * sitting one needs a reviewer, and guessing sends the wrong person.
 */
function mergeableOf(pr: Record<string, unknown>): { mergeable: boolean | null; mergeableState: string | null } {
  if (pr.mergeable === null || pr.mergeable === undefined) return { mergeable: null, mergeableState: null };
  return { mergeable: Boolean(pr.mergeable), mergeableState: str(pr.mergeable_state) };
}

/**
 * The pull request or issue in a payload.
 *
 * Both forges use the same field names here, which is not a coincidence:
 * Forgejo inherits Gitea's deliberately GitHub-shaped webhook payloads. The
 * shared reader is the honest encoding of that, and the places they genuinely
 * differ are handled by the adapters below rather than hidden in here.
 */
function subjectOf(payload: Record<string, unknown>): NormalizedSubject | null {
  const pr = obj(payload.pull_request);
  const issue = obj(payload.issue);
  const node = pr ?? issue;
  if (!node) return null;
  return {
    kind: pr ? 'pr' : 'issue',
    number: num(node.number ?? payload.number),
    url: str(node.html_url),
    title: str(node.title),
    body: str(node.body),
    author: str(obj(node.user)?.login),
    branch: pr ? str(obj(pr.head)?.ref) : null,
    baseBranch: pr ? str(obj(pr.base)?.ref) : null,
    defaultBranch: str(obj(payload.repository)?.default_branch),
    state: pr ? prState(pr) : str(issue?.state) === 'closed' ? 'closed' : 'open',
    closedAt: str(node.closed_at),
    updatedAt: str(node.updated_at),
    ...(pr ? mergeableOf(pr) : { mergeable: null, mergeableState: null }),
  };
}

/**
 * A pull request merged into something other than the default branch (#373).
 *
 * A stacked PR merges into its parent's branch. That change is not on main yet
 * (its carry to main is another, still-open PR), so moving the ticket to done
 * on it closes work that has not landed: CAVER-2857 went Done on caver-go#9683
 * while #9686 was still open. Only a KNOWN mismatch counts: when either branch
 * is missing from the payload this says false and the old behaviour stands.
 */
export function mergedOffDefault(subject: NormalizedSubject | null | undefined): boolean {
  if (!subject || subject.kind !== 'pr' || subject.state !== 'merged') return false;
  if (!subject.baseBranch || !subject.defaultBranch) return false;
  return subject.baseBranch !== subject.defaultBranch;
}

/** The head commit message of a push, which is where a branch's keys are written. */
function commitMessageOf(payload: Record<string, unknown>): string | null {
  return str(obj(payload.head_commit)?.message);
}

function prNumbersOf(node: Record<string, unknown> | undefined): number[] {
  const list = Array.isArray(node?.pull_requests) ? (node!.pull_requests as unknown[]) : [];
  return list.map((p) => num(obj(p)?.number)).filter((n): n is number => n !== null);
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

/** GitHub's CI events. `check_run` names a gate; `check_suite` only recomputes. */
const GITHUB_CHECK_EVENTS = new Set(['check_run', 'check_suite']);

export const githubAdapter: WebhookAdapter = {
  provider: 'github',
  secretEnv: 'SQUAREUP_GITHUB_WEBHOOK_SECRET',
  eventHeaders: ['x-github-event'],
  deliveryHeaders: ['x-github-delivery'],
  signatureHeaders: [{ header: 'x-hub-signature-256', prefix: 'sha256=' }],
  prPath: 'pull',
  normalize(event, payload) {
    const repo = obj(payload.repository);
    const repoFullName = str(repo?.full_name) ?? '';
    const base = {
      provider: 'github' as const,
      event,
      repoFullName,
      origin: originOf(repo, repoFullName),
      action: str(payload.action),
      subject: null,
      check: null,
      commitMessage: commitMessageOf(payload),
      pushRef: str(payload.ref),
    };
    if (!GITHUB_CHECK_EVENTS.has(event)) return { ...base, subject: subjectOf(payload) };

    const node = obj(event === 'check_run' ? payload.check_run : payload.check_suite);
    if (!node) return base;
    // A check_run carries its suite, and the branch lives on the suite. That
    // branch is the only handle a check event has on a pull request that was
    // open before transitive linkage shipped, so it is read from wherever the
    // payload put it.
    const suite = obj(event === 'check_run' ? node.check_suite : node);
    return {
      ...base,
      check: {
        name: event === 'check_run' ? str(node.name) : null,
        status: str(node.status),
        conclusion: str(node.conclusion),
        sha: str(node.head_sha) ?? '',
        branch: str(suite?.head_branch) ?? str(node.head_branch) ?? '',
        prNumbers: prNumbersOf(node),
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Forgejo
// ---------------------------------------------------------------------------

/**
 * Forgejo reports CI in two vocabularies and both have to work.
 *
 * `workflow_job` and `workflow_run` come from Forgejo Actions and already speak
 * GitHub's status/conclusion words, so they pass straight through as the
 * check_run and check_suite analogues.
 *
 * `status` is the older commit-status hook, which any external CI can post to,
 * and it says `pending`, `success`, `error`, `failure` or `warning` in one
 * field. It is mapped below, not translated: only `pending` is turned into a
 * status, and the rest are handed to gate-stage.ts as the conclusion so that
 * module keeps owning what counts as passing. Inventing a mapping here would
 * put that policy in two places, and the version that fails OPEN is the one
 * that walks a red ticket to `Waiting: Merge`.
 */
const FORGEJO_STATUS_PENDING = new Set(['pending', 'running']);

export const forgejoAdapter: WebhookAdapter = {
  provider: 'forgejo',
  secretEnv: 'SQUAREUP_FORGEJO_WEBHOOK_SECRET',
  // Forgejo sends its own header; older releases and Gitea send the second.
  eventHeaders: ['x-forgejo-event', 'x-gitea-event', 'x-github-event'],
  deliveryHeaders: ['x-forgejo-delivery', 'x-gitea-delivery', 'x-github-delivery'],
  signatureHeaders: [
    { header: 'x-forgejo-signature', prefix: '' },
    { header: 'x-gitea-signature', prefix: '' },
    { header: 'x-hub-signature-256', prefix: 'sha256=' },
  ],
  prPath: 'pulls',
  normalize(event, payload) {
    const repo = obj(payload.repository);
    const repoFullName = str(repo?.full_name) ?? '';
    const base = {
      provider: 'forgejo' as const,
      event,
      repoFullName,
      origin: originOf(repo, repoFullName),
      action: str(payload.action),
      subject: null,
      check: null,
      commitMessage: commitMessageOf(payload),
      pushRef: str(payload.ref),
    };

    if (event === 'workflow_job' || event === 'workflow_run') {
      const node = obj(event === 'workflow_job' ? payload.workflow_job : payload.workflow_run);
      if (!node) return base;
      return {
        ...base,
        check: {
          // A run is the suite: it names no single gate, so it only recomputes.
          name: event === 'workflow_job' ? str(node.name) : null,
          status: str(node.status),
          conclusion: str(node.conclusion),
          sha: str(node.head_sha) ?? '',
          branch: str(node.head_branch) ?? '',
          prNumbers: prNumbersOf(node),
        },
      };
    }

    if (event === 'status') {
      const state = (str(payload.state) ?? '').toLowerCase();
      const pending = FORGEJO_STATUS_PENDING.has(state);
      // A commit status names no pull request at all, so the branch is the only
      // handle on one. `branches` is the field Forgejo puts it in; the commit's
      // own branch is the fallback for versions that omit it.
      const branches = Array.isArray(payload.branches) ? (payload.branches as unknown[]) : [];
      return {
        ...base,
        check: {
          name: str(payload.context) ?? str(payload.description),
          status: pending ? 'pending' : 'completed',
          conclusion: pending ? null : state || null,
          sha: str(payload.sha) ?? str(obj(payload.commit)?.id) ?? '',
          branch: str(obj(branches[0])?.name) ?? str(obj(payload.commit)?.branch) ?? '',
          prNumbers: [],
        },
      };
    }

    return { ...base, subject: subjectOf(payload) };
  },
};

export const ADAPTERS: Record<WebhookProvider, WebhookAdapter> = {
  github: githubAdapter,
  forgejo: forgejoAdapter,
};

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

export type Verdict = 'ok' | 'bad_signature' | 'not_configured';

/**
 * Fail CLOSED.
 *
 * This used to return true when the secret was unset, on the theory that an
 * unconfigured receiver is simply open. That is the wrong default for a security
 * boundary: the safe behaviour must not be the one you have to remember to
 * configure. An open receiver here is not a no-op, either. It lets anyone attach
 * forged commit and PR links to tickets and advance them, which is precisely the
 * audit trail this product exists to keep honest (#9).
 *
 * The same reasoning applies to a second receiver, which is why the Forgejo
 * route gets its own secret rather than sharing GitHub's: two forges that can
 * forge each other's deliveries is one secret's blast radius doubled, and a
 * receiver nobody has configured yet must not inherit a working one.
 */
export function verifySignature(
  adapter: WebhookAdapter,
  raw: string,
  header: (name: string) => string | null,
  secret: string | undefined,
): Verdict {
  if (!secret) return 'not_configured';
  const sent = adapter.signatureHeaders
    .map((h) => ({ ...h, value: header(h.header) }))
    .find((h) => h.value);
  if (!sent) return 'bad_signature';
  const digest = createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(sent.value!);
  const b = Buffer.from(`${sent.prefix}${digest}`);
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'bad_signature';
}

/** The first of the adapter's headers the delivery actually carried. */
export function firstHeader(names: readonly string[], header: (name: string) => string | null): string | null {
  for (const name of names) {
    const value = header(name);
    if (value) return value;
  }
  return null;
}
