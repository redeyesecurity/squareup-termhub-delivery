'use client';

import type React from 'react';
import { useState } from 'react';
import { MarkdownField } from '@/components/MarkdownField';
import { ActionFailureBanner } from '@/components/ActionFailureBanner';
import { useSafeAction } from '@/lib/run-action';
import { useDraft } from '@/lib/use-draft';

/**
 * The comment composer, safe-action wrapped (SQ-883, #288). A new comment's
 * "server value" is always empty, so the draft is restored whenever one
 * exists (there is never a concurrent server value to conflict with) and
 * cleared once the post actually goes through, at which point MarkdownField
 * remounts (via `resetToken`) to a clean empty field, same technique the
 * ticket page already uses (`fieldsVersion`) to force an uncontrolled field
 * back to its default rather than fighting React over stale DOM state.
 */
export function CommentComposer({
  issueKey, action,
}: { issueKey: string; action: (formData: FormData) => Promise<void> }) {
  const { pending, message, run, retry } = useSafeAction(action);
  const draft = useDraft('issue', issueKey, 'comment', '');
  const [resetToken, setResetToken] = useState(0);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formData = new FormData(e.currentTarget);
    const result = await run(formData);
    if (result.ok) {
      draft.clear();
      setResetToken((n) => n + 1);
    }
  }

  return (
    <form onSubmit={handleSubmit}>
      <input type="hidden" name="key" value={issueKey} />
      <MarkdownField
        key={resetToken}
        name="body_markdown"
        rows={3}
        required
        placeholder="Markdown. Mention @handles and other tickets like PROJ-12."
        defaultValue=""
        onValueChange={draft.onChange}
        restoreValue={draft.restoreValue}
        className="text-[13px]"
      />
      <div className="mt-2 flex justify-end">
        <button type="submit" className="btn btn-primary btn-sm" disabled={pending}>
          {pending ? 'Posting...' : 'Comment'}
        </button>
      </div>
      {message && <ActionFailureBanner message={message} onRetry={retry} pending={pending} />}
    </form>
  );
}
