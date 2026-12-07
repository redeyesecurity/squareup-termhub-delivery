'use client';

import { useMemo, useState } from 'react';
import { CaseActions, type ActionView } from './CaseActions';
import { SegmentedControl } from './ui';

/**
 * The on-call approvals queue (UI v2): filter the pending consequential actions
 * by kind, then approve or deny inline. A 24x7 operator triages by the kind of
 * action first (all the host isolations, say), which is why the filter leads.
 */

const KIND_FILTERS: Array<{ value: string; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'isolate_host', label: 'Isolate' },
  { value: 'block_account', label: 'Block' },
  { value: 'close_case', label: 'Close case' },
  { value: 'run_playbook', label: 'Playbook' },
];

export function ApprovalsQueue({ pending, me }: { pending: ActionView[]; me: { handle: string; kind: string } }) {
  const [kind, setKind] = useState<string>('all');
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: pending.length };
    for (const a of pending) c[a.action_kind] = (c[a.action_kind] ?? 0) + 1;
    return c;
  }, [pending]);
  const filtered = useMemo(() => (kind === 'all' ? pending : pending.filter((a) => a.action_kind === kind)), [pending, kind]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SegmentedControl
          value={kind}
          onChange={setKind}
          options={KIND_FILTERS.map((f) => ({
            value: f.value,
            label: <span className="flex items-center gap-1.5">{f.label}{counts[f.value] ? <span className="text-[10px] text-faint">{counts[f.value]}</span> : null}</span>,
          }))}
        />
        <span className="ml-auto text-[11px] text-faint">{filtered.length} shown, oldest first</span>
      </div>
      {/* Keyed on the filter so the inline decide-state resets cleanly per view. */}
      <CaseActions key={kind} initial={filtered} me={me} showCase />
    </div>
  );
}
