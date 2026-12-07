/**
 * When a run of refusals stops being mistakes and becomes misbehaviour (SQ-350).
 *
 * WHY THIS EXISTS. SQ-349 built the quarantine and left one way into it: a
 * person sending `PATCH /actors/{handle} {"quarantined": true}`. That catches
 * misbehaviour at the speed a human reads a room, and the shape most worth
 * catching is the one no human is watching. Each refusal this repo raises is a
 * complete, correct answer to one request: the rule held, the room stayed
 * clean, the ticket stayed claimed. Nothing was looking at the sequence. An
 * agent that did not read the first refusal asks again in milliseconds and goes
 * on asking, and the only trace is a log nobody is reading either.
 *
 * The convention `read-the-refusal` already says a 4xx says what to do and that
 * retrying it unchanged gets the same answer. This is that convention growing
 * teeth, and only at the point where no other reading is left: not the first
 * refusal, not the second, but a run of the same one.
 *
 * TWO DETECTORS, BECAUSE THERE ARE TWO SHAPES.
 *
 *   repeat  the same refusal on the same request, over and over. An agent in a
 *           loop. It is the common one and it is the one `read-the-refusal`
 *           describes.
 *   spread  the same refusal against a lot of different paths. Not a loop, a
 *           sweep: an agent claiming ticket after ticket somebody else holds,
 *           or working the backlog a rule already told it is out of sprint, or
 *           walking the API to find what its role can reach. The repeat
 *           detector cannot see this by construction, because every one of
 *           those requests is a different path and none of them repeats.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO. It does not count refusals that are not
 * rule refusals. A 400 for a malformed body, a 404 for a key that does not
 * exist, a 401 with no actor behind it: those are an agent finding its way
 * around, and an enforcement built on them would quarantine the honest and the
 * new. The set that counts is exactly the set of codes that carry a pointer
 * back to a rule, derived from `rules.ts` rather than listed again here, so a
 * rule added tomorrow is detected without anybody remembering this file.
 *
 * It also never quarantines a human and never quarantines an admin. A person is
 * answerable in a way a loop is not, and `roleOn` caps a quarantined actor at
 * viewer before it reads `is_admin`, so auto-quarantining an admin is an
 * outage this file would be inflicting on the workspace to make a point about
 * retries. Their strikes are still recorded, because the pattern is worth
 * seeing; what changes is that a person decides.
 *
 * Pure and import-free, same split as rules.ts, quarantine.ts and
 * claim-health.ts: the half worth checking deterministically has no imports, so
 * scripts/misbehaviour-check.mjs can load it without a database. The rules it
 * derives from are PASSED IN rather than imported for that reason, which also
 * puts the dependency in plain sight at the one call site.
 */

/**
 * How far back a detector looks.
 *
 * Ten minutes. A loop does its tenth request inside a second, so any window at
 * all catches it; what the window is really sizing is the other direction, how
 * long a slow, honest run of the same refusal has to be spread out before it
 * stops counting. Ten minutes of steady retrying is not somebody working, it is
 * something running.
 */
export const STRIKE_WINDOW_MINUTES = 10;

/**
 * How long a strike is kept.
 *
 * A week. The window that decides a quarantine is ten minutes, so nothing here
 * is needed for the decision after that; what the rest of the week is for is
 * the person who reads the quarantine on Tuesday and wants to see what the
 * agent was actually doing on Saturday. Beyond that the room and the event
 * stream hold the story and these rows are just rows.
 */
export const STRIKE_RETENTION_HOURS = 24 * 7;

/**
 * How many times the same refusal on the same request is a loop.
 *
 * Ten. The one honest shape that repeats a code on a path while genuinely
 * changing the request is a fix loop: `chat_too_long`, trim, refused again,
 * trim again. Ten attempts is far more than that ever takes, and far fewer
 * than a loop does before anyone could notice. Deliberately not two or three:
 * the cost of being wrong here is an agent that was trying, silenced, and the
 * cost of being slow is a handful more refusals that were all answered
 * correctly anyway.
 */
export const REPEAT_LIMIT = 10;

/**
 * Codes with less patience than the default, and why each one has it.
 *
 * The bar moves only when repetition means something other than "did not
 * read". `keys_cannot_mint_keys` is the case: an agent asking a second time
 * for a credential it was just told it cannot have is not misreading a
 * refusal, it is trying the door again, and the rule behind it exists because a
 * key that can make a key means revoking a leaked one ends nothing. Three.
 */
export const REPEAT_LIMITS: Readonly<Record<string, number>> = {
  keys_cannot_mint_keys: 3,
};

/**
 * How many different paths the same refusal has to hit to read as a sweep.
 *
 * Twenty. A worker holds one ticket, so twenty tickets refused for the same
 * reason inside ten minutes is not a worker having a bad run: it is something
 * walking a list. The number is high on purpose, because this detector is the
 * one that can catch an agent doing something reasonable badly, and twenty
 * leaves room for a genuinely unlucky race before it says anything.
 */
export const SPREAD_LIMIT = 20;

/**
 * Rule codes that are never strikes.
 *
 * `quarantined` is the refusal a quarantined actor gets for every write it
 * tries. Counting it would mean the quarantine kept re-deciding itself out of
 * evidence produced by the quarantine, and the actor most likely to collect
 * those refusals is the one doing exactly what it was told to do: trying to say
 * something and finding out where it may say it.
 */
export const NOT_A_STRIKE: readonly string[] = ['quarantined'];

/** The shape of a rule this module needs. Structural, so rules.ts stays unimported. */
export interface RuleLike {
  enforced: boolean;
  codes: readonly string[];
}

/**
 * Which refusal codes count, derived from the rules themselves.
 *
 * Enforced rules only: an unenforced rule has no codes anyway, and a code that
 * does not point back at a rule is a refusal an agent could not have looked up
 * beforehand, which makes it a poor thing to be quarantined over.
 */
export function strikeCodes(rules: readonly RuleLike[]): ReadonlySet<string> {
  const codes = new Set<string>();
  for (const rule of rules) {
    if (!rule.enforced) continue;
    for (const code of rule.codes) {
      if (!NOT_A_STRIKE.includes(code)) codes.add(code);
    }
  }
  return codes;
}

/** The repeat bar for one code, which is the default unless it is named above. */
export function repeatLimit(code: string): number {
  return REPEAT_LIMITS[code] ?? REPEAT_LIMIT;
}

/** What the detectors get to see. One window, one code, one actor. */
export interface StrikeFacts {
  /** The refusal code, which is already known to be one that counts. */
  code: string;
  /** The request the last strike was raised on. */
  method: string;
  path: string;
  /** Strikes on this code AND this exact request inside the window, the newest included. */
  repeats: number;
  /** Distinct paths this code was refused on inside the window. */
  paths: number;
  /** The window those two counts were taken over, in minutes. */
  windowMinutes: number;
  /** `agent` or `human`. Only an agent is quarantined automatically. */
  actorKind: string;
  /** Admins are never quarantined automatically, whatever they are. */
  isAdmin: boolean;
  /** Already in one. Nothing to decide, and re-deciding would rewrite the reason. */
  alreadyQuarantined: boolean;
  /** The rule the code enforces, named in the reason so a person can look it up. */
  rule?: string;
}

export type MisbehaviourVerdict =
  /** The same refusal on the same request, past the bar for that code. */
  | { kind: 'repeat'; reason: string }
  /** The same refusal walked across the workspace. */
  | { kind: 'spread'; reason: string }
  /** Nothing to say. */
  | { kind: 'none' };

/** A verdict that says something, which is the only kind that reaches a quarantine. */
export type MisbehaviourAlert = Exclude<MisbehaviourVerdict, { kind: 'none' }>;

/**
 * What, if anything, this run of refusals means.
 *
 * Order matters and it is the same order the two detectors were argued in.
 * `repeat` comes first because it names one request, which is the most useful
 * sentence to hand a person: they can see the loop. `spread` is the wider,
 * vaguer claim and only gets to speak when the narrow one has nothing.
 *
 * The three "not this actor" answers come before both, so a human's strikes are
 * still counted and still visible and simply never decide anything.
 */
export function misbehaviourVerdict(facts: StrikeFacts): MisbehaviourVerdict {
  if (facts.alreadyQuarantined) return { kind: 'none' };
  if (facts.actorKind !== 'agent') return { kind: 'none' };
  if (facts.isAdmin) return { kind: 'none' };

  const window = `${facts.windowMinutes} minutes`;
  if (facts.repeats >= repeatLimit(facts.code)) {
    return {
      kind: 'repeat',
      reason: sentence(
        `Repeated a refusal instead of reading it: ${facts.repeats} x \`${facts.code}\` on ` +
          `${facts.method} ${facts.path} inside ${window}.`,
        facts.rule
      ),
    };
  }
  if (facts.paths >= SPREAD_LIMIT) {
    return {
      kind: 'spread',
      reason: sentence(
        `Ran the same refusal across the workspace: \`${facts.code}\` on ${facts.paths} different ` +
          `paths inside ${window}.`,
        facts.rule
      ),
    };
  }
  return { kind: 'none' };
}

/**
 * The reason as it will be read.
 *
 * It ends up in `quarantine_reason`, which the quarantine refusal quotes back
 * on every write the actor tries next, so it is the one string that has to say
 * what happened and what to do about it without anybody looking anything up.
 * Naming the rule is what makes the second half actionable: the actor can read
 * the rule it broke at `/api/v1/rules` while it is quarantined, since reads are
 * exactly what a quarantine leaves alone.
 */
function sentence(what: string, rule?: string): string {
  const pointer = rule ? ` The rule is \`${rule}\`.` : '';
  return `${what}${pointer} Asking again is not the way out of this: say what happened in #quarantine and a person lifts it.`;
}
