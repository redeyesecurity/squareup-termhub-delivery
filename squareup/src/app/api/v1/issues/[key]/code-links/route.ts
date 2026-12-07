import { body, enumRefusal, fail, guard, invalidField, isResponse, issueContext, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { logEvent } from '@/lib/model';
import { CODE_LINK_KINDS, CODE_LINK_PROVIDERS, CODE_LINK_STATES } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A URL is the minimum, so every VCS works on day one. Adding provider +
 * external_ref is what lets the webhook receiver find this row later and sync
 * state back. That is where VCS-agnostic pays.
 */
function detect(url: string): { provider: string; kind: string; external_ref: string | null } {
  try {
    const u = new URL(url);
    const gh = u.hostname === 'github.com' || u.hostname.endsWith('.github.com');
    const provider = gh ? 'github' : u.hostname.includes('forgejo') || u.hostname.includes('codeberg') ? 'forgejo'
      : u.hostname.includes('gitlab') ? 'gitlab' : 'other';
    const seg = u.pathname.split('/').filter(Boolean);
    const kind = seg.includes('pull') || seg.includes('pulls') || seg.includes('merge_requests') ? 'pr'
      : seg.includes('commit') || seg.includes('commits') ? 'commit'
      : seg.includes('issues') ? 'issue'
      : seg.includes('tree') || seg.includes('branch') ? 'branch' : 'other';
    const external_ref = seg.length >= 4 ? `${seg[0]}/${seg[1]}#${seg[3]}` : null;
    return { provider, kind, external_ref };
  } catch {
    return { provider: 'other', kind: 'other', external_ref: null };
  }
}

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  // Through issueContext, so a moved issue's old key keeps answering here (#287).
  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  const links = await q(
    `select cl.* from squareup.code_links cl where cl.issue_id = $1 order by cl.created_at`, [issue.id]);
  return json({ code_links: links });
}

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const input = await body<{ url?: string; kind?: string; provider?: string; external_ref?: string; title?: string; state?: string }>(req);
  if (!input.url) return fail(400, 'invalid_request', '`url` is required.');
  // Every field here lands in a `text` column, and `body<T>()` casts rather
  // than checks (#10). This one fails more quietly than the enum above rather
  // than louder: measured, `{"url": ["https://..."]}` returned 201 and stored
  // the Postgres array literal `{"https://..."}` as the URL, so the link is
  // saved, listed, and points nowhere. Refuse it by name instead.
  for (const field of ['url', 'external_ref', 'title'] as const) {
    const value = input[field];
    if (value !== undefined && value !== null && typeof value !== 'string') return invalidField(field, 'a string');
  }

  // `kind`, `provider` and `state` are constrained sets in the database, and
  // until SQ-439 a value outside one went to the INSERT and came back as a
  // CHECK violation this handler did not catch: 500, zero-length body, no hint
  // that the enum was the problem. `pull_request` is the obvious spelling of
  // `pr` and it was the one that did it. Same defect and same fix as SQ-250 on
  // `type` and `priority`, so it is the same message.
  for (const [field, value, allowed] of [
    ['kind', input.kind, CODE_LINK_KINDS],
    ['provider', input.provider, CODE_LINK_PROVIDERS],
    ['state', input.state, CODE_LINK_STATES],
  ] as const) {
    const refusal = enumRefusal(field, value, allowed);
    if (refusal) return refusal;
  }

  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);

  const auto = detect(input.url);
  const link = await q1(
    `insert into squareup.code_links (issue_id, url, kind, provider, external_ref, title, state, created_by)
     values ($1,$2,$3,$4,$5,$6,coalesce($7,'unknown'),$8)
     on conflict (issue_id, url) do update
       set kind = excluded.kind, provider = excluded.provider,
           external_ref = excluded.external_ref, title = coalesce(excluded.title, squareup.code_links.title)
     returning *`,
    [issue.id, input.url, input.kind ?? auto.kind, input.provider ?? auto.provider,
     input.external_ref ?? auto.external_ref, input.title ?? null, input.state ?? null, ctx.actor.id]);
  await logEvent({
    issue_id: issue.id, project_id: issue.project_id, actor_id: ctx.actor.id,
    kind: 'issue.code_linked', to_value: input.url,
  });
  return json({ code_link: link }, 201);
}
