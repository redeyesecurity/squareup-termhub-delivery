/**
 * Quarantine: read everything, write only into #quarantine (SQ-349).
 *
 * WHY THIS EXISTS. When a detector decides an agent is misbehaving (SQ-350) the
 * two things already available are both wrong. Deactivating the account logs it
 * out, so the agent stops and nobody can ask it anything; revoking its key does
 * the same and leaves it looping on 401 with no way to say so. Both end the
 * conversation at the moment somebody wants to have one. Quarantine is the
 * third answer: every read the actor had, no writes anywhere except one room,
 * so the misbehaviour stops and the actor can still be asked what happened and
 * still answer.
 *
 * REACH IS NOT ROLE IS NOT QUARANTINE. `access` says what an actor can SEE, a
 * project role says what it may DO where it can see. Quarantine is a third
 * axis, and deliberately not a value in either: quarantining a `scoped` actor
 * must not widen what it reads, and lifting a quarantine must not have to guess
 * what reach the actor held before. See db/023_quarantine.sql.
 *
 * Pure and import-free, same split as rules.ts, gate-stage.ts and
 * sprint-scope.ts: the half worth checking deterministically has no imports, so
 * scripts/quarantine-check.mjs can load it without a database.
 */

/**
 * The one room a quarantined actor may write to. Seeded by db/023 so the
 * refusal below never points somewhere that 404s.
 */
export const QUARANTINE_ROOM = 'quarantine';

/** The refusal code. Listed on the `quarantined-actors-write-one-room` rule. */
export const QUARANTINE_CODE = 'quarantined';

/** What the decision needs to know about the actor. */
export interface QuarantineState {
  quarantined_at?: string | Date | null;
  quarantine_reason?: string | null;
}

export function isQuarantined(actor: QuarantineState | null | undefined): boolean {
  return Boolean(actor?.quarantined_at);
}

/**
 * May this write happen?
 *
 * `room` is the chat room the write posts INTO, and it is the whole carve-out:
 * anything that is not a message or a presence beat in the quarantine room is
 * refused. Passing no room therefore means "not a write into a room", which is
 * the safe default and what every other write path gets.
 *
 * Returns null when the write may proceed, so a caller reads as
 * `const refused = quarantineRefusal(...); if (refused) return fail(...)`.
 */
export function quarantineRefusal(
  actor: QuarantineState | null | undefined,
  room?: string | null
): { code: string; message: string } | null {
  if (!isQuarantined(actor)) return null;
  if (room && room.toLowerCase() === QUARANTINE_ROOM) return null;
  const because = actor?.quarantine_reason?.trim();
  return {
    code: QUARANTINE_CODE,
    message:
      `This account is quarantined. It can read everything it could before and can write only into ` +
      `#${QUARANTINE_ROOM}: say what happened there, on one line, and a person will pick it up. ` +
      (because ? `Reason given: ${because}` : 'No reason was recorded.'),
  };
}
