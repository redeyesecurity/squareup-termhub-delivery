/**
 * A small, consistent stroke-icon set for the nav and top bar (UI v2). One
 * dispatcher, currentColor, 16px by default, so an icon inherits the link tone
 * and swaps cleanly with the theme. Replaces the glyph characters, which never
 * shared a weight or a grid.
 */
import type { CSSProperties } from 'react';

type P = { size?: number; className?: string; style?: CSSProperties };
const svg = (children: React.ReactNode, { size = 16, className = '', style }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" className={className} style={style} aria-hidden>
    {children}
  </svg>
);

const PATHS: Record<string, React.ReactNode> = {
  dashboard: <><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></>,
  perspective: <><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></>,
  board: <><rect x="3" y="4" width="4.5" height="16" rx="1" /><rect x="9.75" y="4" width="4.5" height="11" rx="1" /><rect x="16.5" y="4" width="4.5" height="14" rx="1" /></>,
  sprint: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3.5 2" /></>,
  team: <><path d="M3 21v-1.5A4.5 4.5 0 0 1 7.5 15h3A4.5 4.5 0 0 1 15 19.5V21" /><circle cx="9" cy="8" r="3.2" /><path d="M16.5 15.2A4.2 4.2 0 0 1 21 19.4V21M15.8 4.9a3.2 3.2 0 0 1 0 6.1" /></>,
  approvals: <><path d="m4 12 5 5L20 6" /></>,
  mywork: <><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5v8.5l6 3" /></>,
  issues: <><path d="M4 6h16M4 12h16M4 18h10" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m20 20-3.6-3.6" /></>,
  projects: <><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></>,
  epics: <><path d="M12 2.5 15 9l7 .6-5.3 4.5 1.7 6.9L12 17.8 5.6 21l1.7-6.9L2 9.6 9 9z" /></>,
  chat: <><path d="M20 4H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h4l4 4 4-4h4a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Z" /></>,
  people: <><circle cx="12" cy="8" r="3.4" /><path d="M5.5 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1" /></>,
  teams: <><path d="M12 2.5 3.5 7v10L12 21.5 20.5 17V7z" /><path d="M3.5 7 12 11.5 20.5 7M12 11.5v10" /></>,
  keys: <><circle cx="8" cy="15" r="4.5" /><path d="m11.2 11.8 8.8-8.8M17 5l2.5 2.5M14.5 7.5 17 10" /></>,
  docs: <><path d="M7 3h7l5 5v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" /><path d="M14 3v5h5M9 13h6M9 17h6" /></>,
  users: <><circle cx="12" cy="7.5" r="3.5" /><path d="M5 20v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1" /><path d="M18 4v4M20 6h-4" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  bell: <><path d="M6 9a6 6 0 0 1 12 0c0 5 2 6 2 6H4s2-1 2-6" /><path d="M10.5 19a1.8 1.8 0 0 0 3 0" /></>,
  retention: <><rect x="3" y="7" width="18" height="14" rx="1.5" /><path d="M3 7 12 2l9 5" /><circle cx="12" cy="14" r="3.2" /><path d="M12 12.5V14l1.2.9" /></>,
  exports: <><path d="M12 3v11" /><path d="m7.5 10 4.5 4.5L16.5 10" /><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" /></>,
};

export function Icon({ name, ...p }: { name: string } & P) {
  return svg(PATHS[name] ?? PATHS.issues, p);
}
