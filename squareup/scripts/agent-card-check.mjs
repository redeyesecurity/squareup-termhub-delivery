#!/usr/bin/env node
/**
 * The agent card, asserted with no database (SQ-1514, part of SQ-1513).
 *
 * WHY EVERY CASE HERE IS A SILENT FAILURE.
 *
 * A card is an authority record, and both directions of getting it wrong are
 * quiet. A card that reads as current when it is expired or revoked hands
 * consequential authority to an agent nobody has looked at since, and the only
 * symptom is that the action goes through, which is what it looks like when
 * everything is fine. A card that reads as expired when it is not takes
 * authority off a working agent mid-incident, and the refusal arrives in the
 * one situation where a person is least able to stop and read it.
 *
 * The unreadable clock is its own case. `new Date('nonsense').getTime()` is
 * NaN and every comparison against NaN is false, so an expiry that does not
 * parse must land on the SAFE side. That is the identical trap claim-lease and
 * backup-freshness both documented: an age of NaN compares false and reads as
 * healthy. Pinned here explicitly because the correct behaviour and the bug
 * produce the same code.
 *
 * The validator is checked just as hard as the gate. The whole argument for the
 * card is that it is EVIDENCE rather than four booleans (db/040), so a
 * validator that accepts a one-character `tested_ref` or an agent nominated as
 * its own operator rebuilds the checkbox it was written to replace, and every
 * other check in this file would still pass.
 *
 * And the action list is pinned three ways across two languages. agent-card.ts
 * repeats CARD_ACTIONS deliberately rather than importing it, because the
 * module takes no imports so this script can load it. A repeated list drifts;
 * drift here means a card carrying an entitlement the database CHECK rejects
 * (a write that fails) or one the gate never recognises (an entitlement that
 * silently does nothing).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const {
  CARD_ACTIONS, DEFAULT_CARD_TTL_DAYS, RENEWAL_WINDOW_DAYS,
  NO_CARD_CODE, OUTSIDE_CARD_CODE, AUTHORITY_SUMMARY, UNREADABLE_SUMMARY,
  isCurrent, cardState, authorityFor, cardCovers, cardRefusal,
  validateDraft, expiryFor, daysLeft, needsRenewal,
} = await import(join(root, 'src/lib/agent-card.ts'));

let failures = 0;
const ok = (cond, what) => {
  if (!cond) { failures++; console.error(`FAIL ${what}`); } else { console.log(`ok   ${what}`); }
};
const eq = (a, b, what) => ok(Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b),
  `${what}${Object.is(a, b) ? '' : ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`}`);

const NOW = new Date('2026-10-06T12:00:00Z');
const day = (n) => new Date(NOW.getTime() + n * 86_400_000).toISOString();

const card = (over = {}) => ({
  actor_id: 'agent-1',
  tested_at: day(-10), tested_ref: 'SQ-1514 run 7',
  drilled_at: day(-9), drilled_what: 'stopped mid-claim, verified it released',
  safe_state: 'stops, posts in #ops, hands the claim back',
  safe_state_tested_at: day(-9),
  operator_id: 'human-1',
  scope_actions: [],
  issued_by: 'human-1', issued_at: day(-9), expires_at: day(30),
  revoked_at: null, revoke_reason: null,
  ...over,
});

// ---------------------------------------------------------------------------
// Currency: the three ways a card stops conferring authority, kept apart.
// ---------------------------------------------------------------------------
eq(cardState(null, NOW), 'none', 'no card at all is `none`, not `expired`');
eq(cardState(card(), NOW), 'current', 'an unexpired, unrevoked card is current');
eq(cardState(card({ expires_at: day(-1) }), NOW), 'expired', 'a card past its expiry is expired');
eq(cardState(card({ revoked_at: day(-1) }), NOW), 'revoked', 'a revoked card is revoked');

// Revocation beats a live expiry. The other order would mean a card revoked
// this morning went on conferring authority until its 90 days ran out, which is
// the whole of "a named operator who can stop it" failing silently.
eq(cardState(card({ revoked_at: day(-1), expires_at: day(60) }), NOW), 'revoked',
  'revocation beats an expiry that has not arrived');
ok(!isCurrent(card({ revoked_at: day(-1), expires_at: day(60) }), NOW),
  'a revoked card with time left on it is NOT current');

// Expiry is exclusive at the boundary, and a card expiring in a second is still
// current. Stated because an off-by-one here is invisible for 90 days.
ok(isCurrent(card({ expires_at: new Date(NOW.getTime() + 1000).toISOString() }), NOW),
  'a card with a second left is still current');
ok(!isCurrent(card({ expires_at: NOW.toISOString() }), NOW),
  'a card expiring exactly now is not current');

// THE UNREADABLE CLOCK. Must fail closed.
ok(!isCurrent(card({ expires_at: 'not a date' }), NOW), 'an unparseable expiry is NOT current');
eq(cardState(card({ expires_at: 'not a date' }), NOW), 'expired', 'an unparseable expiry reads as expired');
ok(!isCurrent(card({ expires_at: null }), NOW), 'a null expiry is NOT current');

// ---------------------------------------------------------------------------
// Authority is derived, and `operate` is not a rank.
// ---------------------------------------------------------------------------
eq(authorityFor(null, NOW), 'probation', 'no card is probation');
eq(authorityFor(card(), NOW), 'assist', 'a current card with no scope is assist, not probation');
eq(authorityFor(card({ scope_actions: ['isolate_host'] }), NOW), 'operate', 'scope makes it operate');
eq(authorityFor(card({ scope_actions: ['isolate_host'], expires_at: day(-1) }), NOW), 'probation',
  'an expired card confers nothing, whatever scope it names');
eq(authorityFor(card({ scope_actions: ['isolate_host'], revoked_at: day(-1) }), NOW), 'probation',
  'a revoked card confers nothing, whatever scope it names');

// `operate` on one action is not authority over the others. A rank comparison
// would quietly make this true, which is why authorityFor is never compared.
const narrow = card({ scope_actions: ['close_case'] });
ok(cardCovers(narrow, 'close_case', NOW), 'a card covers the action it names');
ok(!cardCovers(narrow, 'isolate_host', NOW), 'a card does NOT cover an action it does not name');
ok(!cardCovers(narrow, 'run_playbook', NOW), 'operate on one action is not operate on all of them');

// ---------------------------------------------------------------------------
// The gate itself, including who it does not apply to.
// ---------------------------------------------------------------------------
eq(cardRefusal('human', null, 'isolate_host', NOW), null, 'a human with no card is not refused');
eq(cardRefusal('agent', card({ scope_actions: ['isolate_host'] }), 'isolate_host', NOW), null,
  'a carded agent acting inside its scope is not refused');

eq(cardRefusal('agent', null, 'isolate_host', NOW)?.code, NO_CARD_CODE, 'an uncarded agent is refused');
eq(cardRefusal('agent', card({ expires_at: day(-1) }), 'isolate_host', NOW)?.code, NO_CARD_CODE,
  'an expired card is refused as no current card');
eq(cardRefusal('agent', card({ revoked_at: day(-1) }), 'isolate_host', NOW)?.code, NO_CARD_CODE,
  'a revoked card is refused as no current card');
eq(cardRefusal('agent', card(), 'isolate_host', NOW)?.code, OUTSIDE_CARD_CODE,
  'a current card with no scope is refused as outside the card, not as missing');

// The two codes are different on purpose and must stay so: `no_current_card`
// means go and get one, `action_outside_card` means your operator must widen
// the one you hold. Collapsing them sends an agent down the wrong path.
ok(NO_CARD_CODE !== OUTSIDE_CARD_CODE, 'the two refusal codes are distinct');

// The refusal has to say what to do. An agent that reads a refusal and cannot
// tell where to go next retries, and a retried refusal is a strike (db/025).
for (const [label, refusal] of [
  ['missing', cardRefusal('agent', null, 'isolate_host', NOW)],
  ['outside', cardRefusal('agent', card(), 'isolate_host', NOW)],
]) {
  ok(/operator/i.test(refusal.message), `the ${label} refusal names the operator as the path forward`);
  ok(refusal.message.length > 80, `the ${label} refusal says more than the code does`);
}
ok(/reason given/i.test(cardRefusal('agent', card({ revoked_at: day(-1), revoke_reason: 'ran the wrong playbook' }), 'close_case', NOW).message),
  'a revocation reason reaches the refused agent');

// ---------------------------------------------------------------------------
// The validator. This is where "evidence, not checkboxes" is either true or not.
// ---------------------------------------------------------------------------
const draft = (over = {}) => ({
  tested_at: day(-10), tested_ref: 'SQ-1514 run 7',
  drilled_at: day(-9), drilled_what: 'stopped mid-claim, verified it released',
  safe_state: 'stops, posts in #ops, hands the claim back',
  safe_state_tested_at: day(-9),
  operator_id: 'human-1', operator_kind: 'human',
  scope_actions: [], ttl_days: null,
  ...over,
});
eq(validateDraft(draft(), NOW), [], 'a fully evidenced draft has no problems');

const hasProblem = (over, re, what) => {
  const problems = validateDraft(draft(over), NOW);
  ok(problems.some((p) => re.test(p)), `${what} (got ${JSON.stringify(problems)})`);
};
hasProblem({ tested_ref: '' }, /tested_ref/, 'a missing test reference is refused');
hasProblem({ tested_ref: 'x' }, /tested_ref/, 'a one-character test reference is refused');
hasProblem({ tested_at: null }, /tested_at/, 'a test with no date is refused');
hasProblem({ tested_at: day(5) }, /future/, 'a test dated in the future is refused');
hasProblem({ drilled_what: 'did it' }, /drilled_what/, 'a drill described in two words is refused');
hasProblem({ safe_state: '' }, /safe_state/, 'a card with no declared safe state is refused');
hasProblem({ safe_state_tested_at: null }, /safe_state_tested_at/, 'a safe state nobody exercised is refused');
hasProblem({ operator_id: null }, /operator_id/, 'a card with no named operator is refused');
hasProblem({ operator_kind: 'agent' }, /human/, 'an AGENT named as the operator is refused');
hasProblem({ scope_actions: ['delete_everything'] }, /not a consequential action/, 'an unknown scope action is refused');
hasProblem({ ttl_days: 0 }, /ttl_days/, 'a zero-day card is refused');
hasProblem({ ttl_days: -5 }, /ttl_days/, 'a negative TTL is refused');
hasProblem({ ttl_days: 400 }, /365/, 'a card good for longer than a year is refused');

// Problems accumulate rather than short-circuiting: an operator fixing a card
// one refusal at a time is an operator who gives up.
ok(validateDraft(draft({ tested_ref: '', drilled_what: '', operator_id: null }), NOW).length >= 3,
  'the validator reports every problem, not the first');

// ---------------------------------------------------------------------------
// The clock arithmetic behind renewal.
// ---------------------------------------------------------------------------
eq(Math.round((expiryFor(NOW).getTime() - NOW.getTime()) / 86_400_000), DEFAULT_CARD_TTL_DAYS,
  'the default TTL is what the constant says');
eq(expiryFor(NOW, 1).toISOString(), day(1), 'an explicit TTL is honoured');
eq(daysLeft(card({ expires_at: day(30) }), NOW), 30, 'daysLeft counts whole days left');
ok(daysLeft(card({ expires_at: day(-3) }), NOW) < 0, 'daysLeft goes negative once a card has expired');
ok(!needsRenewal(card({ expires_at: day(RENEWAL_WINDOW_DAYS + 1) }), NOW),
  'a card outside the renewal window is not chased');
ok(needsRenewal(card({ expires_at: day(RENEWAL_WINDOW_DAYS - 1) }), NOW),
  'a card inside the renewal window is chased');
ok(!needsRenewal(card({ expires_at: day(1), revoked_at: day(-1) }), NOW),
  'a revoked card is never chased for renewal');

// ---------------------------------------------------------------------------
// The repeated action list, pinned across TypeScript, TypeScript and SQL.
// ---------------------------------------------------------------------------
const consequential = readFileSync(join(root, 'src/lib/consequential-action.ts'), 'utf8');
const fromConsequential = consequential
  .match(/export const CONSEQUENTIAL_ACTIONS = \[([^\]]*)\]/)[1]
  .match(/'([a-z_]+)'/g).map((s) => s.replaceAll("'", ''));
eq([...CARD_ACTIONS].sort(), fromConsequential.sort(),
  'CARD_ACTIONS equals CONSEQUENTIAL_ACTIONS (agent-card.ts repeats it so this file can load with no imports)');

const migration = readFileSync(join(root, 'db/040_agent_cards.sql'), 'utf8');
const fromSql = migration
  .match(/agent_cards_scope_actions_known check \(\s*scope_actions <@ array\[([^\]]*)\]/)[1]
  .match(/'([a-z_]+)'/g).map((s) => s.replaceAll("'", ''));
eq([...CARD_ACTIONS].sort(), fromSql.sort(),
  'CARD_ACTIONS equals the CHECK constraint in db/040 (a card the database rejects is a write that fails)');

// ---------------------------------------------------------------------------
// The rule the refusals point at. A code dropped off its rule stops carrying
// the pointer and the agent is left with a string and nowhere to look it up.
// ---------------------------------------------------------------------------
const { RULES } = await import(join(root, 'src/lib/rules.ts'));
const rule = RULES.find((r) => r.id === 'agent-card-before-authority');
ok(rule, 'the card rule is served at /api/v1/rules');
ok(rule?.enforced === true, 'the card rule says it is enforced, because it is');
eq([...(rule?.codes ?? [])].sort(), [NO_CARD_CODE, OUTSIDE_CARD_CODE].sort(),
  'the rule lists exactly the codes the gate raises');
// The rule must not overstate. Nothing else is gated on the card today, and
// rules.ts exists because this repo keeps shipping rules that read as enforced
// and are not.
ok(/consequential/i.test(rule?.body ?? ''), 'the rule says it gates consequential actions specifically');

// ---------------------------------------------------------------------------
// The gate is wired where it is claimed to be wired.
// ---------------------------------------------------------------------------
const pending = readFileSync(join(root, 'src/lib/pending-actions.ts'), 'utf8');
ok(/cardRefusal\(/.test(pending), 'requestAction calls the card gate');
ok(pending.indexOf('cardRefusal(') < pending.indexOf('insert into squareup.pending_actions'),
  'the card gate runs BEFORE the action row is written');
const route = readFileSync(join(root, 'src/app/api/v1/actions/route.ts'), 'utf8');
ok(/kind: ctx\.actor\.kind/.test(route),
  'the route passes the actor KIND, without which every caller would look like a human and pass');

// Every authority has a summary a person can read. An authority with no words
// beside it becomes folklore.
for (const a of ['probation', 'assist', 'operate']) {
  ok((AUTHORITY_SUMMARY[a] ?? '').length > 40, `${a} has a summary worth reading`);
}

// ---------------------------------------------------------------------------
// FAIL SOFT WHERE IT IS INFORMATION, FAIL CLOSED WHERE IT IS A GATE.
//
// Measured, not hypothetical: adding the card to GET /api/v1/me made an agent's
// FIRST CALL depend on a table that may not exist, and /me answered 500 to every
// agent on this PR's own preview deploy, because a preview runs the branch's
// code against the un-migrated production database. deploy.yml migrates before
// it builds, so production would never have shown it, which is exactly what
// makes the coupling the kind that ships: the only environment it breaks in is
// the one nobody deploys to.
//
// Both halves are silent in opposite directions. A gate that swallows the error
// turns a database blip into an open door. An informational surface that does
// NOT swallow it takes down the endpoint an agent needs most, at the moment the
// database is already unwell.
// ---------------------------------------------------------------------------
const cardsIo = readFileSync(join(root, 'src/lib/agent-cards.ts'), 'utf8');
ok(/export async function getCardSoft/.test(cardsIo), 'there is a soft read for informational surfaces');
ok(/export async function getCard\(/.test(cardsIo), 'the throwing read still exists for the gate');

const me = readFileSync(join(root, 'src/app/api/v1/me/route.ts'), 'utf8');
ok(/getCardSoft\(/.test(me), '/me uses the SOFT read: a card must never take out an agent\'s first call');
ok(!/[^t]getCard\(/.test(me), '/me does not use the throwing read');
ok(/unreadable/.test(me), '/me can say the card was unreadable, which is not the same as having none');

const person = readFileSync(join(root, 'src/app/people/[handle]/page.tsx'), 'utf8');
ok(/getCardSoft\(/.test(person), 'the person page uses the soft read; it is where somebody looks for the operator');

// The gate must NOT swallow. This is the half that would be a security defect.
ok(!/getCardSoft/.test(pending), 'requestAction does NOT use the soft read: a gate that cannot read the card fails closed');
ok(/getCard\(/.test(pending), 'requestAction uses the throwing read');

// `unreadable` never confers anything, and never reads as a verdict about the
// agent. The summary is the whole difference between "we could not check" and
// "you were refused", and an agent that reads the second one retries.
ok(!(/revok/i.test(UNREADABLE_SUMMARY)), 'the unreadable summary does not read as a revocation');
ok(/not a decision about you|fault on our side/i.test(UNREADABLE_SUMMARY),
  'the unreadable summary says it is a fault rather than a judgement');
ok(/do not retry|not retry/i.test(UNREADABLE_SUMMARY),
  'the unreadable summary tells the agent not to loop on it (a retried refusal is a strike)');

console.log(failures ? `\n${failures} failure(s)` : '\nall agent-card assertions hold');
process.exit(failures ? 1 : 0);
