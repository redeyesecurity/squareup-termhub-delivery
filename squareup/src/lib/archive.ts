import { q, q1, tx } from './db';
import { HttpError } from './model';
import { readFloor } from './rooms';
import type { Scope } from './access';

/**
 * Archive a chat room into an issue (#28).
 *
 * The transcript the archiver gets is the transcript the archiver could read:
 * their own floor applies, so somebody who joined a room yesterday cannot
 * export what came before by archiving it. That is the same rule as every other
 * read, applied to the one read that produces a durable copy.
 */

const BODY_CAP = 60_000;          // chars of markdown in the issue body
const ATTACHMENT_CAP = 5 * 1024 * 1024; // the same 5 MB rule as any attachment

interface Line {
  id: string; created_at: string; body_markdown: string;
  handle: string | null; display_name: string | null; actor_kind: string | null;
  issue_key: string | null; meta: Record<string, unknown> | null;
}

const ISSUE_REF = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;

export async function archiveRoom(opts: {
  roomKey: string; projectKey: string; actorId: string; scope: Scope; title?: string | null;
}) {
  const room = await q1<{ id: string; key: string; topic: string | null; archived_at: string | null }>(
    `select id, key, topic, archived_at from squareup.chat_rooms where lower(key) = lower($1)`, [opts.roomKey]);
  if (!room) throw new HttpError(404, 'room_not_found', `No room ${opts.roomKey}`);
  if (room.archived_at) throw new HttpError(409, 'already_archived', `#${room.key} is already archived.`);

  const project = await q1<{ id: string; key: string }>(
    `select id, key from squareup.projects where upper(key) = upper($1)`, [opts.projectKey]);
  if (!project) throw new HttpError(404, 'project_not_found', `No project ${opts.projectKey}`);

  const floor = readFloor(opts.scope, room.id);
  if (floor === Number.MAX_SAFE_INTEGER) throw new HttpError(404, 'room_not_found', `No room ${opts.roomKey}`);

  const lines = await q<Line>(
    `select m.id::text, m.created_at, m.body_markdown, m.meta,
            coalesce(a.handle, m.author_label, 'archive') as handle, coalesce(a.display_name, m.author_label, 'archive') as display_name, coalesce(a.kind, 'agent') as actor_kind, i.key as issue_key
       from squareup.chat_messages m
       left join squareup.actors a on a.id = m.author_id
       left join squareup.issues i on i.id = m.issue_id
      where m.room_id = $1 and m.id > $2
      order by m.id`, [room.id, floor ?? 0]);

  // Every ticket the room ever mentioned, so the archive links to the work.
  const referenced = new Set<string>();
  for (const l of lines) {
    if (l.issue_key) referenced.add(l.issue_key.toUpperCase());
    for (const m of l.body_markdown.matchAll(ISSUE_REF)) referenced.add(m[1]);
  }

  const first = lines[0]?.created_at ?? null;
  const last = lines[lines.length - 1]?.created_at ?? null;
  const authors = new Map<string, number>();
  for (const l of lines) authors.set(l.handle ?? 'unknown', (authors.get(l.handle ?? 'unknown') ?? 0) + 1);

  // The body: a header, then the transcript, cut at the cap with a pointer to
  // the attachment that has all of it.
  const header = [
    `# Archive of #${room.key}`,
    '',
    room.topic ? `> ${room.topic}` : null,
    room.topic ? '' : null,
    `**${lines.length} messages** from ${fmt(first)} to ${fmt(last)}, ${authors.size} participants.`,
    floor ? `Exported from message ${floor} onward, which is where the archiver's own access began.` : null,
    referenced.size ? `Tickets referenced: ${[...referenced].sort().map((k) => k).join(', ')}` : 'No tickets referenced.',
    '',
    '| participant | messages |',
    '|---|---:|',
    ...[...authors.entries()].sort((a, b) => b[1] - a[1]).map(([h, n]) => `| ${h} | ${n} |`),
    '',
    'The complete transcript is attached as JSONL. Below is the same transcript as text, cut at the body limit if the room was long.',
    '',
    '---',
    '',
  ].filter((x) => x !== null).join('\n');

  let transcript = '';
  let truncatedAt: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const line = `**${l.handle ?? 'unknown'}** ${fmt(l.created_at)}\n${l.body_markdown.trim()}\n\n`;
    if (header.length + transcript.length + line.length > BODY_CAP) { truncatedAt = i; break; }
    transcript += line;
  }
  if (truncatedAt !== null) {
    transcript += `\n---\n\n*${lines.length - truncatedAt} more messages in the attached JSONL.*\n`;
  }

  const jsonl = lines.map((l) => JSON.stringify({
    id: Number(l.id), at: l.created_at, from: l.handle, kind: l.actor_kind,
    text: l.body_markdown, issue: l.issue_key, meta: l.meta,
  })).join('\n') + '\n';
  const jsonlBytes = Buffer.from(jsonl, 'utf8');
  if (jsonlBytes.length > ATTACHMENT_CAP) {
    throw new HttpError(413, 'archive_too_large',
      `The transcript is ${(jsonlBytes.length / 1048576).toFixed(1)} MB and SquareUP caps attachments at 5 MB. Export it elsewhere and link it; archiving is not a way around the document-store rule.`);
  }

  return tx(async (c) => {
    const num = (await c.q1<{ next_number: number }>(
      `update squareup.projects set next_number = next_number + 1 where id = $1 returning next_number`, [project.id]))!.next_number - 1;
    const status = await c.q1<{ id: string }>(
      `select id from squareup.statuses where project_id = $1 and category = 'done' order by position limit 1`, [project.id])
      ?? await c.q1<{ id: string }>(`select id from squareup.statuses where project_id = $1 order by position limit 1`, [project.id]);
    const key = `${project.key}-${num}`;
    const issue = (await c.q1<{ id: string }>(
      `insert into squareup.issues (project_id, number, key, type, title, body_markdown, status_id, priority, reporter_id, resolved_at, rank)
       values ($1,$2,$3,'task',$4,$5,$6,'low',$7, now(), 0) returning id`,
      [project.id, num, key, opts.title ?? `Archive: #${room.key}`, header + transcript, status!.id, opts.actorId]))!;

    await c.q(
      `insert into squareup.attachments (issue_id, filename, content_type, size_bytes, data, uploaded_by)
       values ($1,$2,'application/x-ndjson',$3,$4,$5)`,
      [issue.id, `${room.key}-archive.jsonl`, jsonlBytes.length, jsonlBytes, opts.actorId]);

    for (const refKey of referenced) {
      const target = await c.q1<{ id: string }>(`select id from squareup.issues where upper(key) = upper($1)`, [refKey]);
      if (target && target.id !== issue.id) {
        await c.q(`insert into squareup.issue_links (from_id, to_id, type, created_by) values ($1,$2,'relates',$3) on conflict do nothing`,
          [issue.id, target.id, opts.actorId]);
      }
    }

    await c.q(
      `update squareup.chat_rooms set archived_at = now(), archived_by = $2, archive_issue_id = $3 where id = $1`,
      [room.id, opts.actorId, issue.id]);
    await c.q(
      `insert into squareup.events (issue_id, project_id, actor_id, kind, to_value, payload)
       values ($1,$2,$3,'chat.room_archived',$4, jsonb_build_object('messages', $5::int, 'referenced', $6::int))`,
      [issue.id, project.id, opts.actorId, room.key, lines.length, referenced.size]);

    return { issueKey: key, messages: lines.length, referenced: referenced.size, truncated: truncatedAt !== null, bytes: jsonlBytes.length };
  });
}

function fmt(iso: string | null) {
  if (!iso) return '?';
  const d = new Date(iso);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}Z`;
}
