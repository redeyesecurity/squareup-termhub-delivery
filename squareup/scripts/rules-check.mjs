#!/usr/bin/env node
/**
 * The rules of engagement, checked deterministically (#94).
 *
 * Two failure modes here are silent, which is why they are asserted rather than
 * trusted. A rule that claims to be enforced when nothing refuses it teaches an
 * agent something false, and that is the exact mistake this repo keeps making:
 * claim-as-comment, the verbal merge hold, sprint scope as a prompt line. And a
 * refusal that stops carrying its pointer back to the rules leaves an agent
 * exactly where it started, with a code and nowhere to look it up.
 *
 *   node --experimental-strip-types scripts/rules-check.mjs
 */
import { readFileSync } from 'node:fs';
import { RULES, RULES_URL, RULES_VERSION, RULE_BY_CODE, rulesPayload } from '../src/lib/rules.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// --- every rule is well formed ---------------------------------------------
check('there is at least one rule', RULES.length > 0, `(${RULES.length})`);

check('every rule has a non-empty id, title and body',
  RULES.every((r) => r.id?.trim() && r.title?.trim() && r.body?.trim()));

check('every rule id is kebab-case and stable-looking',
  RULES.every((r) => /^[a-z][a-z0-9-]*[a-z0-9]$/.test(r.id)),
  '(ids are referenced by refusals, so they cannot be prose)');

const ids = RULES.map((r) => r.id);
check('rule ids are unique', new Set(ids).size === ids.length);

check('every rule says whether it is enforced',
  RULES.every((r) => typeof r.enforced === 'boolean'));

check('every rule carries a codes array',
  RULES.every((r) => Array.isArray(r.codes)));

// --- enforced means enforced -----------------------------------------------
// A rule flagged enforced with no code behind it is the failure this file
// exists to catch, EXCEPT where the enforcement is not a refusal of the request
// that breaks it. There are two of those and they are opposite ends of the
// same idea: security tickets are let THROUGH the sprint lock, so there is no
// code to name, and repeating a refusal is enforced by what happens NEXT, a
// quarantine, so the code the caller eventually sees is `quarantined` and it
// already belongs to the quarantine rule (SQ-350).
const NO_CODE_OF_ITS_OWN = new Set([
  'security-outranks-the-sprint',
  'a-repeated-refusal-is-misbehaviour',
]);

check('an enforced rule names the codes that enforce it, unless it refuses nothing itself',
  RULES.every((r) => !r.enforced || r.codes.length > 0 || NO_CODE_OF_ITS_OWN.has(r.id)));

check('a convention claims no enforcement codes',
  RULES.every((r) => r.enforced || r.codes.length === 0),
  '(codes on an unenforced rule would read as a promise the API does not keep)');

check('at least one rule is honestly marked convention rather than enforced',
  RULES.some((r) => !r.enforced),
  '(if everything claimed enforcement, the flag would be decoration)');

// --- the code lookup --------------------------------------------------------
check('every code maps back to the rule that listed it',
  RULES.every((r) => r.codes.every((c) => RULE_BY_CODE.get(c)?.id === r.id)));

const allCodes = RULES.flatMap((r) => r.codes);
check('no code enforces two different rules', new Set(allCodes).size === allCodes.length,
  '(an ambiguous pointer sends an agent to the wrong rule)');

// --- the version ------------------------------------------------------------
check('the version is schema.hash shaped', /^\d+\.[0-9a-f]{8}$/.test(RULES_VERSION), RULES_VERSION);

check('the version is stable across calls', RULES_VERSION === rulesPayload().version);

// The point of a content hash is that editing a rule moves it. Recompute over a
// mutated copy the same way rules.ts does, and require a different answer.
const fnv1a = (input) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
};
const digest = (rules) =>
  fnv1a(rules.map((r) => `${r.id}|${r.title}|${r.body}|${r.enforced}|${r.codes.join(',')}`).join('\n'));

check('the version hash matches the rules it is derived from',
  RULES_VERSION.endsWith(digest(RULES)));

const edited = RULES.map((r, i) => (i === 0 ? { ...r, body: `${r.body} extra sentence.` } : r));
check('editing a rule body changes the version',
  digest(edited) !== digest(RULES),
  '(a version that did not move would let a client cache stale rules forever)');

const reordered = [...RULES].reverse();
check('reordering the rules changes the version',
  digest(reordered) !== digest(RULES));

// --- the payload ------------------------------------------------------------
const payload = rulesPayload();
check('the payload carries version, url, summary and rules',
  typeof payload.version === 'string'
  && payload.url === RULES_URL
  && Boolean(payload.summary?.trim())
  && Array.isArray(payload.rules));

check('the payload serialises to JSON without loss',
  JSON.parse(JSON.stringify(payload)).rules.length === RULES.length);

// --- anti-stale: refusals must carry the pointer ----------------------------
// fail() derives the pointer from RULE_BY_CODE, so the wiring these assert is
// "the code is still listed on a rule" rather than "somebody edited the call
// site". If a refusal code stops being listed, its 4xx silently loses the
// pointer and nothing else would notice.
const MUST_POINT = [
  'chat_not_for_code',
  'chat_too_long',
  'name_not_yours_to_pick',
  'keys_cannot_mint_keys',
  'quarantined',
  'not_authorized_to_decide',
  'cannot_self_approve',
  'close_case_needs_approval',
];
for (const code of MUST_POINT) {
  check(`\`${code}\` points at a rule`, RULE_BY_CODE.has(code), `-> ${RULE_BY_CODE.get(code)?.id ?? 'NOTHING'}`);
}

const api = readFileSync(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
check('fail() attaches the pointer centrally rather than per call site',
  api.includes('RULE_BY_CODE') && api.includes('rules_url'),
  '(per-call-site wiring is how the next refusal ships without one)');

check('fail() spreads `extra` last so a caller can still override',
  /rules_url: RULES_URL \}\s*:\s*\{\}\),\s*\.\.\.\(extra/s.test(api));

// Every code named in a refusal that enforces a rule should be reachable from
// the rules, so this catches a rule being deleted while its refusal lives on.
const referenced = RULES.filter((r) => r.enforced).flatMap((r) => r.codes);
check('every enforced code is non-empty and lower_snake',
  referenced.every((c) => /^[a-z][a-z0-9_]*$/.test(c)), `(${referenced.length} codes)`);

// --- the rules match what the code actually does -----------------------------
// Narrow but load bearing: the lease sentence was wrong in two other places
// before this file existed, and a rule that overstates enforcement is the thing
// being guarded against.
const lockRule = RULES.find((r) => r.id === 'the-claim-is-the-lock');
// The wording to catch is the wording that was actually shipped elsewhere:
// "Optional `lease_minutes` frees the claim automatically if the holder dies"
// in the OpenAPI description, and "makes a dead agent's claim free itself" in
// the claim route. Both say the ticket ends up unheld, which it does not. An
// earlier version of this check only matched "frees itself" and let the
// OpenAPI phrasing straight through.
const FREES_ITSELF = /\b(frees?|releases?|clears?)\b[^.]*\b(itself|automatic(ally)?)\b|\bautomatic(ally)?\b[^.]*\b(frees?|releases?|clears?)\b/i;
check('the lease rule does NOT claim an expired claim frees itself',
  Boolean(lockRule) && !FREES_ITSELF.test(lockRule.body),
  '(nothing clears claim_actor_id on expiry; it becomes takeable, not released)');

check('that wording guard would catch the phrasing shipped in the OpenAPI description',
  FREES_ITSELF.test('Optional `lease_minutes` frees the claim automatically if the holder dies.')
  && FREES_ITSELF.test("makes a dead agent's claim free itself"),
  '(a guard that misses the real sentence guards nothing)');

check('the lease rule says an expired claim becomes takeable',
  Boolean(lockRule) && /wins once it expires|available again/i.test(lockRule.body));

const model = readFileSync(new URL('../src/lib/model.ts', import.meta.url), 'utf8');
check('claimIssue really does let a claim win on an expired lease',
  /claim_expires_at is not null and claim_expires_at <= now\(\)/.test(model),
  '(this is what makes the takeable wording true)');

const sprintRule = RULES.find((r) => r.id === 'work-the-active-sprint');
check('the sprint rule names the override and its recorded event',
  Boolean(sprintRule)
  && sprintRule.body.includes('override_sprint')
  && sprintRule.body.includes('issue.claimed_off_sprint'));

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
