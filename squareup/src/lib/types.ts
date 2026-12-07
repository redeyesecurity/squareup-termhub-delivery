export type ActorKind = 'human' | 'agent';
export type IssueType = 'epic' | 'story' | 'task' | 'bug' | 'subtask';
export type Priority = 'critical' | 'high' | 'medium' | 'low' | 'trivial';
export type StatusCategory = 'todo' | 'in_progress' | 'done';
export type SprintState = 'future' | 'active' | 'completed';
export type LinkType = 'blocks' | 'relates' | 'duplicates' | 'causes';
export type CodeLinkKind = 'commit' | 'pr' | 'issue' | 'branch' | 'other';
export type CodeLinkProvider = 'github' | 'forgejo' | 'gitlab' | 'other';
export type CodeLinkState = 'open' | 'merged' | 'closed' | 'unknown';

export interface Actor {
  id: string;
  kind: ActorKind;
  handle: string;
  display_name: string;
  email: string | null;
  title: string | null;
  avatar_hue: number;
  is_admin: boolean;
  active: boolean;
  last_seen_at?: string | null;
  must_change_password?: boolean;
  /** Reach: `full` sees every project, `scoped` sees only its grants. */
  access?: 'full' | 'scoped';
  /**
   * Quarantine (SQ-349). Set means every read the actor had and no write
   * anywhere but #quarantine. A separate axis from reach on purpose:
   * src/lib/quarantine.ts says why.
   */
  quarantined_at?: string | null;
  quarantine_reason?: string | null;
}

export interface Project {
  id: string;
  key: string;
  name: string;
  description: string | null;
  hue: number;
  archived: boolean;
  lead_actor_id: string | null;
  default_team_id: string | null;
  /**
   * IANA zone this project's sprint dates resolve in (#195, SQ-1422). 'UTC'
   * unless somebody set one, which is what every project did before the column
   * existed. Validated on write against src/lib/timezone.ts.
   */
  timezone: string;
  created_at: string;
}

export interface Status {
  id: string;
  project_id: string;
  name: string;
  category: StatusCategory;
  position: number;
  color: string;
  is_default: boolean;
}

export interface Sprint {
  id: string;
  project_id: string | null; // null = cross-project (org) sprint (#270)
  seq: number;
  name: string;
  goal: string | null;
  state: SprintState;
  start_date: string | null;
  end_date: string | null;
  completed_at: string | null;
  /** The written retrospective (#124). Null until somebody writes one. */
  retro?: string | null;
  /** The derived half, snapshotted at completion. Shape is `RetroStats`. */
  retro_stats?: unknown;
  retro_updated_at?: string | null;
  retro_author_id?: string | null;
}

export interface Issue {
  /**
   * Set only when the read arrived through an old key an `issue.move` (#285)
   * left behind: the key that was actually asked for, so a caller can tell a
   * moved ticket from a plain hit without diffing `key` against the request.
   */
  moved_from?: string | null;
  /** "caver:<detection id>" on a case opened from a Caver detection (caver-receiver.ts). */
  external_ref?: string | null;
  /** Deep link into the external system named by external_ref, e.g. the Caver notable URL (#248). */
  external_url?: string | null;
  /** Facts about the linked external record with no column of their own (#250): evidence_locker_id, evidence_digest, evidence_deposited_at. */
  external_meta?: Record<string, unknown> | null;
  id: string;
  key: string;
  number: number;
  project_id: string;
  project_key?: string;
  type: IssueType;
  title: string;
  body_markdown: string;
  status_id: string;
  status_name?: string;
  status_category?: StatusCategory;
  status_color?: string;
  priority: Priority;
  resolution: string | null;
  story_points: string | number | null;
  estimate_hours: string | number | null;
  parent_id: string | null;
  epic_id: string | null;
  sprint_id: string | null;
  team_id: string | null;
  assignee_id: string | null;
  reporter_id: string | null;
  claim_actor_id: string | null;
  claim_at: string | null;
  claim_expires_at: string | null;
  /**
   * Whether the claim still defends the ticket, answered by the serializer so
   * no reader has to do clock math (SQ-800). Computed columns, present on every
   * row `ISSUE_SELECT` produces and absent from the table itself, which is why
   * they are optional here the same way `status_name` is.
   *
   * `claim_held` false with `claim_handle` set is the real and common case: the
   * handle is who took it, not who holds it. Nothing clears `claim_actor_id` on
   * expiry, so the name outlives the hold and reading it as "somebody has this"
   * is the mistake these fields exist to stop.
   */
  claim_held?: boolean;
  claim_lease_expired?: boolean;
  claim_holder_offline?: boolean;
  start_date: string | null;
  due_date: string | null;
  rank: number;
  created_at: string;
  updated_at: string;
  /**
   * Optimistic-concurrency counter (SQ-78). Bumped by the database on every
   * update that changes a column. Send it back as `If-Match` on PATCH and the
   * write is refused with 409 if somebody else moved the issue in between.
   */
  version: number;
}

export const PRIORITIES: Priority[] = ['critical', 'high', 'medium', 'low', 'trivial'];
export const ISSUE_TYPES: IssueType[] = ['epic', 'story', 'task', 'bug', 'subtask'];
export const STATUS_CATEGORIES: StatusCategory[] = ['todo', 'in_progress', 'done'];

/**
 * The three constrained columns on `code_links` (SQ-439). Same story as
 * ISSUE_TYPES and PRIORITIES: the database has a CHECK, the route validates
 * against the list here, and `scripts/enum-parity-check.mjs` pins the two
 * together so neither side moves alone.
 */
export const CODE_LINK_KINDS: CodeLinkKind[] = ['commit', 'pr', 'issue', 'branch', 'other'];
export const CODE_LINK_PROVIDERS: CodeLinkProvider[] = ['github', 'forgejo', 'gitlab', 'other'];
export const CODE_LINK_STATES: CodeLinkState[] = ['open', 'merged', 'closed', 'unknown'];

export const PRIORITY_META: Record<Priority, { label: string; color: string; rank: number }> = {
  critical: { label: 'Critical', color: '#FF4D4D', rank: 0 },
  high: { label: 'High', color: '#FF9A3C', rank: 1 },
  medium: { label: 'Medium', color: '#29A8E0', rank: 2 },
  low: { label: 'Low', color: '#7A8AA8', rank: 3 },
  trivial: { label: 'Trivial', color: '#5C6880', rank: 4 },
};

export const TYPE_META: Record<IssueType, { label: string; color: string; glyph: string }> = {
  epic: { label: 'Epic', color: '#A78BFA', glyph: 'E' },
  story: { label: 'Story', color: '#34D399', glyph: 'S' },
  task: { label: 'Task', color: '#29A8E0', glyph: 'T' },
  bug: { label: 'Bug', color: '#FB7185', glyph: 'B' },
  subtask: { label: 'Sub-task', color: '#94A3B8', glyph: '⤷' },
};
