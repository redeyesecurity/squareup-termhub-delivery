'use client';

import type React from 'react';
import { TitleField } from '@/components/TitleField';
import { ActionFailureBanner } from '@/components/ActionFailureBanner';
import { useSafeAction } from '@/lib/run-action';
import { useDraft } from '@/lib/use-draft';

/**
 * The issue title form, safe-action wrapped (SQ-883, #288). A save refused
 * at the edge used to crash the whole ticket page uncaught; this keeps the
 * typed title on screen and says why instead.
 */
export function TitleEditor({
  issueKey, defaultValue, action,
}: { issueKey: string; defaultValue: string; action: (formData: FormData) => Promise<void> }) {
  const { pending, message, run, retry } = useSafeAction(action);
  const draft = useDraft('issue', issueKey, 'title', defaultValue);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formData = new FormData(e.currentTarget);
    const result = await run(formData);
    if (result.ok) draft.clear();
  }

  return (
    <form onSubmit={handleSubmit}>
      <input type="hidden" name="key" value={issueKey} />
      <TitleField defaultValue={defaultValue} onValueChange={draft.onChange} restoreValue={draft.restoreValue} />
      <button type="submit" className="btn btn-glass btn-sm mt-2" disabled={pending}>
        {pending ? 'Saving...' : 'Save title'}
      </button>
      {message && <ActionFailureBanner message={message} onRetry={retry} pending={pending} />}
    </form>
  );
}
