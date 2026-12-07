'use client';

import type React from 'react';
import { useEffect, useState } from 'react';
import { ActionFailureBanner } from '@/components/ActionFailureBanner';
import { useSafeAction } from '@/lib/run-action';
import { useDraft } from '@/lib/use-draft';

/**
 * The project settings form (name/description/hue/archived), safe-action
 * wrapped (SQ-883, #288). Same shape as the ticket description bug: a POST
 * to /p/<key> is the same class of server action as /t/<key>, so it is
 * covered by the same Cloudflare OWASP skip and needs the same client-side
 * catch. Description is the field most likely to carry a long paste, so it
 * is the one mirrored to a draft; name/hue/archived are short, low-risk
 * fields where losing an in-progress edit to a refused save is a minor
 * inconvenience rather than the data-loss case this ticket is about.
 */
export function ProjectEditor({
  projectKey, defaults, timezones, action,
}: {
  projectKey: string;
  defaults: { name: string; description: string; hue: number; archived: boolean; timezone: string };
  /** Every zone this database will accept, from src/lib/timezone.ts (#195). */
  timezones: readonly string[];
  action: (formData: FormData) => Promise<void>;
}) {
  const { pending, message, run, retry } = useSafeAction(action);
  const draft = useDraft('project', projectKey, 'description', defaults.description);
  const [description, setDescription] = useState(defaults.description);

  function handleDescriptionChange(value: string) {
    setDescription(value);
    draft.onChange(value);
  }

  // Applied once, after mount, the same restore-vs-clobber rule as the other
  // editors: only when the field is empty or still matches the server value
  // the draft was taken against. See use-draft.ts.
  useEffect(() => {
    if (draft.restoreValue != null && draft.restoreValue !== description) {
      setDescription(draft.restoreValue);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.restoreValue]);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const result = await run(new FormData(e.currentTarget));
    if (result.ok) draft.clear();
  }

  return (
    <form onSubmit={handleSubmit} className="grid gap-3 sm:grid-cols-2">
      <input type="hidden" name="project" value={projectKey} />
      <div className="sm:col-span-2">
        <label className="label">Name</label>
        <input name="name" defaultValue={defaults.name} className="field text-[13px]" />
      </div>
      <div className="sm:col-span-2">
        <label className="label">Description</label>
        <input
          name="description"
          value={description}
          onChange={(e) => handleDescriptionChange(e.target.value)}
          placeholder="What this project is for"
          className="field text-[13px]"
        />
      </div>
      <div>
        <label className="label">Accent hue (0-360)</label>
        <input name="hue" type="number" min="0" max="360" defaultValue={defaults.hue} className="field text-[13px]" />
      </div>
      <div>
        <label className="label" htmlFor="project-timezone">Timezone</label>
        {/* A select rather than a text field, because the value ends up in
            AT TIME ZONE and Postgres raises on a name it does not know. The
            list is the validated one, so nothing a person can pick is
            refusable (#195, SQ-1422). */}
        <select
          id="project-timezone" name="timezone" defaultValue={defaults.timezone}
          className="field text-[13px]" aria-describedby="project-timezone-help"
        >
          {timezones.map((tz) => <option key={tz} value={tz}>{tz}</option>)}
        </select>
        <p id="project-timezone-help" className="mt-1 text-[11px] text-faint">
          Where this project's working day ends. Sprint and epic deadlines resolve at midnight here.
        </p>
      </div>
      <div className="flex items-end gap-2">
        <label className="flex items-center gap-2 text-[13px]">
          <input name="archived" type="checkbox" defaultChecked={defaults.archived} /> Archived
        </label>
      </div>
      <div className="sm:col-span-2">
        <button type="submit" className="btn btn-primary btn-sm" disabled={pending}>
          {pending ? 'Saving...' : 'Save project'}
        </button>
        {message && <ActionFailureBanner message={message} onRetry={retry} pending={pending} />}
      </div>
    </form>
  );
}
