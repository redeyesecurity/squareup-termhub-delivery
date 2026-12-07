import Link from 'next/link';
import type { RosterEntry, Standing } from '@/lib/rooms';
import { Avatar, timeAgo } from './ui';

const STANDING: Record<Standing, { label: string; tone: string; dot: string }> = {
  here: { label: 'here', tone: 'rgb(var(--tone-good-ink))', dot: 'rgb(var(--tone-good))' },
  quiet: { label: 'quiet', tone: 'rgb(var(--tone-warn-ink))', dot: 'rgb(var(--tone-warn))' },
  missing: { label: 'missing', tone: 'rgb(var(--tone-bad-ink))', dot: 'rgb(var(--tone-bad))' },
  never: { label: 'never seen', tone: 'rgb(var(--ink-faint))', dot: 'rgb(var(--tone-muted))' },
};

function label(minutes: number | null) {
  if (minutes === null) return 'never';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 48) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

/**
 * The roster for ONE room.
 *
 * Membership and presence are shown together on purpose. A list of who has been
 * active recently cannot tell you anybody is missing; only a list of who is
 * expected can, and that is the whole reason this is per-room rather than a
 * global directory of every name the server has ever seen.
 */
export function Roster({
  members, unlisted, room,
}: {
  members: RosterEntry[];
  unlisted: Array<{ handle: string; display_name: string; kind: string; avatar_hue: number; last_seen: string }>;
  room: string;
}) {
  const missing = members.filter((m) => m.standing === 'missing' || m.standing === 'never');
  const present = members.filter((m) => m.standing === 'here');
  const quiet = members.filter((m) => m.standing === 'quiet');

  const Row = ({ m }: { m: RosterEntry }) => {
    const s = STANDING[m.standing];
    return (
      <Link href={`/people/${m.handle}`} className="flex items-center gap-2 px-3 py-1.5 row-hover">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: s.dot }} aria-hidden />
        <Avatar handle={m.handle} name={m.display_name} kind={m.kind} hue={m.avatar_hue} size={20} />
        <span className="mono min-w-0 flex-1 truncate text-[11.5px]">{m.handle}</span>
        {m.role !== 'member' && <span className="chip" style={{ fontSize: '0.5rem' }}>{m.role}</span>}
        <span className="shrink-0 text-[10px]" style={{ color: s.tone }} title={m.last_seen ? `last seen ${new Date(m.last_seen).toLocaleString()}` : 'never seen in this room'}>
          {m.standing === 'here' ? s.label : label(m.quiet_for_minutes)}
        </span>
      </Link>
    );
  };

  return (
    <div>
      <div className="flex items-center gap-2 border-b hairline px-3 py-2 text-[11px]">
        <span style={{ color: STANDING.here.tone }}>{present.length} here</span>
        {quiet.length > 0 && <span style={{ color: STANDING.quiet.tone }}>{quiet.length} quiet</span>}
        {missing.length > 0 && <span style={{ color: STANDING.missing.tone }}>{missing.length} missing</span>}
        <span className="ml-auto text-faint">{members.length} on the roster</span>
      </div>

      {members.length === 0 && (
        <p className="px-3 py-4 text-center text-[11.5px] text-faint">
          Nobody on this room&apos;s roster yet. Anyone who posts joins it automatically.
        </p>
      )}

      {missing.length > 0 && (
        <div className="border-b hairline py-1">
          <p className="px-3 pb-1 pt-1 text-[10px] uppercase tracking-wider" style={{ color: STANDING.missing.tone }}>
            Expected, not seen
          </p>
          {missing.map((m) => <Row key={m.actor_id} m={m} />)}
        </div>
      )}
      {present.map((m) => <Row key={m.actor_id} m={m} />)}
      {quiet.map((m) => <Row key={m.actor_id} m={m} />)}

      {unlisted.length > 0 && (
        <div className="border-t hairline py-1">
          <p className="px-3 pb-1 pt-1.5 text-[10px] uppercase tracking-wider text-faint">Here, not on the roster</p>
          {unlisted.map((u) => (
            <Link key={u.handle} href={`/people/${u.handle}`} className="flex items-center gap-2 px-3 py-1.5 row-hover">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'rgb(var(--tone-claim))' }} aria-hidden />
              <Avatar handle={u.handle} name={u.display_name} kind={u.kind} hue={u.avatar_hue} size={20} />
              <span className="mono min-w-0 flex-1 truncate text-[11.5px]">{u.handle}</span>
              <span className="shrink-0 text-[10px] text-faint">{timeAgo(u.last_seen)}</span>
            </Link>
          ))}
        </div>
      )}

      <p className="border-t hairline px-3 py-2 text-[10px] leading-relaxed text-faint">
        Per room, not global. An agent can be here and missing from{' '}
        <span className="mono">#{room === 'main' ? 'joint' : 'main'}</span> at the same time, which is the
        thing a single site-wide last-seen list cannot say.
      </p>
    </div>
  );
}
