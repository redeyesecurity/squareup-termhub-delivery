/**
 * Telling "this change IS the work for SQ-14" apart from "SQ-14 is why we care".
 *
 * The webhook used to treat every ticket key appearing anywhere in a PR's title,
 * body, branch or commit message as a link to that ticket, and on a merged PR it
 * moved every one of them to Done. So a PR that said "this does not cover the
 * SQ-237 shape" would, on merge, close SQ-237.
 *
 * That is not hypothetical: SQ-237 currently carries code_links to redeye_squareup
 * #68, #72 and #74, three unrelated issues that merely named it as context, and
 * CC-4 carries a link to #63 for the same reason. Nothing had been wrongly closed
 * yet only because those arrived as `issues` events, where the merge path never
 * runs. A merged PR would have done it.
 *
 * A mention is still worth recording, so it keeps producing a `vcs.mentioned`
 * event. It just stops creating a code link and stops moving the ticket.
 */

/** `SQ-14`. Upper-case only, so prose like `Fix-2` is not a key. */
export const KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;

/**
 * The same shape in a branch name, where convention lower-cases it.
 *
 * Anchored to the start of a path segment (#374): a key counts only at the
 * start of the name or after `/` or `_`. Plain `\b` was satisfied by the `-`
 * inside `pin/iceberg-go-redeye-30`, which then read as REDEYE-30 and linked
 * four caver-go pin PRs to an unrelated RedEye ticket. The end is "no letter
 * or digit follows" rather than `\b`, because `_` is a word character and
 * `caver-2869_fix` never matched at all under `\b`.
 */
const KEY_RE_LOOSE = /(?<![A-Za-z0-9.-])([A-Za-z][A-Za-z0-9]{1,9}-\d+)(?![A-Za-z0-9])/g;

/**
 * Words that turn a key from a reference into a subject. `part of` and the bare
 * `SquareUP:` prefix are in here because both are house convention in PR bodies.
 * A marker may be followed by GitHub issue refs before the key, so that
 * `fixes #63 / SQ-232` reads as claiming SQ-232 too.
 */
const CLAIMS = /(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|implement(?:s|ed)?|part of|squareup)\b[ \t]*:?[ \t]*(?:#\d+[ \t]*[/,&]?[ \t]*(?:and[ \t]+)?)*$/i;

/**
 * The subset of CLAIMS that may finish a ticket on merge (SQ-950).
 *
 * GitHub's documented closing keywords and nothing else. `part of`,
 * `implement(s|ed)` and the `SquareUP:` prefix all mark real work and stay in
 * CLAIMS, but none of them means the ticket is done. This is the SquareUP-key
 * half of the same split made in vcs-refs.ts for numeric references; the bug
 * was reported against `part of #4037` and this path had it identically, so
 * both are fixed rather than the one with a reproduction.
 */
const CLOSES = /(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\b[ \t]*:?[ \t]*(?:#\d+[ \t]*[/,&]?[ \t]*(?:and[ \t]+)?)*$/i;

/** How far back of the key we look for a marker. One clause, not a paragraph. */
const LOOKBEHIND = 48;

export interface KeyMention {
  key: string;
  /** true when the change presents itself as the work for this key. */
  implemented: boolean;
  /**
   * true only when a real closing keyword precedes the key, which is the only
   * thing a merge may finish a ticket on (SQ-950). `closes` implies
   * `implemented`; the reverse does not hold.
   */
  closes: boolean;
}

/**
 * Classify every ticket key referenced by a VCS payload.
 *
 * A key counts as implemented when it is in the title, in the branch name, or
 * preceded in the body by a marker. Anywhere else it is a mention.
 *
 * It counts as CLOSING only where a real closing keyword precedes it, in the
 * title, the body or a commit message. Position alone never closes: a key in
 * a title or branch says which ticket the work belongs to, not that the work
 * completes it, and caver-go's convention of one issue per several sliced PRs
 * depends on that difference (SQ-950).
 */
export function classifyKeys(parts: {
  title?: string | null;
  body?: string | null;
  branch?: string | null;
  commitMessage?: string | null;
}): KeyMention[] {
  const strong = new Set<string>();
  const closing = new Set<string>();
  const seen = new Set<string>();

  const harvest = (text: string | null | undefined, re: RegExp, into?: Set<string>) => {
    if (!text) return;
    for (const m of String(text).matchAll(re)) {
      const key = m[1].toUpperCase();
      seen.add(key);
      into?.add(key);
    }
  };

  // A key in the title or the branch name is the subject by position alone.
  harvest(parts.title, KEY_RE, strong);
  harvest(parts.branch, KEY_RE_LOOSE, strong);
  harvest(parts.commitMessage, KEY_RE, undefined);

  // In the body it depends on what comes immediately before it.
  const body = parts.body ?? '';
  for (const m of body.matchAll(KEY_RE)) {
    const key = m[1].toUpperCase();
    seen.add(key);
    const before = body.slice(Math.max(0, (m.index ?? 0) - LOOKBEHIND), m.index ?? 0);
    if (CLAIMS.test(before)) strong.add(key);
    if (CLOSES.test(before)) closing.add(key);
  }

  // A commit message is a weaker signal than a title but stronger than prose,
  // so the same marker rule applies to it.
  const cm = parts.commitMessage ?? '';
  for (const m of cm.matchAll(KEY_RE)) {
    const key = m[1].toUpperCase();
    const before = cm.slice(Math.max(0, (m.index ?? 0) - LOOKBEHIND), m.index ?? 0);
    if (CLAIMS.test(before)) strong.add(key);
    if (CLOSES.test(before)) closing.add(key);
  }

  // A title carries the closing keyword in caver-go, where the merge train
  // reads it off the PR title rather than the commits, so it is checked the
  // same way the body is rather than being trusted by position.
  const title = parts.title ?? '';
  for (const m of title.matchAll(KEY_RE)) {
    const key = m[1].toUpperCase();
    const before = title.slice(Math.max(0, (m.index ?? 0) - LOOKBEHIND), m.index ?? 0);
    if (CLOSES.test(before)) closing.add(key);
  }

  // `closing` is a subset of `strong` structurally, not by luck: CLOSES is a
  // subset of CLAIMS, so any body or commit hit that sets one sets the other,
  // and every title key is already strong by position. Re-asserting it here
  // with `&& strong.has(key)` would be unreachable code, and would also stop
  // the invariant check in scripts/vcskeys-check.mjs from being able to fail.
  // Left to the test on purpose: if someone adds a verb to CLOSES that is not
  // in CLAIMS, that check reds instead of this line silently masking it.
  return Array.from(seen).map((key) => ({
    key,
    implemented: strong.has(key),
    closes: closing.has(key),
  }));
}
