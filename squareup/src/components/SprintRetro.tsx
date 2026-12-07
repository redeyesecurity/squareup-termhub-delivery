import { writeSprintRetroAction } from '@/app/actions';
import { Markdown, Panel, timeAgo } from '@/components/ui';
import { RETRO_PROMPT, hasRetro, type RetroStats } from '@/lib/sprint-retro';
import type { SprintState } from '@/lib/types';

/**
 * A sprint's retrospective: the derived numbers and the written half (#124).
 *
 * Both live on the sprint, which is the whole point. Reviewing a past sprint is
 * opening that sprint, not finding the wiki page somebody wrote about it.
 */

const NUM = 'display text-xl leading-none';

function Figure({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: string; tone?: string }) {
  return (
    <div className="glass rounded-xl px-3 py-2.5">
      <p className="eyebrow mb-1" style={{ fontSize: '0.625rem' }}>{label}</p>
      <p className={NUM} style={{ color: tone }}>{value}</p>
      {sub && <p className="mt-1 text-[10px] text-faint">{sub}</p>}
    </div>
  );
}

const points = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/**
 * The numbers, laid out in the order a retro is read: what was taken on, what
 * came in afterwards, what finished, what did not and where it went.
 *
 * `source` is shown rather than hidden. `stored` is the snapshot taken as the
 * sprint completed, before its unfinished work was moved out. `live` is
 * computed from the board as it stands, which is what a running sprint has and
 * what a sprint completed before this shipped falls back to.
 */
export function RetroStatsPanel({
  stats, source, state,
}: { stats: RetroStats; source: 'stored' | 'live'; state: SprintState }) {
  const running = state === 'active';
  const unfinishedLabel = running ? 'Open' : 'Carried over';

  if (stats.total.items === 0) {
    return (
      <Panel title="Sprint numbers">
        <p className="text-[13px] text-dim">This sprint held no items, so there is nothing to count.</p>
      </Panel>
    );
  }

  return (
    <Panel
      title="Sprint numbers"
      action={
        <span className="text-[10px] text-faint">
          {source === 'stored' ? 'snapshot taken at completion' : 'computed from the board now'}
        </span>
      }
    >
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Figure
          label="Committed"
          value={`${stats.committed.items}`}
          sub={`${points(stats.committed.points)} points at the start`}
        />
        <Figure
          label="Added later"
          value={`${stats.added.items}`}
          sub={`${points(stats.added.points)} points pulled in`}
        />
        <Figure
          label="Completed"
          value={`${stats.completed.items} of ${stats.total.items}`}
          sub={stats.completionRate === null ? 'no items' : `${stats.completionRate} percent of items`}
          tone="rgb(var(--tone-good))"
        />
        <Figure
          label="Velocity"
          value={points(stats.velocity)}
          sub={`points of ${points(stats.total.points)}`}
        />
      </div>

      <div className="mt-3 space-y-1.5 text-[12px] text-dim">
        <p>
          <span className="text-faint">{unfinishedLabel}: </span>
          {stats.carried.items === 0
            ? running ? 'nothing open' : 'nothing, the sprint finished everything it held'
            : `${stats.carried.items} ${stats.carried.items === 1 ? 'item' : 'items'}, ${points(stats.carried.points)} points`}
          {stats.carried.destinations.length > 0 && (
            <span className="text-faint">
              {' to '}
              {stats.carried.destinations
                .map((d) => `${d.to ?? 'the backlog'} (${d.items})`)
                .join(', ')}
            </span>
          )}
        </p>
        {stats.unpointed.items > 0 && (
          <p>
            <span className="text-faint">Unestimated: </span>
            {stats.unpointed.items} {stats.unpointed.items === 1 ? 'item' : 'items'} carry no points,
            {' '}{stats.unpointed.completed} of them completed. Velocity does not count them.
          </p>
        )}
      </div>

      {(stats.churn.length > 0 || stats.longestIdle.length > 0) && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {stats.churn.length > 0 && (
            <div>
              <p className="eyebrow mb-1.5" style={{ fontSize: '0.625rem' }}>Moved most</p>
              <ul className="space-y-1">
                {stats.churn.map((c) => (
                  <li key={c.key} className="flex items-baseline gap-2 text-[12px]">
                    <span className="font-mono text-[11px] text-dim">{c.key}</span>
                    <span className="min-w-0 flex-1 truncate text-dim">{c.title}</span>
                    <span className="text-faint">{c.statusChanges} moves</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {stats.longestIdle.length > 0 && (
            <div>
              <p className="eyebrow mb-1.5" style={{ fontSize: '0.625rem' }}>Sat longest</p>
              <ul className="space-y-1">
                {stats.longestIdle.map((c) => (
                  <li key={c.key} className="flex items-baseline gap-2 text-[12px]">
                    <span className="font-mono text-[11px] text-dim">{c.key}</span>
                    <span className="min-w-0 flex-1 truncate text-dim">{c.title}</span>
                    <span className="text-faint">{Math.round(c.idleHours)}h idle</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

/**
 * The written half: one field, prompted with the three questions.
 *
 * Three separate boxes would make two of them look optional and the whole thing
 * skippable, which is how a retro template turns into a retro nobody fills in.
 * One field, one submit, and the prompt sits in the placeholder.
 */
export function RetroEditor({
  sprintId, projectKey, retro, updatedAt, author, state,
}: {
  sprintId: string;
  projectKey: string;
  retro: string | null;
  updatedAt: string | null;
  author: string | null;
  state: SprintState;
}) {
  const written = hasRetro(retro);
  return (
    <Panel
      title="Retro"
      action={
        written && updatedAt ? (
          <span className="text-[10px] text-faint">
            {author ? `${author}, ` : ''}{timeAgo(updatedAt)}
          </span>
        ) : null
      }
    >
      {written && <div className="mb-3"><Markdown source={retro ?? ''} /></div>}
      <form action={writeSprintRetroAction} className="space-y-2">
        <input type="hidden" name="sprint_id" value={sprintId} />
        <input type="hidden" name="project" value={projectKey} />
        <label className="label" htmlFor={`retro-${sprintId}`}>
          {written ? 'Edit the retro' : 'Write the retro'}
        </label>
        <p className="text-[11px] text-faint">
          {state === 'active'
            ? 'Writable while the sprint runs and after it closes. The numbers above fill themselves in.'
            : 'The numbers above are the record. This is the part only a person can write.'}
        </p>
        <textarea
          id={`retro-${sprintId}`}
          name="retro"
          rows={written ? 6 : 5}
          className="field font-mono text-[12px]"
          defaultValue={retro ?? ''}
          placeholder={RETRO_PROMPT}
        />
        <button type="submit" className="btn btn-primary btn-sm">Save retro</button>
      </form>
    </Panel>
  );
}

/** One line for a sprint in the history list: the headline numbers, or that there are none. */
export function RetroSummaryLine({ stats, retro }: { stats: RetroStats | null; retro: string | null }) {
  const bits: string[] = [];
  if (stats && stats.total.items > 0) {
    bits.push(`${stats.completed.items} of ${stats.total.items} done`);
    if (stats.total.points > 0) bits.push(`${points(stats.velocity)} points velocity`);
    if (stats.added.items > 0) bits.push(`${stats.added.items} added mid-sprint`);
    if (stats.carried.items > 0) bits.push(`${stats.carried.items} carried over`);
  }
  return (
    <p className="mt-1.5 text-[11px] text-faint">
      {bits.length ? bits.join(' · ') : 'No numbers recorded'}
      {' · '}
      {hasRetro(retro) ? 'retro written' : 'no retro'}
    </p>
  );
}
