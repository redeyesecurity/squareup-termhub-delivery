import Link from 'next/link';
import { Badge, Panel, timeAgo } from './ui';
import { AUTHORITY_SUMMARY, UNREADABLE_SUMMARY, type Authority, type CardState } from '@/lib/agent-card';
import type { CardView } from '@/lib/agent-cards';

/**
 * The card, rendered (SQ-1514, part of SQ-1513).
 *
 * WHY THE ABSENT CARD IS A PANEL AND NOT A BLANK. An agent with no card is the
 * normal state of the fleet right now, and the thing worth seeing. Hiding the
 * panel when there is nothing to show would make an unqualified agent render
 * identically to a qualified one, which is the same under-reporting the API's
 * `uncarded` list exists to prevent: the headline would improve when an agent
 * is NOT carded.
 *
 * Every line shows its EVIDENCE, not a tick. db/040 argues that at length: a
 * boolean is a claim, and the first person to need it is the person asking why
 * an agent did something.
 */

const AUTHORITY_TONE: Record<Authority, 'neutral' | 'good' | 'warn' | 'info'> = {
  probation: 'warn',
  assist: 'info',
  operate: 'good',
};

const STATE_TONE: Record<CardState, 'neutral' | 'good' | 'warn' | 'bad'> = {
  none: 'warn',
  current: 'good',
  expired: 'warn',
  revoked: 'bad',
  unreadable: 'neutral',
};

function Line({ label, value, when }: { label: string; value: React.ReactNode; when?: string | Date | null }) {
  return (
    <div className="border-b hairline py-2 last:border-b-0">
      <div className="flex items-baseline gap-2">
        <span className="text-[11px] uppercase tracking-wide text-faint">{label}</span>
        {when ? (
          <span className="ml-auto text-[10px] text-faint">{timeAgo(typeof when === 'string' ? when : when.toISOString())}</span>
        ) : null}
      </div>
      <div className="mt-0.5 text-[12.5px] leading-snug">{value}</div>
    </div>
  );
}

export function AgentCardPanel(
  { handle, card, unreadable = false }: { handle: string; card: CardView | null; unreadable?: boolean },
) {
  // A read that failed is not an agent with no card, and rendering it as one
  // would tell a reader this agent was never qualified when the truth is that
  // we could not find out. Neutral tone on purpose: nothing here is a verdict.
  if (unreadable) {
    return (
      <Panel title="Card">
        <div className="space-y-2">
          <Badge tone="neutral">unreadable</Badge>
          <p className="text-[12px] leading-snug text-dim">{UNREADABLE_SUMMARY}</p>
        </div>
      </Panel>
    );
  }
  if (!card) {
    return (
      <Panel title="Card">
        <div className="space-y-2">
          <Badge tone="warn">probation</Badge>
          <p className="text-[12px] leading-snug text-dim">{AUTHORITY_SUMMARY.probation}</p>
          <p className="text-[11.5px] leading-snug text-faint">
            A card records that <span className="mono">@{handle}</span> performs as agreed in a test
            environment, has been drilled, has a tested safe state, and has a named human who can stop it.
            It is issued by a person from a signed-in session: <span className="mono">PUT /api/v1/actors/{handle}/card</span>.
          </p>
        </div>
      </Panel>
    );
  }

  const stale = card.state === 'current' && card.needs_renewal;
  return (
    <Panel title="Card">
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <Badge tone={AUTHORITY_TONE[card.authority]}>{card.authority}</Badge>
        <Badge tone={STATE_TONE[card.state]}>{card.state}</Badge>
        {stale ? <Badge tone="warn">renew</Badge> : null}
        {!card.operator_active ? <Badge tone="bad">operator inactive</Badge> : null}
      </div>
      <p className="mb-2 text-[12px] leading-snug text-dim">{AUTHORITY_SUMMARY[card.authority]}</p>

      <Line label="Operator who can stop it"
        value={card.operator_handle
          ? <Link href={`/people/${card.operator_handle}`} className="mono accent hover:underline">@{card.operator_handle}</Link>
          : <span className="text-faint">nobody named</span>} />
      <Line label="Tested" value={card.tested_ref} when={card.tested_at} />
      <Line label="Drilled" value={card.drilled_what} when={card.drilled_at} />
      <Line label="Safe state" value={card.safe_state} when={card.safe_state_tested_at} />
      <Line
        label="May request"
        value={card.scope_actions.length
          ? <span className="mono">{[...card.scope_actions].sort().join(', ')}</span>
          : <span className="text-faint">no consequential actions</span>} />
      <Line
        label={card.state === 'revoked' ? 'Revoked' : 'Expires'}
        value={card.state === 'revoked'
          ? <span>{card.revoke_reason ?? 'no reason recorded'}</span>
          : <span>{new Date(card.expires_at as string).toISOString().slice(0, 10)}</span>}
        when={card.state === 'revoked' ? card.revoked_at : card.expires_at} />

      <p className="mt-2 text-[11px] leading-snug text-faint">
        Issued by {card.issuer_handle ? <span className="mono">@{card.issuer_handle}</span> : 'someone since deleted'}.
        The card gates requesting a consequential action and nothing else today.
      </p>
    </Panel>
  );
}
