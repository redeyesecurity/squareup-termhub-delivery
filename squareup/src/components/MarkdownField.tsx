'use client';

import { useEffect, useRef, useState } from 'react';
import type React from 'react';
import { applyMarkdown, type Action } from '@/lib/md-edit';
import { renderMarkdown } from '@/lib/markdown';

/**
 * A markdown textarea with a formatting toolbar (SQ-639).
 *
 * It stays a plain <textarea name={name}> underneath, so every form that used
 * one keeps working exactly as it did: the server action still reads
 * body_markdown out of the FormData and nothing about the post changes. This
 * adds a toolbar above it, not an editor around it.
 *
 * Two decisions worth keeping:
 *
 * Edits go through execCommand('insertText') rather than assigning to
 * textarea.value. It is deprecated and it is still the only way to insert text
 * that the browser's own undo stack knows about. Assigning .value formats the
 * text and silently empties Ctrl+Z, which is a bad trade for a button you press
 * by accident.
 *
 * The preview renders with the SAME renderMarkdown the ticket page uses, so it
 * cannot flatter the input. That matters here because the renderer is small and
 * has edges a toolbar could paper over: mid-word italic does not render, and a
 * link needs an http(s) or root-relative target. The preview shows you the
 * literal asterisks instead of pretending, which is the point of having one.
 */

type Btn = { action: Action; label: string; title: string; mono?: boolean };

const BUTTONS: Btn[] = [
  { action: 'bold', label: 'B', title: 'Bold  Ctrl+B' },
  { action: 'italic', label: 'I', title: 'Italic  Ctrl+I' },
  { action: 'strike', label: 'S', title: 'Strikethrough' },
  { action: 'code', label: '</>', title: 'Code, a fence if the selection spans lines  Ctrl+E', mono: true },
  { action: 'link', label: 'link', title: 'Link  Ctrl+K' },
  { action: 'heading', label: 'H', title: 'Heading' },
  { action: 'quote', label: '"', title: 'Quote' },
  { action: 'bullet', label: 'list', title: 'Bulleted list' },
  { action: 'number', label: '1.', title: 'Numbered list' },
  { action: 'task', label: 'task', title: 'Task item' },
];

const KEYS: Record<string, Action> = { b: 'bold', i: 'italic', k: 'link', e: 'code' };

// Focusable but invisible. See the note by the textarea for why display:none
// is the wrong tool here.
const OFFSCREEN: React.CSSProperties = {
  position: 'absolute', width: 1, height: 1, overflow: 'hidden',
  clipPath: 'inset(50%)', opacity: 0, pointerEvents: 'none',
};

export function MarkdownField({
  name,
  rows = 3,
  defaultValue = '',
  required = false,
  placeholder,
  className = '',
  onValueChange,
  restoreValue = null,
}: {
  name: string;
  rows?: number;
  defaultValue?: string;
  required?: boolean;
  placeholder?: string;
  className?: string;
  // Called on every edit (typed, pasted, or via the toolbar) so a caller can
  // mirror a draft to sessionStorage (SQ-883, #288). Optional: a plain form
  // that does not care about drafts passes nothing and nothing changes.
  onValueChange?: (value: string) => void;
  // A value to patch in after mount, once known (e.g. a restored draft). Kept
  // separate from `defaultValue` rather than folded into it: `defaultValue`
  // only sets the DOM on the very first render, so a value that becomes known
  // after mount (sessionStorage does not exist during SSR) needs an explicit
  // effect to land at all, and applying it that way keeps the server-rendered
  // and first-client-rendered output identical, avoiding a hydration mismatch.
  restoreValue?: string | null;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(defaultValue);
  const [preview, setPreview] = useState(false);

  useEffect(() => {
    if (restoreValue == null) return;
    const el = ref.current;
    if (!el || restoreValue === el.value) return;
    el.value = restoreValue;
    setValue(restoreValue);
    onValueChange?.(restoreValue);
    // Intentionally keyed on restoreValue alone: it starts null (mirroring
    // the server render) and is set at most once by the caller's own effect,
    // so this fires exactly when a draft actually needs to be applied.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoreValue]);

  function run(action: Action) {
    const el = ref.current;
    if (!el) return;
    const edit = applyMarkdown(action, el.value, el.selectionStart, el.selectionEnd);
    el.focus();
    el.setSelectionRange(edit.from, edit.to);
    // An empty replacement is a deletion, and insertText('') is a no-op in
    // some engines rather than a delete, so that one case goes the long way.
    const inserted = edit.text !== '' && document.execCommand('insertText', false, edit.text);
    if (!inserted) el.setRangeText(edit.text, edit.from, edit.to, 'end');
    el.setSelectionRange(edit.selectionStart, edit.selectionEnd);
    setValue(el.value);
    onValueChange?.(el.value);
  }

  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-center gap-1">
        {BUTTONS.map((b) => (
          <button
            key={b.action}
            type="button"
            title={b.title}
            aria-label={b.title}
            // type="button" matters: inside a <form> the default is submit,
            // and a formatting button that posts the comment is a real bug.
            onClick={() => run(b.action)}
            disabled={preview}
            className={`rounded-md px-1.5 py-0.5 text-[11px] leading-5 text-dim hover:accent disabled:opacity-40 ${b.mono ? 'mono' : ''}`}
            style={b.action === 'bold' ? { fontWeight: 700 } : b.action === 'italic' ? { fontStyle: 'italic' } : undefined}
          >
            {b.label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setPreview((p) => !p)}
          className="ml-auto rounded-md px-1.5 py-0.5 text-[11px] leading-5 text-faint hover:accent"
        >
          {preview ? 'write' : 'preview'}
        </button>
      </div>

      {/* Never unmounted, and never display:none either. Unmounting drops it
          out of the form and posts an empty body. display:none makes a
          `required` control unfocusable, and the browser then refuses to
          submit with "an invalid form control is not focusable" and no visible
          reason. Taken out of the flow instead, so it is still a real field. */}
      <div style={preview ? OFFSCREEN : undefined}>
        <textarea
          ref={ref}
          name={name}
          rows={rows}
          required={required}
          placeholder={placeholder}
          defaultValue={defaultValue}
          className={`field ${className}`}
          onChange={(e) => {
            setValue(e.currentTarget.value);
            onValueChange?.(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
            const action = KEYS[e.key.toLowerCase()];
            if (!action) return;
            e.preventDefault();
            run(action);
          }}
        />
      </div>

      {preview && (
        <div className="prose-su min-h-[4.5rem] rounded-xl border hairline p-3">
          {value.trim()
            ? <div dangerouslySetInnerHTML={{ __html: renderMarkdown(value) }} />
            : <p className="text-[12px] text-faint">Nothing to preview yet.</p>}
        </div>
      )}
    </div>
  );
}
