/**
 * Which Waiting stage a ticket belongs in, given its CI checks (#105).
 *
 * Pure on purpose, and in its own file rather than beside the webhook receiver,
 * because that route imports the database layer and so cannot be loaded by a
 * plain node check script. Same split as sprint-scope.ts against model.ts and
 * vcs-refs.ts against vcs-link.ts: the half worth testing has no imports at all.
 *
 * WHY THIS EXISTS. The first version asked one question, "is this check
 * success", and treated everything else as a reason to wait:
 *
 *     checks.some((c) => re.test(c.name) && c.conclusion !== 'success')
 *
 * That folds two opposite situations into one answer. A check with no
 * conclusion yet has not run; the ticket genuinely is waiting on it. A check
 * that ran and FAILED is finished, and the next move belongs to the author.
 * Both landed the ticket in `Waiting: QA`, so CAVER-66 sat there looking queued
 * for a review that had already happened and already said no. Matt read it off
 * the board as a ticket stuck in QA for hours. It was not waiting on anything.
 *
 * The distinction is not cosmetic. `Waiting: QA` is the number on the
 * Perspective wait panel, so failed work was inflating the queue depth the panel
 * exists to report honestly.
 *
 * Three decisions live here:
 *
 * 1. PENDING AND FAILED ARE DIFFERENT ANSWERS. Pending names a Waiting stage.
 *    Failed clears one, because a stage that says "waiting" while nobody is
 *    coming is worse than no stage at all.
 * 2. PASSING IS AN ALLOWLIST. `success`, `neutral` and `skipped` pass;
 *    every other terminal conclusion counts as failed. An unrecognised
 *    conclusion must not quietly read as green and walk a ticket to
 *    `Waiting: Merge`, so the unknown case fails closed.
 * 3. GATE ORDER STILL WINS. Security freezes every lane, so a security check
 *    that has not answered outranks a qa one that failed: the lane is still
 *    held by security, and the author cannot finish while it is.
 */

/**
 * The stages the webhook and Perspective key off, most-urgent-first. Lives here
 * rather than in model.ts so the pure half owns the names: the automation that
 * sets a stage and the check that proves it correct read the same list, and a
 * rename cannot drift between them. model.ts re-exports it.
 */
export const WAITING_STAGES = ['Waiting: Security', 'Waiting: QA', 'Waiting: Merge'] as const;

export const STAGE_MERGE = 'Waiting: Merge';

/**
 * Which gate a check belongs to, and the stage a ticket waits in while that gate
 * has not answered. Matched by name against the check run, most-urgent-first. A
 * check matching nothing here still counts toward "all green", it just names no
 * waiting stage of its own.
 */
export interface GateDefinition {
  test: RegExp;
  stage: string;
}

export const DEFAULT_GATES: readonly GateDefinition[] = [
  { test: /security/i, stage: 'Waiting: Security' },
  { test: /qa[-_ ]?review/i, stage: 'Waiting: QA' },
];

/** One check at a commit: the latest result recorded for that check name. */
export interface GateCheck {
  name: string;
  /** GitHub's conclusion, null while the check has not completed. */
  conclusion: string | null;
  /** GitHub's status (`queued`, `in_progress`, `completed`), when recorded. */
  status?: string | null;
}

export type CheckState = 'pending' | 'failed' | 'passing';

/**
 * Terminal conclusions that do NOT mean the author owes work.
 *
 * `neutral` is GitHub's explicit no-opinion result, and `skipped` means the
 * check chose not to run for this commit, usually a path filter. Neither is a
 * verdict against the change, so neither may hold a ticket in a Waiting stage,
 * and neither may block the all-green path to `Waiting: Merge`. A skipped check
 * blocking merge was the old behaviour and it stranded tickets whose gates had
 * all deliberately opted out.
 */
const PASSING = new Set(['success', 'neutral', 'skipped']);

/** Statuses that mean the check has not finished, whatever the conclusion says. */
const RUNNING = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

/**
 * Pending, failed, or passing.
 *
 * `cancelled` and `stale` are read as FAILED rather than pending, which is the
 * one call here that could go either way. Neither will ever produce a verdict
 * for this commit, so calling them pending parks the ticket in a Waiting stage
 * that nothing will ever clear, which is precisely the lie this module exists to
 * stop. Treating them as failed hands the ticket back to the author, who can
 * re-run. In the common case they were cancelled because a newer push
 * superseded them, and that push brings its own checks at a new commit.
 */
export function checkState(check: GateCheck): CheckState {
  const status = (check.status ?? '').trim().toLowerCase();
  if (RUNNING.has(status)) return 'pending';
  const conclusion = (check.conclusion ?? '').trim().toLowerCase();
  if (!conclusion) return 'pending';
  return PASSING.has(conclusion) ? 'passing' : 'failed';
}

export type GateOutcome =
  /** Put the ticket in this stage: a gate has not answered, or everything is green. */
  | { kind: 'wait'; stage: string; because: string }
  /** Take the ticket OUT of any Waiting stage: this check failed and the author owes work. */
  | { kind: 'clear'; gate: string; check: string; conclusion: string }
  /** Nothing decided. Leave the ticket exactly where it is. */
  | { kind: 'none' };

/**
 * The outcome for a ticket from the latest result per check at one commit.
 *
 * Order of resolution:
 *
 *   1. The first gate, in order, that FAILED, unless an equally or more urgent
 *      gate is still pending. Security pending outranks qa failed, because the
 *      lane is still held by security.
 *   2. The first gate, in order, still PENDING.
 *   3. A failure in a check that names no gate, for example build-test. It
 *      names no stage of its own, but the author still owes work, so the ticket
 *      must not keep sitting in a Waiting stage claiming to be queued.
 *   4. Anything else still pending: nothing decided, leave the ticket alone.
 *   5. Everything passing: `Waiting: Merge`.
 */
export function gateOutcome(
  checks: readonly GateCheck[],
  gates: readonly GateDefinition[] = DEFAULT_GATES,
): GateOutcome {
  if (!checks.length) return { kind: 'none' };
  const seen = checks.map((c) => ({ check: c, state: checkState(c) }));

  let failedAt = -1;
  let failed: GateCheck | undefined;
  let pendingAt = -1;
  let pendingGate: GateDefinition | undefined;
  let pending: GateCheck | undefined;

  for (let index = 0; index < gates.length; index++) {
    const gate = gates[index];
    const matches = seen.filter((s) => gate.test.test(s.check.name));
    if (failedAt === -1) {
      const bad = matches.find((s) => s.state === 'failed');
      if (bad) { failedAt = index; failed = bad.check; }
    }
    if (pendingAt === -1) {
      const waiting = matches.find((s) => s.state === 'pending');
      if (waiting) { pendingAt = index; pendingGate = gate; pending = waiting.check; }
    }
  }

  // A gate that failed hands the ticket back, unless a gate at least as urgent
  // has not answered yet. Two checks inside one gate, one failed and one still
  // running, resolve as failed: work is owed either way.
  if (failed && (pendingAt === -1 || failedAt <= pendingAt)) {
    return { kind: 'clear', gate: gates[failedAt].stage, check: failed.name, conclusion: failed.conclusion ?? '' };
  }
  if (pending && pendingGate) {
    return { kind: 'wait', stage: pendingGate.stage, because: pending.name };
  }

  // No gate is failed or pending. A non-gate failure still means work is owed.
  const other = seen.find((s) => s.state === 'failed');
  if (other) {
    return { kind: 'clear', gate: 'checks', check: other.check.name, conclusion: other.check.conclusion ?? '' };
  }
  if (seen.some((s) => s.state === 'pending')) return { kind: 'none' };
  return { kind: 'wait', stage: STAGE_MERGE, because: 'every check green' };
}

/** True when a status name is one of the Waiting stages. */
export function isWaitingStage(name: string | null | undefined): boolean {
  if (!name) return false;
  const wanted = name.trim().toLowerCase();
  return (WAITING_STAGES as readonly string[]).some((s) => s.toLowerCase() === wanted);
}
