'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * App-wide toasts. Every action gets visible confirmation instead of a silent
 * refresh, which is most of what makes an app feel "responsive". Fire one from
 * any client component with `toast('Approved SQ-42')`; the host lives once in the
 * layout and listens on a window event, so nothing has to be threaded through.
 */
export type ToastTone = 'good' | 'bad' | 'info' | 'neutral';
interface ToastMsg { id: number; message: string; tone: ToastTone }

export function toast(message: string, tone: ToastTone = 'neutral') {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('su:toast', { detail: { message, tone } }));
}

export function Toaster() {
  const [items, setItems] = useState<ToastMsg[]>([]);
  const seq = useRef(0);
  useEffect(() => {
    const onToast = (e: Event) => {
      const d = (e as CustomEvent).detail as { message: string; tone?: ToastTone };
      const t: ToastMsg = { id: (seq.current += 1), message: d.message, tone: d.tone ?? 'neutral' };
      setItems((p) => [...p, t]);
      setTimeout(() => setItems((p) => p.filter((x) => x.id !== t.id)), 3600);
    };
    window.addEventListener('su:toast', onToast as EventListener);
    return () => window.removeEventListener('su:toast', onToast as EventListener);
  }, []);
  if (items.length === 0) return null;
  return (
    <div className="su-toaster" aria-live="polite" aria-atomic="false">
      {items.map((t) => (
        <div key={t.id} className={`su-toast su-toast-${t.tone}`} role="status">{t.message}</div>
      ))}
    </div>
  );
}
