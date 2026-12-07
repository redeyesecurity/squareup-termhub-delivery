'use client';

import { useEffect, useState } from 'react';

type Theme = 'system' | 'light' | 'dark';

const ORDER: Theme[] = ['system', 'light', 'dark'];
const LABEL: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' };
const GLYPH: Record<Theme, string> = { system: '◐', light: '☀', dark: '☾' };

export const THEME_KEY = 'squareup-theme';

/**
 * Three states, not two: an explicit choice stamps data-theme on <html> and wins
 * in both directions, while "system" removes the attribute and lets
 * prefers-color-scheme decide. The inline script in the layout applies the
 * stored value before first paint, so there is no flash.
 */
export function ThemeToggle({ compact = false }: { compact?: boolean }) {
  const [theme, setTheme] = useState<Theme>('system');
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let stored: Theme | null = null;
    try {
      const raw = localStorage.getItem(THEME_KEY) as Theme | null;
      if (raw && ORDER.includes(raw)) stored = raw;
    } catch {
      /* private window, blocked storage: system is a fine answer */
    }
    if (stored) setTheme(stored);

    // Re-assert after hydration. The inline head script sets the attribute
    // before first paint, but a client re-render of the root can drop an
    // attribute React never knew about, and then the page silently reverts to
    // the system theme. Cheap to redo, and it makes the result independent of
    // how React chose to reconcile the document element.
    const root = document.documentElement;
    const want = stored ?? 'system';
    if (want === 'system') root.removeAttribute('data-theme');
    else if (root.getAttribute('data-theme') !== want) root.setAttribute('data-theme', want);

    setReady(true);
  }, []);

  function apply(next: Theme) {
    setTheme(next);
    const root = document.documentElement;
    if (next === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', next);
    try {
      if (next === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, next);
    } catch {
      /* the attribute is already set; persistence is the optional half */
    }
  }

  const next = ORDER[(ORDER.indexOf(theme) + 1) % ORDER.length];

  return (
    <button
      type="button"
      onClick={() => apply(next)}
      title={`Theme: ${LABEL[theme]}. Click for ${LABEL[next].toLowerCase()}.`}
      aria-label={`Theme: ${LABEL[theme]}. Switch to ${LABEL[next].toLowerCase()}.`}
      className={compact ? 'btn btn-ghost btn-sm !px-1.5' : 'btn btn-glass btn-sm'}
      suppressHydrationWarning
    >
      <span aria-hidden style={{ opacity: ready ? 1 : 0.5 }}>{GLYPH[theme]}</span>
      {!compact && <span>{LABEL[theme]}</span>}
    </button>
  );
}
