'use client';

import type React from 'react';
import { ActionFailureBanner } from '@/components/ActionFailureBanner';
import { useSafeAction } from '@/lib/run-action';
import type { Project } from '@/lib/types';

/**
 * The Move panel (#286), safe-action wrapped (SQ-883, #288). No free-text
 * field here, so there is nothing to mirror to a draft; the crash it used to
 * risk was the same one every other editor on this page risked, just without
 * a paste-loss angle, so it gets the same catch-classify-retry treatment and
 * nothing else.
 */
export function MoveIssuePanel({
  issueKey, destinations, action,
}: {
  issueKey: string;
  destinations: Pick<Project, 'key' | 'name'>[];
  action: (formData: FormData) => Promise<void>;
}) {
  const { pending, message, run, retry } = useSafeAction(action);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    await run(new FormData(e.currentTarget));
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-2">
      <input type="hidden" name="key" value={issueKey} />
      <div>
        <label className="label">Move to project</label>
        <select name="project" required className="field text-[12.5px]" defaultValue="">
          <option value="" disabled>Choose a project</option>
          {destinations.map((p) => <option key={p.key} value={p.key}>{p.key}: {p.name}</option>)}
        </select>
      </div>
      <div>
        <label className="label">Team</label>
        <select name="team" className="field text-[12.5px]" defaultValue="__keep__">
          <option value="__keep__">Leave as-is</option>
          <option value="fleet">@fleet</option>
          <option value="humans">@humans</option>
          <option value="">nobody</option>
        </select>
      </div>
      <button type="submit" className="btn btn-glass btn-sm w-full" disabled={pending}>
        {pending ? 'Moving...' : `Move ${issueKey}`}
      </button>
      <p className="text-[10.5px] leading-relaxed text-faint">
        Re-keys from the target project&apos;s next number. Comments, events, claim and links travel.
        Sprint, epic and parent are cleared, they belong to this project. The old key redirects here
        permanently. Needs admin, or owner on this project or the target.
      </p>
      {message && <ActionFailureBanner message={message} onRetry={retry} pending={pending} />}
    </form>
  );
}
