'use client';

import type React from 'react';
import { MarkdownField } from '@/components/MarkdownField';
import { ActionFailureBanner } from '@/components/ActionFailureBanner';
import { useSafeAction } from '@/lib/run-action';
import { useDraft } from '@/lib/use-draft';

/**
 * The description form, safe-action wrapped (SQ-883, #288). This is the
 * editor BIDS-22 lost text through: a long paste tripped the Cloudflare OWASP
 * ruleset on the POST, Next's client could not parse the 403 HTML that came
 * back, and the uncaught "unexpected response" error took the whole page down
 * with the pasted description still in it. The infra half (an OWASP-only skip
 * for POST /t/* and /p/*) is already live; this is the product half: keep the
 * text, say why, offer a retry.
 */
export function DescriptionEditor({
  issueKey, defaultValue, action,
}: { issueKey: string; defaultValue: string; action: (formData: FormData) => Promise<void> }) {
  const { pending, message, run, retry } = useSafeAction(action);
  const draft = useDraft('issue', issueKey, 'body_markdown', defaultValue);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formData = new FormData(e.currentTarget);
    const result = await run(formData);
    if (result.ok) draft.clear();
  }

  return (
    <form onSubmit={handleSubmit} className="mt-2.5">
      <input type="hidden" name="key" value={issueKey} />
      <MarkdownField
        name="body_markdown"
        rows={12}
        defaultValue={defaultValue}
        onValueChange={draft.onChange}
        restoreValue={draft.restoreValue}
        className="mono text-[12.5px]"
      />
      <button type="submit" className="btn btn-primary btn-sm mt-2" disabled={pending}>
        {pending ? 'Saving...' : 'Save description'}
      </button>
      {message && <ActionFailureBanner message={message} onRetry={retry} pending={pending} />}
    </form>
  );
}
