import { q, q1 } from '@/lib/db';
import { projectRoom } from '@/lib/rooms';

/**
 * The board answers back (#56).
 *
 * When a PERSON comments on, moves, assigns, or hands off an issue that
 * agents care about (held by an agent, or on the fleet or humans team), one
 * line goes into the issue's room as that person, addressed to the room with
 * `@fleet`, never to a single agent (Matt, 2026-08-27: "don't mention the
 * agent, just mention the room"). Whoever is free reacts. Handing an issue to
 * the fleet says `@fleet <key> up for grabs`; handing it to a person says
 * `@human <key> needs a person`. Agent-authored events never echo, so the
 * board does not narrate itself into chat.
 *
 * Room: the one that stands for the project (chat_rooms.project_id), else
 * #main. An echo must never break the write it follows, so it swallows its
 * own failures and reports null.
 */
export type EchoKind = 'comment' | 'transition' | 'assign' | 'team';

export interface EchoInput {
  issueId: string;
  actorId: string;
  kind: EchoKind;
  from?: string | null;
  to?: string | null;
  excerpt?: string | null;
}

export async function echoHumanReply(input: EchoInput): Promise<{ room: string; id: number; mentions: string[] } | null> {
  try {
    const actor = await q1<{ kind: string; handle: string }>(
      `select kind, handle from squareup.actors where id = $1`, [input.actorId]);
    if (!actor || actor.kind !== 'human') return null;

    const issue = await q1<{
      id: string; key: string; title: string; project_id: string; claim_actor_id: string | null; assignee_id: string | null; team_key: string | null;
    }>(`select i.id, i.key, i.title, i.project_id, i.claim_actor_id, i.assignee_id, t.key as team_key
          from squareup.issues i left join squareup.teams t on t.id = i.team_id where i.id = $1`, [input.issueId]);
    if (!issue) return null;

    const team = (issue.team_key ?? '').toLowerCase();
    const handedTo = input.kind === 'team' ? (input.to ?? '').toLowerCase() : '';
    if (input.kind === 'team' && handedTo !== 'fleet' && handedTo !== 'humans') return null;

    // Does anyone on the agent side care? Held by an agent, or in a pool.
    const held = [issue.claim_actor_id, issue.assignee_id].filter((v): v is string => Boolean(v));
    const heldByAgent = held.length
      ? Boolean(await q1(`select 1 from squareup.actors where kind = 'agent' and active and id = any($1::uuid[])`, [held]))
      : false;
    if (!heldByAgent && team !== 'fleet' && team !== 'humans' && input.kind !== 'team') return null;

    const room = await projectRoom(issue.project_id);
    if (!room) return null;

    // Written as the instruction it is. A person typing on the board is
    // throwing the work back over the fence; the line has to say what to do,
    // or the room treats it as chatter (Matt, 2026-08-27).
    const address = input.kind === 'team' && handedTo === 'humans' ? '@human' : '@fleet';
    const who = actor.handle;
    const clip = (s: string) => { const v = s.replace(/\s+/g, ' ').trim(); return v.length > 240 ? `${v.slice(0, 240)}...` : v; };
    const pooled = team === 'fleet';
    const askedHumans = team === 'humans';
    let body: string;
    if (input.kind === 'team') {
      body = handedTo === 'fleet'
        ? `@fleet ${issue.key} is up for grabs: ${clip(issue.title)}. Claim it and act.`
        : `@human ${issue.key} needs a person: ${clip(issue.title)}`;
    } else if (input.kind === 'comment') {
      const said = `"${clip(input.excerpt ?? '')}"`;
      body = pooled
        ? `@fleet ${issue.key} ${who} says: ${said}. It is up for grabs: claim it and act.`
        : askedHumans
          ? `@fleet ${issue.key} ${who} answered: ${said}. Take it back and continue.`
          : `@fleet ${issue.key} ${who} says to whoever holds it: ${said}. Act on it.`;
    } else if (input.kind === 'transition') {
      body = `@fleet ${issue.key} ${who} moved it ${input.from ?? '?'} -> ${input.to ?? '?'}. Act on it.`;
    } else {
      body = `@fleet ${issue.key} ${who} assigned it to ${input.to ?? '?'}.`;
    }
    const mentions = [address.slice(1)];

    const msg = await q1<{ id: number }>(
      `insert into squareup.chat_messages (room_id, author_id, body_markdown, issue_id, mentions)
       values ($1,$2,$3,$4,$5) returning id`,
      [room.id, input.actorId, body, issue.id, mentions]);
    return msg ? { room: room.key, id: Number(msg.id), mentions } : null;
  } catch {
    return null;
  }
}

/** `@fleet` or `@human` written in a comment hands the issue to that team (#58). */
export function handOffFromComment(md: string): 'fleet' | 'humans' | null {
  if (/(^|\s)@fleet\b/i.test(md)) return 'fleet';
  if (/(^|\s)@humans?\b/i.test(md)) return 'humans';
  return null;
}

/**
 * A person answering on a `team = humans` issue hands it back to the fleet.
 *
 * The echo for this case has always read "<who> answered: ... Take it back and
 * continue", and nothing took it back. The tag stayed set, so the ticket stayed
 * in the human queue after the human was done with it, and clearing it was a
 * manual step in Matt's morning routine: "review all of those things assigned
 * to humans to kick them back to agents via comments and then removing the
 * assigned to humans tag". The comment is the kick. This is the removal, so the
 * sentence the room already prints becomes true.
 *
 * Deliberately a rule and not a judgement (Matt: "not ai, purely python"). The
 * opt-out is the one that already exists and reads naturally: write `@human` or
 * `@humans` in the reply and #58's explicit hand-off keeps it where it is,
 * which is what you want when the answer is itself a question back.
 */
export function handBackAfterHumanAnswer(
  actorKind: string,
  teamKey: string | null,
  md: string
): 'fleet' | null {
  if (actorKind !== 'human') return null;
  if ((teamKey ?? '').toLowerCase() !== 'humans') return null;
  if (handOffFromComment(md)) return null; // an explicit hand-off wins
  return 'fleet';
}
