import Link from 'next/link';
import { OFFLINE_AFTER_MINUTES } from '@/lib/claim-lease';
import { claimAgeLabel } from '@/lib/claim-health';
import { renderMarkdown } from '@/lib/markdown';
import { PRIORITY_META, TYPE_META, type IssueType, type Priority, type StatusCategory } from '@/lib/types';

/**
 * Compose a colour with an alpha. Colours reach these components from two
 * places: hex stored in the database (label and status colours) and theme
 * tokens like `rgb(var(--tone-good))`. This handles both, so nothing downstream
 * has to care which one it was handed.
 */
export function alpha(color: string, a: number): string {
  if (color.startsWith('#')) {
    const hex = Math.round(Math.min(Math.max(a, 0), 1) * 255).toString(16).padStart(2, '0');
    return `${color}${hex}`;
  }
  if (color.endsWith(')')) return `${color.slice(0, -1)} / ${a})`;
  return color;
}

export function Avatar({
  handle, name, kind, hue = 205, size = 26,
}: { handle?: string | null; name?: string | null; kind?: string | null; hue?: number; size?: number }) {
  const label = (name || handle || '?').trim();
  const initials = label.split(/[\s_-]+/).filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase() || '?';
  const isAgent = kind === 'agent';
  return (
    <span
      title={handle ? `${label} (${isAgent ? 'agent' : 'human'})` : undefined}
      className="inline-flex shrink-0 items-center justify-center font-semibold select-none"
      style={{
        width: size, height: size,
        fontSize: Math.max(9, size * 0.38),
        borderRadius: isAgent ? size * 0.28 : '50%',
        background: `linear-gradient(140deg, hsl(${hue} 72% 58%), hsl(${(hue + 34) % 360} 68% 42%))`,
        color: 'rgb(var(--on-accent))',
        border: isAgent ? '1px solid rgb(var(--tint) / 0.34)' : '1px solid rgb(var(--tint) / 0.16)',
        boxShadow: '0 2px 8px -3px rgb(var(--drop) / var(--drop-a))',
      }}
    >
      {initials}
    </span>
  );
}

export function TypeGlyph({ type, size = 18 }: { type: IssueType; size?: number }) {
  const meta = TYPE_META[type] ?? TYPE_META.task;
  return (
    <span
      title={meta.label}
      className="inline-flex shrink-0 items-center justify-center font-bold"
      style={{
        width: size, height: size, fontSize: size * 0.55, borderRadius: size * 0.28,
        background: alpha(meta.color, 0.13), color: meta.color, border: `1px solid ${alpha(meta.color, 0.33)}`,
      }}
    >
      {meta.glyph}
    </span>
  );
}

/**
 * The glyph with its name spelled out: "E Epic", "T Task", "Sub-task". The glyph
 * alone (TypeGlyph) is a single letter, so a reader has to already know the code
 * to tell an epic from a task. On the ticket page and in lists the word is the
 * point: you should be able to see WHAT you are looking at without decoding a
 * letter (#340).
 */
export function TypeBadge({ type, size = 18 }: { type: IssueType; size?: number }) {
  const meta = TYPE_META[type] ?? TYPE_META.task;
  return (
    <span className="inline-flex items-center gap-1.5" title={`${meta.label} (type)`}>
      <TypeGlyph type={type} size={size} />
      <span className="font-semibold" style={{ fontSize: size * 0.62, color: meta.color }}>{meta.label}</span>
    </span>
  );
}

export function PriorityDot({ priority, withLabel = false }: { priority: Priority; withLabel?: boolean }) {
  const meta = PRIORITY_META[priority] ?? PRIORITY_META.medium;
  return (
    <span className="inline-flex items-center gap-1.5" title={`${meta.label} priority`}>
      <span className="inline-block" style={{
        width: 7, height: 7, borderRadius: 2,
        background: meta.color, boxShadow: `0 0 8px ${alpha(meta.color, 0.53)}`,
        transform: 'rotate(45deg)',
      }} />
      {withLabel && <span className="text-xs" style={{ color: meta.color }}>{meta.label}</span>}
    </span>
  );
}

export function StatusPill({ name, category, color }: { name: string; category: StatusCategory; color?: string }) {
  const tone = color ?? (category === 'done' ? '#34D399' : category === 'in_progress' ? '#29A8E0' : '#7A8AA8');
  return (
    <span className="chip" style={{ background: alpha(tone, 0.12), borderColor: alpha(tone, 0.33), color: tone }}>
      <span style={{ width: 5, height: 5, borderRadius: 99, background: tone }} />
      {name}
    </span>
  );
}

export function IssueKey({ k, className = '' }: { k: string; className?: string }) {
  return (
    <Link href={`/t/${k}`} className={`mono text-xs font-medium accent hover:underline ${className}`}>
      {k}
    </Link>
  );
}

export function ClaimBadge({
  handle, name, kind, expires, since, leaseExpired, holderOffline,
}: {
  handle: string; name?: string | null; kind?: string | null;
  expires?: string | null;
  /** When the claim was taken, so the badge can say how long it has stood (SQ-103). */
  since?: string | null;
  /**
   * Whether the claim still stands, as the SERVER answered it (SQ-800). This
   * badge used to compare `expires` against the browser's clock, which made the
   * chip disagree with `?claimed=` whenever the two clocks differed and, worse,
   * knew nothing about a holder that had gone silent: an agent that died inside
   * its lease rendered as a healthy hold. Both fields come off the row.
   */
  leaseExpired?: boolean;
  holderOffline?: boolean;
}) {
  const stale = Boolean(leaseExpired || holderOffline);
  // A flat "held by" carried no age, so a claim ten minutes old and one an agent
  // that no longer exists took last week read identically. The judgement about
  // whether that age matters needs facts a badge does not have, and lives in
  // lib/claim-health.ts; the age itself is free here and worth saying.
  const age = since ? claimAgeLabel((Date.now() - new Date(since).getTime()) / 3_600_000) : null;
  const lease = expires
    ? `${leaseExpired ? 'Lease expired' : 'Lease expires'} ${new Date(expires).toLocaleString()}`
    : 'Held with no lease';
  return (
    <span
      className={`chip claim-live ${stale ? 'opacity-60' : ''}`}
      style={{ background: 'rgb(var(--tone-claim) / 0.14)', borderColor: 'rgb(var(--tone-claim) / 0.45)', color: 'rgb(var(--tone-claim-ink))' }}
      title={holderOffline
        ? `${lease}. ${handle} has not been seen for over ${OFFLINE_AFTER_MINUTES} minutes, so the ticket is takeable`
        : lease}
    >
      <Avatar handle={handle} name={name} kind={kind} size={14} />
      {leaseExpired ? 'lease expired' : holderOffline ? 'holder offline' : `held by ${handle}`}
      {age ? <span className="text-faint">{age}</span> : null}
    </span>
  );
}

export function Markdown({ source, className = '' }: { source: string; className?: string }) {
  if (!source?.trim()) return <p className="text-faint text-sm italic">No description.</p>;
  return <div className={`prose-su ${className}`} dangerouslySetInnerHTML={{ __html: renderMarkdown(source) }} />;
}

export function Panel({
  title, action, children, className = '', pad = true,
}: { title?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={`glass sheen rounded-2xl ${className}`}>
      {(title || action) && (
        <header className="flex items-center justify-between gap-3 border-b hairline px-4 py-3">
          {typeof title === 'string' ? <h2 className="eyebrow">{title}</h2> : title}
          {action}
        </header>
      )}
      <div className={pad ? 'p-4' : ''}>{children}</div>
    </section>
  );
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-center">
      <p className="display text-sm text-dim">{title}</p>
      {hint && <p className="text-xs text-faint max-w-sm">{hint}</p>}
    </div>
  );
}

export function Stat({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) {
  return (
    <div className="glass rounded-xl px-3.5 py-3">
      <p className="eyebrow mb-1" style={{ fontSize: '0.625rem' }}>{label}</p>
      <p className="display text-2xl leading-none" style={{ color: tone }}>{value}</p>
    </div>
  );
}

export function ProgressBar({ value, total, tone = '#29A8E0' }: { value: number; total: number; tone?: string }) {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'rgb(var(--tint) / calc(var(--glass-a) + 0.02))' }}>
      <div className="h-full rounded-full transition-all duration-500"
        style={{ width: `${pct}%`, background: `linear-gradient(90deg, ${tone}, rgb(var(--su-deep)))`, boxShadow: `0 0 12px ${alpha(tone, 0.53)}` }} />
    </div>
  );
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// ---------------------------------------------------------------------------
// UI v2 primitives. Additive; existing components are untouched.
// ---------------------------------------------------------------------------

export type BadgeTone = 'neutral' | 'good' | 'warn' | 'bad' | 'info' | 'epic';

/** A solid, compact status label. Distinct from the pill `chip`: squarer, denser. */
export function Badge({ tone = 'neutral', children, className = '' }: { tone?: BadgeTone; children: React.ReactNode; className?: string }) {
  return <span className={`badge badge-${tone} ${className}`}>{children}</span>;
}

/** A keyboard key. */
export function Kbd({ children }: { children: React.ReactNode }) {
  return <span className="kbd">{children}</span>;
}

/** A segmented control: mutually exclusive options, one live. */
export function SegmentedControl<T extends string>({
  value, options, onChange, size = 'md',
}: { value: T; options: Array<{ value: T; label: React.ReactNode }>; onChange: (v: T) => void; size?: 'sm' | 'md' }) {
  return (
    <div className="seg" role="tablist">
      {options.map((o) => (
        <button
          key={o.value}
          role="tab"
          aria-selected={o.value === value}
          data-active={o.value === value}
          className="seg-btn"
          style={size === 'sm' ? { padding: '0.22rem 0.55rem', fontSize: '0.72rem' } : undefined}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A horizontal tab bar. Purely presentational; the caller owns the active tab. */
export function Tabs<T extends string>({
  value, tabs, onChange,
}: { value: T; tabs: Array<{ value: T; label: React.ReactNode; count?: number }>; onChange: (v: T) => void }) {
  return (
    <div className="tabbar">
      {tabs.map((t) => (
        <button key={t.value} className="tab" data-active={t.value === value} onClick={() => onChange(t.value)}>
          {t.label}
          {typeof t.count === 'number' && <span className="ml-1.5 text-[11px] text-faint">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** A toolbar row: a title on the left, controls pushed to the right. */
export function Toolbar({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={`flex flex-wrap items-center gap-2 ${className}`}>{children}</div>;
}
