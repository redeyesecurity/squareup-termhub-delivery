import { q } from './db';
import { MAX_TRANSITIVE_TICKETS, type VcsRef, mirrorBodyPattern } from './vcs-refs';

/**
 * The database half of transitive linkage (SQ-371). Kept apart from vcs-refs.ts
 * so the pure matching logic loads in a plain node script with no database and
 * no bundler, which is what makes scripts/vcs-refs-check.mjs possible.
 */

export interface ResolvedTicket {
  issue_id: string;
  project_id: string;
  /** Which GitHub issue got us here, for the audit trail. */
  via: string;
  /** Which lookup path found it. */
  how: 'code_link' | 'external_ref' | 'body_mirror';
  /**
   * Whether the reference that resolved to this ticket presented itself as the
   * work for it, as opposed to a bare mention (SQ-875). A ticket resolved only
   * by mention is not linked at all. When more than one reference resolves to
   * the same ticket, true if any of them was.
   */
  implemented: boolean;
  /**
   * Whether that reference carried a real GitHub closing keyword (SQ-950).
   *
   * Separate from `implemented` because `part of #N` is a claim and not a
   * completion: it links the ticket and leaves it open, which is what the work
   * repos' own `check-body-commit-close-agreement` gate asks authors to write.
   * Only this may auto-advance a ticket on merge.
   */
  closes: boolean;
}

/**
 * The SquareUP tickets these GitHub issue references stand for.
 *
 * Three paths, cheapest first. A code link somebody already attached is the fast
 * path and the one every event takes once the first link is written.
 * `issues.external_ref` is the column built for this, empty in practice today
 * but authoritative when set. The body convention is the fallback that makes
 * today's data work without a migration or a backfill.
 */
export async function resolveTickets(refs: VcsRef[]): Promise<ResolvedTicket[]> {
  const found = new Map<string, ResolvedTicket>();
  if (!refs.length) return [];

  // `implemented` and `closes` are properties of the REFERENCE (how the PR's
  // own text names it), not of the row that resolved it, so they are looked up
  // by ref/URL rather than carried by the query.
  const byRef = new Map(refs.map((r) => [r.ref, r]));
  const byUrl = new Map(refs.map((r) => [r.issueUrl, r]));

  const keep = (
    row: { issue_id: string; project_id: string }, via: string, how: ResolvedTicket['how'],
    implemented: boolean, closes: boolean,
  ) => {
    const existing = found.get(row.issue_id);
    if (existing) {
      // Raised per field: two references to one ticket, one claiming and one
      // closing, must not let the claim alone start closing it.
      if (implemented) existing.implemented = true;
      if (closes) existing.closes = true;
      return;
    }
    found.set(row.issue_id, { ...row, via, how, implemented, closes });
  };

  const allRefs = refs.map((r) => r.ref);
  // The ref carries its own forge (SQ-10), so a Forgejo delivery matches links
  // stored with Forgejo URLs. `external_ref` is host-free and keeps matching
  // across a move, which is what makes the URL path the optional one.
  const urls = refs.map((r) => r.issueUrl);
  for (const row of await q<{ issue_id: string; project_id: string; external_ref: string | null; url: string }>(
    `select cl.issue_id, i.project_id, cl.external_ref, cl.url
       from squareup.code_links cl join squareup.issues i on i.id = cl.issue_id
      where cl.external_ref = any($1::text[]) or cl.url = any($2::text[])`,
    [allRefs, urls])) {
    const ref = (row.external_ref ? byRef.get(row.external_ref) : undefined) ?? byUrl.get(row.url);
    keep(row, row.external_ref ?? row.url, 'code_link', ref?.implemented ?? false, ref?.closes ?? false);
  }

  for (const row of await q<{ issue_id: string; project_id: string; external_ref: string }>(
    `select id as issue_id, project_id, external_ref from squareup.issues
      where external_ref = any($1::text[])`, [allRefs])) {
    keep(row, row.external_ref, 'external_ref', byRef.get(row.external_ref)?.implemented ?? false, byRef.get(row.external_ref)?.closes ?? false);
  }

  // Body convention last: one statement per reference, because each carries its
  // own anchored pattern. The issue count here is in the hundreds, so a scan is
  // cheaper than the machinery to avoid one.
  for (const r of refs) {
    for (const row of await q<{ issue_id: string; project_id: string }>(
      `select id as issue_id, project_id from squareup.issues
        where body_markdown ~* $1 order by created_at limit $2`,
      [mirrorBodyPattern(r), MAX_TRANSITIVE_TICKETS])) {
      keep(row, r.ref, 'body_mirror', r.implemented, r.closes);
    }
  }

  return [...found.values()];
}
