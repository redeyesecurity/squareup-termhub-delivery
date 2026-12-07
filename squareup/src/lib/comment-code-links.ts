import { q } from '@/lib/db';
import { logEvent } from '@/lib/model';
import { extractRefs } from '@/lib/vcs-refs';

/**
 * extractRefs resolves a bare `#N` and a single-token `repo#N` against the
 * text's OWN repo. A comment has no own repo, so those forms name no owner and
 * linking them would be a guess (SQ-875: a passing mention is not a link).
 * Passing this as the "own repo" makes exactly those forms carry it, so they
 * are identifiable and dropped, leaving only `owner/repo#N`, which names its
 * repo outright.
 */
const NO_REPO = '__sq_no_repo__';

/**
 * A full github.com (or an enterprise-host) issue/PR/commit URL, the most
 * explicit reference an agent can paste into a note. extractRefs does not read
 * these (it parses prose `#N` forms, not `/pull/N` paths), so they are matched
 * here and their owner/repo/number taken from the path.
 */
const GH_URL = /\bhttps?:\/\/(?:[\w.-]+\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues|commit)\/(\w+)/gi;

interface Ref { url: string; external_ref: string; kind: string }

function fromUrl(m: RegExpMatchArray): Ref {
  const [url, owner, repo, seg, num] = m;
  const kind = seg === 'pull' ? 'pr' : seg === 'commit' ? 'commit' : 'issue';
  const sep = seg === 'commit' ? '@' : '#';
  return { url, external_ref: `${owner}/${repo}${sep}${num}`, kind };
}

/**
 * Materialize the EXPLICIT GitHub references a comment names as code_links, so a
 * progress note that points at the actual change (a github URL, or `part of
 * redeyesecurity/caver-go#3647`) surfaces in the ticket's development panel
 * instead of living only as prose (Matt, 2026-09-18: the linkage "just makes a
 * comment of the code").
 *
 * Deliberately narrow, to honor SQ-875: only a full github URL or an
 * `owner/repo#N` reference, never a bare `#N` or a single-token `repo#N`, which
 * name no owner in a comment. No ticket is transitioned: a comment records
 * work, it does not gate or close it, so nothing here reads a closing keyword.
 *
 * Idempotent: a reference already linked to the issue (under any URL spelling)
 * is skipped, and the insert is a no-op on the existing (issue_id, url) row.
 * Best-effort by contract; the caller runs it detached from the comment write.
 *
 * @returns the external_refs newly linked, for the response payload.
 */
export async function materializeCommentLinks(
  issueId: string,
  projectId: string,
  md: string,
  actorId: string,
): Promise<string[]> {
  if (!md) return [];

  // URL form first: it is the most precise, and it wins if the same reference
  // also appears in `owner/repo#N` prose (whose issueUrl is only the /issues/N
  // spelling, which for a PR is a redirect rather than the canonical link).
  const refs = new Map<string, Ref>();
  for (const m of md.matchAll(GH_URL)) {
    const r = fromUrl(m);
    refs.set(r.external_ref, r);
  }
  for (const r of extractRefs(md, `${NO_REPO}/x`)) {
    if (r.repoFullName.startsWith(`${NO_REPO}/`)) continue; // bare / single-token: no owner named
    if (!refs.has(r.ref)) refs.set(r.ref, { url: r.issueUrl, external_ref: r.ref, kind: 'issue' });
  }
  if (refs.size === 0) return [];

  const added: string[] = [];
  for (const r of refs.values()) {
    const already = await q(
      `select 1 from squareup.code_links where issue_id = $1 and external_ref = $2 limit 1`,
      [issueId, r.external_ref]);
    if (already.length) continue;
    const row = await q(
      `insert into squareup.code_links (issue_id, url, kind, provider, external_ref, state, created_by)
       values ($1,$2,$3,'github',$4,'unknown',$5)
       on conflict (issue_id, url) do nothing
       returning id`,
      [issueId, r.url, r.kind, r.external_ref, actorId]);
    if (!row.length) continue;
    added.push(r.external_ref);
    await logEvent({
      issue_id: issueId, project_id: projectId, actor_id: actorId,
      kind: 'issue.code_linked', to_value: r.url,
    }).catch(() => {});
  }
  return added;
}
