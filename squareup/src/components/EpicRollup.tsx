import { ProgressBar } from '@/components/ui';
import { WorkflowBar } from '@/components/WorkflowBar';
import { epicRollup, type RollupChild } from '@/lib/epic-rollup';

/**
 * The compact rollup for an epic's children (issue #225): a done/total meter, a
 * points and blocked readout, and the same status-breakdown bar the dashboard
 * uses, at a smaller size. It sits above the children list and answers "where
 * does this epic stand" at a glance; the burndown beside it answers "in time".
 *
 * Reuses `ProgressBar` and `WorkflowBar` unchanged, so the visual language, the
 * validated colourblind-safe ramp and the hover titles are the dashboard's. No
 * new palette, no client code, nothing that carries meaning in colour alone:
 * every figure is written in text as well.
 */
export function EpicRollup({ children }: { children: readonly RollupChild[] }) {
  const r = epicRollup(children);
  if (r.total === 0) return null;
  const pct = Math.round((r.done / r.total) * 100);

  return (
    <div className="mb-4 space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[12px] text-dim">
          {r.done} of {r.total} done
          <span className="text-faint"> ({pct}%)</span>
        </span>
        <span className="text-[12px] text-dim">
          {r.hasPoints ? (
            <span title="Story points on children that are done, over the total pointed">
              {r.donePoints} / {r.totalPoints} pts
            </span>
          ) : null}
          {r.blocked > 0 ? (
            <span className="ml-2 chip" title={`${r.blocked} child ${r.blocked === 1 ? 'issue is' : 'issues are'} blocked`}>
              {r.blocked} blocked
            </span>
          ) : null}
        </span>
      </div>

      <ProgressBar value={r.done} total={r.total} />

      <WorkflowBar slices={r.slices} />
    </div>
  );
}
