/**
 * Typed access to the sprint pie's segment maths (#162).
 *
 * The implementation lives in sprint-shape.mjs, in plain JavaScript, because
 * the repo's check scripts import .mjs (see infra/backups-config.mjs and
 * scripts/lib/backup-key.mjs). scripts/sprint-shape-check.mjs therefore drives
 * the REAL function rather than a copy of it that can drift from what the page
 * renders, which is the whole point of having a check.
 *
 * This file is only the type surface over it.
 */
import { sprintShape as impl, SEGMENT_ORDER as ORDER } from './sprint-shape.mjs';

export type SegmentKey = 'done' | 'in_progress' | 'blocked' | 'todo';

export interface SprintShapeInput {
  total: number;
  done: number;
  in_progress: number;
  blocked: number;
  points: number;
  done_points: number;
  in_progress_points: number;
  blocked_points: number;
}

export interface SprintSegment {
  key: SegmentKey;
  label: string;
  value: number;
  /** Rounded, for display only. Arc angles use the raw value. */
  pct: number;
}

export interface SprintShape {
  byPoints: boolean;
  total: number;
  segments: SprintSegment[];
}

export const SEGMENT_ORDER = ORDER as SegmentKey[];
export const sprintShape = impl as (s: SprintShapeInput) => SprintShape;
