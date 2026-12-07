/**
 * Whether a merge FINISHES a ticket, given which issues the ticket tracks and
 * which issues this delivery's text closes (SQ-1505, #333).
 *
 * SQ-950 made a closing keyword necessary. It was not sufficient: a ticket
 * tracks every GitHub issue linked to it, and a PR saying `fixes #8591` closes
 * that one issue. On 2026-10-21 CAVER-2278 tracked caver-go#7658 (the parent)
 * and caver-go#8591 (a slice); PR 9756 fixed the slice and the webhook moved
 * the ticket to Done with the parent still open, which is the "open
 * multi-finding work silently disappears" class #333 names.
 *
 * So the rule is: a merge finishes a ticket only when, after it, no issue the
 * ticket tracks is still open. An issue link counts as closed when its stored
 * state says so (GitHub told SquareUP) or when THIS delivery closes it. A
 * ticket that tracks no issue at all (a key-only `fixes SQ-14`) keeps the
 * SQ-950 behaviour: the keyword alone finishes it.
 *
 * Pure on purpose, so scripts/merge-finishes-check.mjs pins it with the two
 * tickets from #333 and CAVER-2278 as fixtures, with no database in the loop.
 */

export interface TrackedIssueLink {
  kind: string;
  url: string;
  external_ref: string | null;
  state: string | null;
}

export interface ClosingRef {
  /** `owner/repo#N`, the form code_links.external_ref stores. */
  ref: string;
  /** The issue's URL on its forge, the form code_links.url stores. */
  issueUrl: string;
}

export interface MergeVerdict {
  finishes: boolean;
  /** The tracked issues this merge leaves open, by URL, for the timeline. */
  open: string[];
}

export function mergeFinishes(links: TrackedIssueLink[], closedByThisMerge: ClosingRef[]): MergeVerdict {
  const closedRefs = new Set(closedByThisMerge.map((r) => r.ref.toLowerCase()));
  const closedUrls = new Set(closedByThisMerge.map((r) => r.issueUrl.toLowerCase().replace(/\/+$/, '')));
  const open: string[] = [];
  for (const l of links) {
    if (l.kind !== 'issue') continue;
    if ((l.state ?? 'unknown') === 'closed') continue;
    const url = (l.url ?? '').toLowerCase().replace(/\/+$/, '');
    const ref = (l.external_ref ?? '').toLowerCase();
    if (closedUrls.has(url) || (ref && closedRefs.has(ref))) continue;
    open.push(l.url);
  }
  return { finishes: open.length === 0, open };
}
