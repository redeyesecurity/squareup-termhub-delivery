import { body, fail, guard, isResponse, issueContext, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { logEvent } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TYPES = ['blocks', 'relates', 'duplicates', 'causes'] as const;

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  // Through issueContext, so a moved issue's old key keeps answering here
  // instead of 404ing the day it moves (#287, same fallthrough #285 gave
  // GET/PATCH on the issue itself).
  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  const links = await q(
    `select l.id, l.type,
            case when l.from_id = $1 then 'outward' else 'inward' end as direction,
            o.key, o.title, o.type as issue_type, s.name as status_name, s.category as status_category
       from squareup.issue_links l
       join squareup.issues o on o.id = case when l.from_id = $1 then l.to_id else l.from_id end
       join squareup.statuses s on s.id = o.status_id
      where l.from_id = $1 or l.to_id = $1`, [issue.id]);
  return json({ links });
}

/**
 * `blocks` is stored one way and read both ways, so "what is blocking me" and
 * "what am I blocking" are the same row. That is what makes blocked_on
 * machine-readable instead of prose in a comment.
 */
export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const { type, target, direction } = await body<{ type?: string; target?: string; direction?: 'inward' | 'outward' }>(req);
  if (!type || !TYPES.includes(type as never)) return fail(400, 'invalid_request', `\`type\` must be one of ${TYPES.join(', ')}.`);
  if (!target) return fail(400, 'invalid_request', '`target` issue key is required.');

  const [self, other] = await Promise.all([issueContext(key), issueContext(target)]);
  if (!self) return fail(404, 'issue_not_found', `No issue ${key}`);
  if (!other) return fail(404, 'issue_not_found', `No issue ${target}`);
  if (self.id === other.id) return fail(400, 'invalid_request', 'An issue cannot link to itself.');

  const [from, to] = direction === 'inward' ? [other.id, self.id] : [self.id, other.id];
  const link = await q1(
    `insert into squareup.issue_links (from_id, to_id, type, created_by) values ($1,$2,$3,$4)
     on conflict (from_id, to_id, type) do update set type = excluded.type returning *`,
    [from, to, type, ctx.actor.id]);
  await logEvent({
    issue_id: self.id, project_id: self.project_id, actor_id: ctx.actor.id,
    kind: 'issue.linked', field: type, to_value: target,
  });
  return json({ link }, 201);
}

export async function DELETE(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  await params;
  const id = new URL(req.url).searchParams.get('id');
  if (!id) return fail(400, 'invalid_request', '`id` query parameter is required.');
  const rows = await q(`delete from squareup.issue_links where id = $1 returning id`, [id]);
  return rows.length ? json({ deleted: id }) : fail(404, 'link_not_found', 'No such link.');
}
