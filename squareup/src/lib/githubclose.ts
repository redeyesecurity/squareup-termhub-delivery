import { q, q1 } from './db';
import { logEvent } from './model';

/**
 * Closing a ticket here closes the GitHub issues it was tracked in.
 *
 * The sync was one-way: GitHub told SquareUP (a merged PR advanced a ticket),
 * SquareUP never told GitHub. So the board and the repo drifted, and the drift
 * only showed up when somebody swept by hand. Eight done tickets were sitting
 * on open GitHub issues when this was written.
 *
 * Only `kind = 'issue'` links are touched. Closing a pull request from here
 * would throw away an unmerged branch, which is never what finishing a ticket
 * means.
 *
 * Best-effort by design: a failure to reach GitHub must not fail the write that
 * closed the ticket. Every outcome is recorded as an event so a silent no-op is
 * still visible on the timeline.
 */

const API = 'https://api.github.com';

function parse(url: string): { repo: string; number: string } | null {
  try {
    const u = new URL(url);
    if (u.hostname !== 'github.com') return null;
    const p = u.pathname.split('/').filter(Boolean);
    if (p.length < 4 || p[2] !== 'issues') return null;
    if (!/^\d+$/.test(p[3])) return null;
    return { repo: `${p[0]}/${p[1]}`, number: p[3] };
  } catch {
    return null;
  }
}

export async function closeLinkedGitHubIssues(issueId: string, opts: { by?: string } = {}) {
  const token = process.env.SQUAREUP_GITHUB_TOKEN;
  const issue = await q1<{ key: string; project_id: string }>(
    `select key, project_id from squareup.issues where id = $1`, [issueId]);
  if (!issue) return;

  const links = await q<{ url: string }>(
    `select url from squareup.code_links
      where issue_id = $1 and kind = 'issue' and provider = 'github'
        and coalesce(state, 'open') <> 'closed'`, [issueId]);
  const targets = links.map((l) => parse(l.url)).filter((t): t is { repo: string; number: string } => Boolean(t));
  if (!targets.length) return;

  if (!token) {
    // Say so on the timeline rather than appearing to have done it. Without
    // this the feature looks configured and silently is not.
    await logEvent({
      issue_id: issueId, project_id: issue.project_id, kind: 'vcs.close_skipped',
      payload: { reason: 'SQUAREUP_GITHUB_TOKEN is not set', would_have_closed: targets.map((t) => `${t.repo}#${t.number}`) },
    }).catch(() => {});
    return;
  }

  for (const t of targets) {
    try {
      const res = await fetch(`${API}/repos/${t.repo}/issues/${t.number}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'user-agent': 'squareup',
        },
        body: JSON.stringify({ state: 'closed', state_reason: 'completed' }),
      });
      const ok = res.ok;
      if (ok) {
        await q(`update squareup.code_links set state = 'closed' where issue_id = $1 and url like $2`,
          [issueId, `%github.com/${t.repo}/issues/${t.number}`]).catch(() => {});
        // A closed issue with no explanation is worse than an open one.
        await fetch(`${API}/repos/${t.repo}/issues/${t.number}/comments`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/vnd.github+json',
            'content-type': 'application/json',
            'user-agent': 'squareup',
          },
          body: JSON.stringify({
            body: `Closed from SquareUP: [${issue.key}](${(process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '')}/t/${issue.key}) moved to done${opts.by ? ` by \`${opts.by}\`` : ''}.`,
          }),
        }).catch(() => {});
      }
      await logEvent({
        issue_id: issueId, project_id: issue.project_id,
        kind: ok ? 'vcs.closed' : 'vcs.close_failed',
        to_value: `https://github.com/${t.repo}/issues/${t.number}`,
        payload: ok ? { by: opts.by ?? null } : { status: res.status },
      }).catch(() => {});
    } catch (e) {
      await logEvent({
        issue_id: issueId, project_id: issue.project_id, kind: 'vcs.close_failed',
        to_value: `https://github.com/${t.repo}/issues/${t.number}`,
        payload: { error: String(e).slice(0, 200) },
      }).catch(() => {});
    }
  }
}
