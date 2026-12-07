/**
 * Transitive PR to ticket linkage (SQ-371).
 *
 * A PR in a work repo almost never names a SquareUP key. caver-go PRs say
 * "part of #3346", a GitHub issue number, because that is what the repo's own
 * gates and habits ask for. The webhook only knew SquareUP keys and code links
 * it had already been given, so those PRs resolved to nothing and the Waiting
 * stages stayed empty for the bulk of real work.
 *
 * The chain that already exists is one hop longer:
 *
 *   PR mentions #3346  ->  GitHub issue caver-go#3346  ->  SquareUP ticket whose
 *   body says "Mirrors caver-go#3346"
 *
 * So walk it. Nothing about how anyone writes a PR has to change, which is the
 * point: a convention nobody has to remember is the only one that holds.
 *
 * The pure halves (extraction, pattern building) take no database and are
 * exercised by scripts/vcs-refs-check.mjs. The Forgejo adapter reuses all of it
 * by passing its own origin in (SQ-10).
 */

/** Where a reference lives when the caller names no other forge. */
export const GITHUB_ORIGIN = 'https://github.com';

/** An issue or PR reference, normalised to `owner/repo#number`. */
export interface VcsRef {
  /** Full name as written or inferred, e.g. `redeyesecurity/caver-go`. */
  repoFullName: string;
  /** Last path segment, e.g. `caver-go`. Bodies in practice use this short form. */
  repoShortName: string;
  number: number;
  /**
   * True when the change presents itself as the work for this reference
   * (`fixes #3346`, `part of #3346`), as opposed to a bare mention (`does not
   * cover the #3346 shape`). This is the numeric-ref sibling of the
   * `implemented` distinction `classifyKeys` makes in vcskeys.ts for SquareUP
   * keys, and it exists for the same reason (SQ-875, #82 for the SquareUP-key
   * half of the same bug).
   *
   * Drives LINKING and stage transitions. It deliberately does NOT decide
   * whether a merge finishes the ticket: see `closes`.
   */
  implemented: boolean;
  /**
   * True only for GitHub's own closing keywords (`fixes #3346`, `closes
   * #3346`, `resolved #3346`). This is what a merge is allowed to act on.
   *
   * Split out from `implemented` because one boolean was answering two
   * questions (SQ-950). `part of #N` is house convention for "this PR is one
   * slice of that issue" and is correctly `implemented`, but merging a slice
   * does not finish the issue, and GitHub agrees: it leaves such an issue open.
   * The tracker did not, so CAVER-237 was closed three times by three PRs that
   * each said `part of #4037` while caver-go#4037 stayed open throughout.
   *
   * It is also what caver-go's and caver-collector's own
   * `check-body-commit-close-agreement` gate asks for, so before this split the
   * fleet was being told by CI to write `part of #N` and having the tracker
   * close the ticket for it.
   *
   * `closes` implies `implemented`; the reverse does not hold.
   */
  closes: boolean;
  /**
   * Canonical `owner/repo#number`, deliberately WITHOUT the host.
   *
   * A repository that moves forges keeps its owner, its name and its issue
   * numbers, and the tickets that say `Mirrors caver-go#3346` keep being right.
   * Only the URL changes, so only the URL carries the origin. Putting the host
   * in the ref would have made every existing `external_ref` and every mirror
   * line in a ticket body stop matching on the day of the move, which is the
   * one day nobody can afford to re-link several hundred tickets by hand.
   */
  ref: string;
  /** The reference's page on the forge it came from. */
  issueUrl: string;
}

/** How many tickets one PR is allowed to drag along. */
export const MAX_TRANSITIVE_TICKETS = 5;

/**
 * Phrases that mark a reference as "this ticket IS that GitHub issue", as
 * opposed to merely mentioning it. All three are live conventions:
 * `Mirror of caver-go#3176` and `Mirrors caver-go#3073` on CAVER, and
 * `GitHub: redeyesecurity/caver-collector#1503` on CC.
 *
 * The label is what makes this safe. CC-8 says `Related: caver-go#3082` about a
 * design choice in another repo; matching a bare `repo#number` anywhere in a
 * body would link that ticket to a PR in a repo it has nothing to do with.
 */
const MIRROR_LABELS = ['mirror of', 'mirrors', 'mirrored from', 'github:'];

const SHORT = (fullName: string) => fullName.split('/').pop() ?? fullName;

/** Escape a string for use inside a POSIX regular expression. */
export function reEscape(s: string): string {
  return s.replace(/[.^$*+?()[\]{}|\\-]/g, '\\$&');
}

/**
 * The Postgres pattern that matches a labelled mirror reference to `ref` in an
 * issue body, in either the short (`caver-go#3346`) or full
 * (`redeyesecurity/caver-go#3346`) form.
 *
 * `\M` (end of word) after the number is what stops `caver-go#33` matching
 * `caver-go#3346`: in the longer string the character after `33` is `4`, still a
 * word character, so the word has not ended and the match fails. A bare
 * `like '%caver-go#33%'` would happily match it and link the wrong ticket.
 */
export function mirrorBodyPattern(ref: VcsRef): string {
  const labels = MIRROR_LABELS.map(reEscape).join('|');
  const owner = ref.repoFullName.includes('/') ? `(${reEscape(ref.repoFullName.split('/')[0])}/)?` : '';
  return `(${labels})[[:space:]]+${owner}${reEscape(ref.repoShortName)}#${ref.number}\\M`;
}

/**
 * Words that mark a GitHub reference as the subject of the change, as opposed
 * to a bare mention. This IS GitHub's own closing-keyword convention (`Closes
 * #3346`, `Fixes owner/repo#3346`), so no separate vocabulary is invented; it
 * mirrors the `CLAIMS` marker vcskeys.ts uses for SquareUP keys, allowing the
 * same trailing chain (`fixes #63, #64 and #65`) so every issue in a list
 * reads as claimed, not just the first.
 */
const CLAIM_MARKER = /(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|implement(?:s|ed)?|part of)\b[ \t]*:?[ \t]*(?:#\d+[ \t]*[/,&]?[ \t]*(?:and[ \t]+)?)*$/i;

/**
 * The subset of the above that GitHub itself acts on, and the only thing a
 * merge may close a ticket for (SQ-950).
 *
 * Exactly GitHub's documented list and nothing else. `part of` and
 * `implement(s|ed)` stay OUT: both mark real work on a reference, which is why
 * they remain in CLAIM_MARKER, but neither finishes it. Keeping the two lists
 * adjacent is deliberate, so a keyword added to one is an obvious decision
 * about the other rather than an accident.
 */
const CLOSE_MARKER = /(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\b[ \t]*:?[ \t]*(?:#\d+[ \t]*[/,&]?[ \t]*(?:and[ \t]+)?)*$/i;

/** How far back of a reference we look for a marker. One clause, not a paragraph. */
const MARKER_LOOKBEHIND = 48;

/** Whether `text` carries a claim marker immediately before `index`. */
function isClaimed(text: string, index: number): boolean {
  return CLAIM_MARKER.test(text.slice(Math.max(0, index - MARKER_LOOKBEHIND), index));
}

/** Whether `text` carries a true GitHub closing keyword immediately before `index`. */
function isClosing(text: string, index: number): boolean {
  return CLOSE_MARKER.test(text.slice(Math.max(0, index - MARKER_LOOKBEHIND), index));
}

/**
 * GitHub issue references in a PR's text.
 *
 * `#3346` and `GH-3346` belong to the PR's own repo: a bare number cannot mean
 * anything else on GitHub, and reading it as another repo's issue would be a
 * guess. `owner/repo#3346` carries its own repo and is taken at its word.
 *
 * Every reference is extracted regardless of how it is phrased; `implemented`
 * on the result says whether a closing keyword marked it, which is what a
 * caller deciding whether to CLOSE something, rather than merely link it,
 * needs (SQ-875). A PR saying "this does not cover the #3346 shape" resolves
 * the reference the same as one saying "fixes #3346"; only `implemented`
 * differs.
 *
 * Order is preserved and duplicates collapse, so a caller that caps the list
 * keeps the references the author wrote first. A reference seen more than once
 * is `implemented` if ANY occurrence carried a claim marker, and `closes` if
 * ANY carried a true closing keyword. The two are tracked apart: `part of #7`
 * followed by `fixes #7` closes, `fixes #7` followed by `part of #7` still
 * closes, and `part of #7` twice does not.
 */
export function extractRefs(text: string, ownRepoFullName: string, origin: string = GITHUB_ORIGIN): VcsRef[] {
  if (!text || !ownRepoFullName) return [];
  const base = origin || GITHUB_ORIGIN;
  const out = new Map<string, VcsRef>();
  const add = (repoFullName: string, n: number, implemented: boolean, closes: boolean) => {
    if (!Number.isFinite(n) || n <= 0) return;
    const full = repoFullName.includes('/') ? repoFullName : `${ownRepoFullName.split('/')[0]}/${repoFullName}`;
    const ref = `${full}#${n}`;
    const existing = out.get(ref);
    if (existing) {
      // Strongest occurrence wins, per field. `part of #7 ... fixes #7` closes,
      // and each flag is raised by its own evidence rather than by the other's.
      if (implemented) existing.implemented = true;
      if (closes) existing.closes = true;
      return;
    }
    out.set(ref, {
      repoFullName: full, repoShortName: SHORT(full), number: n, ref, implemented, closes,
      // Both forges put an issue at /owner/repo/issues/N. Pull requests do
      // differ (`pull` against `pulls`), but a reference read out of prose is
      // an ISSUE reference: on GitHub the issue URL for a PR number redirects
      // to the PR, and on Forgejo it renders it.
      issueUrl: `${base}/${full}/issues/${n}`,
    });
  };

  // owner/repo#123 first, so its digits are not also read as a bare reference.
  // The owner is alphanumeric-and-hyphen and never follows a dot, which is what
  // separates a real `redeyesecurity/caver-go#3346` from the tail of a link such
  // as `https://example.com/x#3346`, where `com/x` would otherwise read as a
  // repo. A GitHub URL still resolves: its last two segments are the owner and
  // the repo, and the dotted host is excluded rather than the whole link.
  const qualified = /(?<![.\w-])([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g;
  const spans: Array<[number, number]> = [];
  for (const m of text.matchAll(qualified)) {
    add(m[1], Number(m[2]), isClaimed(text, m.index ?? 0), isClosing(text, m.index ?? 0));
    spans.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  const inside = (i: number) => spans.some(([a, b]) => i >= a && i < b);

  for (const m of text.matchAll(/(?<![A-Za-z0-9_/.-])#(\d+)\b/g)) {
    if (!inside(m.index ?? 0)) add(ownRepoFullName, Number(m[1]), isClaimed(text, m.index ?? 0), isClosing(text, m.index ?? 0));
  }
  for (const m of text.matchAll(/\bGH-(\d+)\b/gi)) add(ownRepoFullName, Number(m[1]), isClaimed(text, m.index ?? 0), isClosing(text, m.index ?? 0));

  return [...out.values()];
}

/**
 * The issue number a branch name carries, e.g. `fix/3313-gate-parity` -> 3313.
 *
 * This exists for check events. A `check_run` payload names the PR by number
 * only, with no title or body, so a PR that was already open when transitive
 * linkage shipped has nothing for the resolver to walk. Its branch does: the
 * repo's branch convention puts the issue number right after the type prefix.
 *
 * A branch is unambiguously the ticket's own work, the same way a SquareUP key
 * in a PR title is (vcskeys.ts): forced `implemented`, not left to `isClaimed`,
 * because the number reaches `extractRefs` as a bare `#N` with no marker text
 * around it to test.
 *
 * It is NOT forced `closes` (SQ-950). A branch name says which issue the work
 * belongs to, never that merging it finishes the issue, and GitHub does not
 * close on a branch name either. `feat/4037-first-vendor` is exactly the
 * caver-go case: four branches off one issue, each its own slice.
 */
export function refFromBranch(branch: string, ownRepoFullName: string, origin: string = GITHUB_ORIGIN): VcsRef[] {
  if (!branch || !ownRepoFullName) return [];
  const m = /^(?:feat|fix|chore|ci|docs|test|refactor|perf|build|style|revert)\/(\d+)[-_]/i.exec(branch);
  if (!m) return [];
  return extractRefs(`#${m[1]}`, ownRepoFullName, origin).map((r) => ({ ...r, implemented: true, closes: false }));
}
