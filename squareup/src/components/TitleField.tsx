'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';

function resize(el: HTMLTextAreaElement) {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

/**
 * The editable issue title, styled as a heading. A plain <input> cannot wrap
 * its text at all, so a long title just scrolled off the right edge and was
 * unreadable without selecting it, worse on a narrow phone width than on
 * desktop. A <textarea> can wrap, so this grows to fit instead (SQ-354).
 *
 * Enter still saves rather than inserting a line break, matching the old
 * <input>'s implicit submit-on-Enter. A pasted multi-line string is the one
 * other way a newline could get in, so that gets flattened too.
 */
export function TitleField({
  defaultValue, onValueChange, restoreValue = null,
}: {
  defaultValue: string;
  // Fires on every edit so a caller can mirror a draft to sessionStorage
  // (SQ-883, #288). Optional and unused by callers that do not need one.
  onValueChange?: (value: string) => void;
  // A value to patch in after mount (e.g. a restored draft), kept separate
  // from `defaultValue` so the server-rendered and first-client-rendered
  // output stay identical and only a deliberate effect applies it. See the
  // same pattern, and the fuller reasoning, in MarkdownField.
  restoreValue?: string | null;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => { if (ref.current) resize(ref.current); }, []);

  useEffect(() => {
    if (restoreValue == null) return;
    const el = ref.current;
    if (!el || restoreValue === el.value) return;
    el.value = restoreValue;
    resize(el);
    onValueChange?.(restoreValue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoreValue]);

  return (
    <textarea
      ref={ref}
      name="title"
      defaultValue={defaultValue}
      rows={1}
      className="display w-full resize-none overflow-hidden border-none bg-transparent p-0 text-[24px] leading-tight tracking-tight outline-none focus:ring-0"
      style={{ fontFamily: 'var(--font-display), sans-serif' }}
      onInput={(e) => {
        resize(e.currentTarget);
        onValueChange?.(e.currentTarget.value);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        e.currentTarget.form?.requestSubmit();
      }}
      onPaste={(e) => {
        const text = e.clipboardData.getData('text');
        if (!/[\r\n]/.test(text)) return;
        e.preventDefault();
        const el = e.currentTarget;
        const { selectionStart, selectionEnd, value } = el;
        const flat = text.replace(/[\r\n]+/g, ' ');
        el.value = value.slice(0, selectionStart) + flat + value.slice(selectionEnd);
        const pos = selectionStart + flat.length;
        el.setSelectionRange(pos, pos);
        resize(el);
        onValueChange?.(el.value);
      }}
    />
  );
}
