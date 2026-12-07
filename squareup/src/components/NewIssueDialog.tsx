'use client';

import { assigneeChoices } from '@/lib/integration-actors';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ISSUE_TYPES, PRIORITIES, type IssueType, type Priority } from '@/lib/types';

export interface DialogDefaults {
  project: string;
  epic?: string | null;
  parent?: string | null;
  sprintId?: string | null;
  type?: IssueType;
  statuses: Array<{ id: string; name: string }>;
  actors: Array<{ handle: string; display_name: string; kind: string }>;
}

/**
 * Quick create, the way Jira does it: the dialog never replaces the ticket page,
 * it just saves a round trip when you already know the parent. Everything it can
 * do is also at /new as a real URL, and the created issue is a real page you can
 * link to, so nothing here is trapped behind a modal.
 */
export function NewIssueDialog({
  defaults, label = 'New issue', className = 'btn btn-glass btn-sm',
}: { defaults: DialogDefaults; label?: string; className?: string }) {
  const router = useRouter();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ key: string; title: string } | null>(null);

  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const form = new FormData(e.currentTarget);
    const payload: Record<string, unknown> = {
      project: defaults.project,
      title: String(form.get('title') ?? '').trim(),
      type: form.get('type'),
      priority: form.get('priority'),
      body_markdown: String(form.get('body_markdown') ?? ''),
    };
    if (form.get('status')) payload.status = form.get('status');
    if (form.get('assignee')) payload.assignee = form.get('assignee');
    if (form.get('story_points')) payload.story_points = Number(form.get('story_points'));
    if (defaults.epic) payload.epic = defaults.epic;
    if (defaults.parent) payload.parent = defaults.parent;
    if (defaults.sprintId) payload.sprint_id = defaults.sprintId;

    const res = await fetch('/api/v1/issues', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    setBusy(false);
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      setError(j?.error?.message ?? 'Could not create that issue.');
      return;
    }
    const { issue } = await res.json();
    setCreated({ key: issue.key, title: issue.title });
    e.currentTarget.reset();
    router.refresh();
  }

  return (
    <>
      <button type="button" className={className} onClick={() => { setCreated(null); setError(null); setOpen(true); }}>
        {label}
      </button>

      <dialog
        ref={dialogRef}
        onClose={() => setOpen(false)}
        onClick={(e) => { if (e.target === dialogRef.current) setOpen(false); }}
        className="su-dialog"
      >
        <div className="glass-strong sheen w-[min(560px,92vw)] rounded-2xl" onClick={(e) => e.stopPropagation()}>
          <header className="flex items-center gap-2 border-b hairline px-4 py-3">
            <h2 className="display text-[15px]">New issue</h2>
            {defaults.epic && (
              <span className="chip mono" style={{ background: 'rgb(var(--tone-epic) / 0.14)', borderColor: 'rgb(var(--tone-epic) / 0.4)', color: 'rgb(var(--tone-epic-ink))' }}>
                ◆ {defaults.epic}
              </span>
            )}
            {defaults.parent && <span className="chip mono">under {defaults.parent}</span>}
            <button type="button" className="btn btn-ghost btn-sm ml-auto !px-2" onClick={() => setOpen(false)} aria-label="Close">✕</button>
          </header>

          {created ? (
            <div className="p-5">
              <p className="mb-1 text-[13px] text-dim">Created</p>
              <p className="mb-4 text-[15px]">
                <a href={`/t/${created.key}`} className="mono accent hover:underline">{created.key}</a>{' '}
                {created.title}
              </p>
              <div className="flex flex-wrap gap-2">
                <a href={`/t/${created.key}`} className="btn btn-primary btn-sm">Open {created.key}</a>
                <button type="button" className="btn btn-glass btn-sm" onClick={() => setCreated(null)}>Create another</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>Done</button>
              </div>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-3 p-4">
              <div className="grid gap-2.5 sm:grid-cols-[120px_1fr]">
                <div>
                  <label className="label" htmlFor="d-type">Type</label>
                  <select id="d-type" name="type" className="field text-[12.5px]" defaultValue={defaults.type ?? 'task'}>
                    {ISSUE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="d-title">Title</label>
                  <input id="d-title" name="title" required autoFocus className="field text-[13px]" placeholder="What needs doing" />
                </div>
              </div>

              <div>
                <label className="label" htmlFor="d-body">Description</label>
                <textarea id="d-body" name="body_markdown" rows={5} className="field mono text-[12px]" placeholder="Markdown. Optional." />
              </div>

              <div className="grid gap-2.5 sm:grid-cols-4">
                <div>
                  <label className="label" htmlFor="d-priority">Priority</label>
                  <select id="d-priority" name="priority" className="field text-[12.5px]" defaultValue="medium">
                    {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="d-status">Status</label>
                  <select id="d-status" name="status" className="field text-[12.5px]" defaultValue={defaults.statuses[0]?.name}>
                    {defaults.statuses.map((s) => <option key={s.id} value={s.name}>{s.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="d-points">Points</label>
                  <input id="d-points" name="story_points" type="number" step="0.5" min="0" className="field text-[12.5px]" />
                </div>
                <div>
                  <label className="label" htmlFor="d-assignee">Assignee</label>
                  <select id="d-assignee" name="assignee" className="field text-[12.5px]" defaultValue="">
                    <option value="">Unassigned</option>
                    {assigneeChoices(defaults.actors, null).map((a) => <option key={a.handle} value={a.handle}>{a.display_name}</option>)}
                  </select>
                </div>
              </div>

              {error && (
                <p className="rounded-lg px-3 py-2 text-xs"
                  style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
                  {error}
                </p>
              )}

              <div className="flex items-center gap-2 pt-1">
                <button type="submit" disabled={busy} className="btn btn-primary">{busy ? 'Creating…' : 'Create'}</button>
                <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>Cancel</button>
                <a
                  href={`/new?project=${defaults.project}${defaults.epic ? `&epic=${defaults.epic}` : ''}${defaults.parent ? `&parent=${defaults.parent}` : ''}`}
                  className="ml-auto text-[11px] text-faint hover:accent"
                >
                  Full form
                </a>
              </div>
            </form>
          )}
        </div>
      </dialog>
    </>
  );
}
