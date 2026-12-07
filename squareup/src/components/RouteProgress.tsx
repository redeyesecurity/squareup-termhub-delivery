'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';

/**
 * A thin top progress bar that starts the instant you click an internal link and
 * finishes when the new page renders. It is the single clearest "this app is
 * reactive" signal, the same bar Linear, GitHub and Vercel use: navigation feels
 * immediate even while the server is still working.
 */
export function RouteProgress() {
  const pathname = usePathname();
  const [phase, setPhase] = useState<'idle' | 'loading' | 'done'>('idle');
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const clear = () => { timers.current.forEach(clearTimeout); timers.current = []; };

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const a = (e.target as HTMLElement)?.closest?.('a');
      if (!a) return;
      const href = a.getAttribute('href');
      if (!href || a.target === '_blank' || href.startsWith('#') || /^(https?:|mailto:|tel:)/.test(href)) return;
      if (href === pathname) return; // same page, no navigation
      setPhase('loading');
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [pathname]);

  // The new page rendered: finish the bar.
  useEffect(() => {
    setPhase((p) => (p === 'loading' ? 'done' : p));
  }, [pathname]);

  useEffect(() => {
    clear();
    if (phase === 'loading') {
      // Safety: if a click did not actually navigate, retire the bar.
      timers.current.push(setTimeout(() => setPhase('idle'), 10_000));
    } else if (phase === 'done') {
      timers.current.push(setTimeout(() => setPhase('idle'), 260));
    }
    return clear;
  }, [phase]);

  return (
    <div className="su-progress" data-phase={phase} aria-hidden />
  );
}
