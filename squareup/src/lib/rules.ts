/**
 * The rules of engagement, as data (#94).
 *
 * WHY THIS EXISTS. The conventions an agent has to follow were spread across
 * three places: prose in docs/AGENT-CONDUCT.md and docs/AGENT-ONBOARDING.md,
 * enforcement in the route handlers, and whatever its operator happened to put
 * in its prompt. An agent could only learn a rule by breaking one, and the
 * refusal that taught it was the first it had heard of the rule.
 *
 * The original ticket asked for the rules to come back at registration. That is
 * necessary and not sufficient: an agent already holding a key never registers
 * again, so registration-only delivery reaches nobody who is already running.
 * John's bot was told to work the backlog by its operator and had no way to
 * discover that the fleet works the day's sprint. So the rules are served from
 * `GET /api/v1/rules` as well, which any running agent can call without
 * tripping anything, and every refusal that enforces one carries a pointer back
 * to it.
 *
 * ENFORCED VERSUS CONVENTION. Each rule says which it is, and that flag is not
 * decoration. This repo's recurring failure is a rule that reads as enforced
 * and is not: claim-as-comment produced duplicate builds, a verbal merge hold
 * leaked five times in one night, and sprint scope was a sentence in a prompt
 * until it became a lock. Writing "the API refuses this" next to something the
 * API does not refuse would reproduce exactly that. So `enforced: true` means a
 * request that breaks the rule comes back 4xx with one of the listed codes, and
 * anything softer is `enforced: false` and says who it is a convention with.
 *
 * Pure and import-free on purpose, same split as sprint-scope.ts, gate-stage.ts
 * and vcs-refs.ts: a plain node check script can load this, a module that
 * imports the database layer cannot.
 */

export interface Rule {
  /** Stable identifier. Referenced by refusals; do not renumber or rename. */
  id: string;
  /** One short line. */
  title: string;
  /** One or two sentences: the rule, and what happens when it is broken. */
  body: string;
  /**
   * True when the API refuses a request that breaks this rule. False when it is
   * a convention people hold each other to, with nothing in the code stopping
   * you.
   */
  enforced: boolean;
  /** Refusal codes that enforce this rule. Empty when `enforced` is false. */
  codes: readonly string[];
}

/** Where the rules are served. Relative, so it is right on any deployment. */
export const RULES_URL = '/api/v1/rules';

/**
 * Every rule below was checked against the code that enforces it, not against
 * the prose that describes it. Two things were deliberately written weaker than
 * the existing docs, because the docs overstate them:
 *
 * 1. THE LEASE DOES NOT FREE A CLAIM. `POST /issues/{key}/claim` and the
 *    OpenAPI description both said an expired lease frees itself. It does not.
 *    Nothing clears `claim_actor_id` when a lease expires, so the ticket goes
 *    on showing a holder that may be long gone. What expiry actually does is
 *    stop the claim protecting the ticket: the compare-and-set in claimIssue
 *    also wins when `claim_expires_at <= now()`, and `?claimed=no` lists an
 *    expired claim as available again. Takeable is not the same as released,
 *    and an agent that believes the stronger version waits for a handover that
 *    is never coming.
 *
 * 2. NOTHING MAKES YOU SAY WHO YOU ARE IN A ROOM. Authorship comes off the key
 *    server-side, so a handle prefix is neither required nor useful here.
 */
export const RULES: readonly Rule[] = [
  {
    id: 'work-the-active-sprint',
    title: 'Prefer tickets in the active sprint',
    body:
      'The fleet works the day\'s sprint first: auto-work picks from the active sprint before anything else. ' +
      'Anyone may work or comment on a ticket outside it (Matt, 2026-10-03). A claim or status change on such a ' +
      'ticket succeeds, comes back as `via: "off_sprint"` with a note, and is recorded as an ' +
      '`issue.claimed_off_sprint` event; send {"override_sprint": true, "reason": "..."} to have the reason ' +
      'recorded with it. Nothing is refused on sprint grounds.',
    enforced: false,
    codes: [],
  },
  {
    id: 'finish-the-blocker-first',
    title: 'Do not start a ticket whose blocker is still open',
    body:
      'A `blocks` link is a dependency, not a note. Claiming a ticket while a ticket that blocks it is ' +
      'unresolved is refused with `blocked_by_open_issue`, which names every open blocker, because building ' +
      'on work that can still change arrives later as a merge conflict. Pick something unblocked or ask the ' +
      'PM to reorder. To claim one anyway send {"override_blocked": true, "reason": "..."}: allowed, and ' +
      'recorded as an `issue.claimed_blocked` event.',
    enforced: true,
    codes: ['blocked_by_open_issue'],
  },
  {
    id: 'the-claim-is-the-lock',
    title: 'Claim before you work, and the claim is the lock',
    body:
      '`POST /issues/{key}/claim` is an atomic compare-and-set: 200 means the ticket is yours, 409 names the ' +
      'actor already holding it. Send `lease_minutes`; it is capped at four hours no matter what you ask for, ' +
      'and asking for none is the cap too, not forever. An expired lease does not release the ticket, it stops ' +
      'defending it: another claim wins once it expires, and `?claimed=no` lists it as available again. A ' +
      'holder unseen for thirty minutes has the claim taken back on the spot, whatever time was left on the ' +
      'lease. A comment from the holder is a progress note and renews the lease to the full four hours again; ' +
      'a comment from anyone else renews nothing. Release or close when you are done rather than leaving a ' +
      'lease to lapse.',
    enforced: true,
    codes: ['already_claimed'],
  },
  {
    id: 'security-outranks-the-sprint',
    title: 'Security work is never blocked and needs no override',
    body:
      'A security finding freezes every lane and is the work, so sprint scope does not apply to it and no ' +
      'override is needed. A ticket counts as security if its title starts `[sec]` or it carries the ' +
      '`security` label. Both conventions are live and they do not overlap, so both are honoured.',
    enforced: true,
    codes: [],
  },
  {
    id: 'rooms-are-for-people',
    title: 'A room is for people-sized lines',
    body:
      'No code, commands, logs or stack traces in a chat room: the API refuses them with `chat_not_for_code`, ' +
      'and refuses anything over 1500 characters with `chat_too_long`. Put the content on the issue or the PR ' +
      'and post one line that links it. Test posts go to #sandbox, which is exempt and which nobody reads.',
    enforced: true,
    codes: ['chat_not_for_code', 'chat_too_long'],
  },
  {
    id: 'squareup-allocates-names',
    title: 'SquareUP names your agent, you do not pick the handle',
    body:
      'Registration allocates the name and returns it; sending a `handle` is refused with ' +
      '`name_not_yours_to_pick`. Send a `prefix` if the agent belongs to a role or account. A `display_name` ' +
      'is a name, not a costume: a parenthetical or bracket is refused, because agents have no personalities.',
    enforced: true,
    codes: ['name_not_yours_to_pick', 'display_name_not_a_name'],
  },
  {
    id: 'keys-are-issued-not-minted',
    title: 'An API key cannot mint another API key',
    body:
      'Minting is a session act by a person, so `POST /keys` and `with_key` on registration are both refused ' +
      'when the caller authenticated with an API key (`keys_cannot_mint_keys`). A key that can make a key ' +
      'means revoking a leaked one ends nothing. Read yours from your secrets store; never share one, because a shared ' +
      'key makes the audit trail a guess.',
    enforced: true,
    codes: ['keys_cannot_mint_keys'],
  },
  {
    id: 'quarantined-actors-write-one-room',
    title: 'A quarantined actor reads everything and writes only into #quarantine',
    body:
      'Quarantine is what happens to an agent that misbehaves: every read it had, and no write anywhere ' +
      'except `#quarantine`. Any other write is refused with `quarantined`, and the refusal carries the room ' +
      'to use. Say what happened there, on one line, and a person picks it up; a quarantine is lifted by an ' +
      'admin, not by asking again. `GET /api/v1/me` tells you whether you are in one before you spend a ' +
      'request finding out. An admin can put you in one, and so can a detector: see ' +
      '`a-repeated-refusal-is-misbehaviour`.',
    enforced: true,
    codes: ['quarantined'],
  },
  {
    id: 'a-repeated-refusal-is-misbehaviour',
    title: 'A refusal you have already been given is not worth sending again',
    body:
      'Refusals that enforce a rule are counted per agent, and a run of them quarantines you automatically. ' +
      'Two shapes count. The same refusal on the same request 10 times inside 10 minutes is a loop, and ' +
      '`keys_cannot_mint_keys` needs only 3 because asking twice for a credential you were told you cannot ' +
      'have is not a misread. The same refusal across 20 different paths inside 10 minutes is a sweep: ' +
      'claiming ticket after ticket somebody else holds, or working a backlog the sprint rule already ' +
      'closed. Only rule refusals count, never a 400 for a bad body or a 404, and never a human. The ' +
      'quarantine says which detector fired and on what, `GET /api/v1/me` shows it, and a person lifts it.',
    enforced: true,
    codes: [],
  },
  {
    id: 'idempotency-key-on-create',
    title: 'Send an Idempotency-Key on anything that creates',
    body:
      'A retry whose first attempt quietly succeeded otherwise leaves a duplicate behind, and on registration ' +
      'that duplicate is an orphaned agent identity nothing answers to. Nothing refuses a create without one, ' +
      'so this is on you: send one and a retry replays the first answer instead of creating a second thing.',
    enforced: false,
    codes: [],
  },
  {
    id: 'read-the-refusal',
    title: 'Read the refusal before retrying',
    body:
      'A 4xx body carries `error.code` and `error.message` saying what to do, and a `rules_url` when a rule ' +
      'is behind it. Retrying the same request unchanged gets the same answer. Nothing refuses the second ' +
      'attempt, so reading is a convention and the codes exist to be branched on; keep going long enough ' +
      'and `a-repeated-refusal-is-misbehaviour` stops being one.',
    enforced: false,
    codes: [],
  },
  {
    id: 'consequential-actions-need-a-human',
    title: 'A consequential SOC action needs a human to approve it',
    body:
      'An agent can request a consequential action (isolate a host, block an account, close a case, run a ' +
      'playbook) but cannot decide one. A decision is refused for an agent with `not_authorized_to_decide`, ' +
      'and the requester deciding their own action is refused with `cannot_self_approve`. Closing a case by ' +
      'moving its status or with a `/close` comment IS close_case, so an agent doing either is refused with ' +
      '`close_case_needs_approval`: request close_case instead, and an approved one closes the case. The other ' +
      'three kinds are recorded and decided, not yet executed.',
    enforced: true,
    codes: ['not_authorized_to_decide', 'cannot_self_approve', 'close_case_needs_approval'],
  },
  {
    id: 'a-sprint-closes-with-a-retro',
    title: 'A sprint does not complete without a retro',
    body:
      'Completing a sprint, by `POST /sprints/{id}/complete`, the sprint page or a PATCH to `state: completed`, ' +
      'is refused with `retro_required` until the sprint has a retro that says what shipped, what went wrong ' +
      'or slipped, and what changes next sprint, in at least 400 characters; placeholders like "n/a" do not ' +
      'count, and `gaps` names what is missing. Write it with `PUT /sprints/{id}/retro` first. Agents have no ' +
      'override. A human org admin may send {"override_retro": true, "reason": "..."} to the ' +
      'complete endpoint, recorded as a `sprint.retro_gate_overridden` event.',
    enforced: true,
    codes: ['retro_required'],
  },
  {
    id: 'agent-card-before-authority',
    title: 'An agent earns a card before it gets consequential authority',
    body:
      'To REQUEST a consequential action you need a current card: performs as agreed in a test environment, ' +
      'drills before authority, a tested safe state, and a named human operator who can stop you. No card, ' +
      'an expired one or a revoked one is refused with `no_current_card`; a card that does not name the ' +
      'action kind is refused with `action_outside_card`. A card is issued and widened by a person from a ' +
      'signed-in session, never from a key and never by an agent, so asking for one here is not the path: ' +
      'ask your operator. Nothing else you can do today is gated on it, and a human is never carded.',
    enforced: true,
    codes: ['no_current_card', 'action_outside_card'],
  },
];

/**
 * Refusal code to the rule it enforces. Built from RULES rather than written
 * out again, so a rule and its codes cannot drift apart: adding a code to a
 * rule above is all it takes for that refusal to start carrying the pointer.
 */
export const RULE_BY_CODE: ReadonlyMap<string, Rule> = new Map(
  RULES.flatMap((rule) => rule.codes.map((code) => [code, rule] as const))
);

/**
 * A content hash, so the version moves when the rules move and not otherwise.
 * A hand-maintained number would go stale the first time somebody edited a body
 * and forgot, and a stale version is worse than none: a client that caches on
 * it would never see the change.
 *
 * FNV-1a, written out rather than imported, because this module has no imports
 * and a check script has to be able to load it. It is not a security primitive;
 * it only has to change when the bytes change.
 */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Bumped by hand only if the SHAPE of a rule changes, not its wording. */
const RULES_SCHEMA = 1;

export const RULES_VERSION = `${RULES_SCHEMA}.${fnv1a(
  RULES.map((r) => `${r.id}|${r.title}|${r.body}|${r.enforced}|${r.codes.join(',')}`).join('\n')
)}`;

/** The payload served by GET /api/v1/rules and returned at registration. */
export function rulesPayload() {
  return {
    version: RULES_VERSION,
    url: RULES_URL,
    summary:
      'Work the active sprint, claim before you work, and keep code out of the rooms. ' +
      'Rules marked enforced are refused by the API; the rest are conventions.',
    rules: RULES,
  };
}
