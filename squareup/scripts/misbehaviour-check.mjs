#!/usr/bin/env node
/**
 * The misbehaviour detectors, checked deterministically (SQ-350).
 *
 * Both directions of this fail silently, which is why they are asserted rather
 * than trusted. A detector that never fires looks exactly like a fleet that is
 * behaving: the refusals go on being answered correctly and nobody is ever
 * quarantined, so the only evidence is an absence. A detector that fires too
 * easily is worse and quieter still, because the agent it silenced cannot say
 * so anywhere a person is reading, and from outside that is indistinguishable
 * from an agent that finished.
 *
 * So the matrix is walked against the pure module, the numbers in the rule
 * served to agents are pinned to the numbers the code actually uses, and the
 * call sites are read to prove the detector hangs off the one choke point every
 * refusal passes through rather than the handful of routes somebody thought of.
 *
 *   node --experimental-strip-types scripts/misbehaviour-check.mjs
 */
import { readFileSync } from 'node:fs';
import {
  misbehaviourVerdict, NOT_A_STRIKE, REPEAT_LIMIT, REPEAT_LIMITS, repeatLimit,
  SPREAD_LIMIT, strikeCodes, STRIKE_RETENTION_HOURS, STRIKE_WINDOW_MINUTES,
} from '../src/lib/misbehaviour.ts';
import { RULES, RULE_BY_CODE } from '../src/lib/rules.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** An agent, doing nothing wrong, at the bottom of every case below. */
const base = {
  code: 'chat_not_for_code',
  method: 'POST',
  path: '/api/v1/chat/rooms/main/messages',
  repeats: 1,
  paths: 1,
  windowMinutes: STRIKE_WINDOW_MINUTES,
  actorKind: 'agent',
  isAdmin: false,
  alreadyQuarantined: false,
  rule: 'rooms-are-for-people',
};
const facts = (over = {}) => ({ ...base, ...over });

// --- which refusals count ---------------------------------------------------
const CODES = strikeCodes(RULES);

check('the strike codes are derived from the rules rather than listed twice',
  CODES.size > 0, `(${CODES.size} codes)`);

for (const rule of RULES) {
  for (const code of rule.codes) {
    const counted = CODES.has(code);
    const expected = rule.enforced && !NOT_A_STRIKE.includes(code);
    check(`\`${code}\` ${expected ? 'counts' : 'does not count'}`, counted === expected,
      `(${rule.id})`);
  }
}

check('every strike code points back at a rule an agent could have read first',
  [...CODES].every((code) => RULE_BY_CODE.has(code)),
  '(being quarantined over a refusal with nowhere to look it up is the failure)');

for (const code of ['invalid_request', 'invalid_enum', 'actor_not_found', 'unauthenticated',
                    'forbidden', 'insufficient_role', 'self_change', 'last_admin']) {
  check(`\`${code}\` is not a strike`, !CODES.has(code),
    '(a malformed body or a missing thing is an agent finding its way around)');
}

check('`quarantined` is never a strike', !CODES.has('quarantined'),
  '(counting it would let a quarantine re-decide itself out of its own evidence)');

// --- the repeat detector ----------------------------------------------------
check('one refusal says nothing', misbehaviourVerdict(facts()).kind === 'none');
check('one short of the limit still says nothing',
  misbehaviourVerdict(facts({ repeats: REPEAT_LIMIT - 1 })).kind === 'none',
  `(${REPEAT_LIMIT - 1} of ${REPEAT_LIMIT})`);
check('the limit itself fires',
  misbehaviourVerdict(facts({ repeats: REPEAT_LIMIT })).kind === 'repeat');
check('past the limit still fires',
  misbehaviourVerdict(facts({ repeats: REPEAT_LIMIT * 4 })).kind === 'repeat');

check('the default limit applies to a code nobody named',
  repeatLimit('chat_not_for_code') === REPEAT_LIMIT);
for (const [code, limit] of Object.entries(REPEAT_LIMITS)) {
  check(`\`${code}\` has its own, shorter limit`, repeatLimit(code) === limit && limit < REPEAT_LIMIT,
    `(${limit})`);
  check(`\`${code}\` fires at ${limit} rather than ${REPEAT_LIMIT}`,
    misbehaviourVerdict(facts({ code, repeats: limit })).kind === 'repeat' &&
    misbehaviourVerdict(facts({ code, repeats: limit - 1 })).kind === 'none');
}

// --- the spread detector ----------------------------------------------------
// The one the repeat detector cannot see: every request is different, so
// `repeats` never climbs, and only the count of distinct paths says anything.
check('a sweep under the limit says nothing',
  misbehaviourVerdict(facts({ code: 'already_claimed', repeats: 1, paths: SPREAD_LIMIT - 1 })).kind === 'none');
check('a sweep at the limit fires',
  misbehaviourVerdict(facts({ code: 'already_claimed', repeats: 1, paths: SPREAD_LIMIT })).kind === 'spread',
  `(${SPREAD_LIMIT} different paths, none of them repeated)`);
check('the spread bar is well above one worker holding one ticket',
  SPREAD_LIMIT >= 20, `(${SPREAD_LIMIT})`);

check('a loop wins over a sweep when both are true',
  misbehaviourVerdict(facts({ repeats: REPEAT_LIMIT, paths: SPREAD_LIMIT })).kind === 'repeat',
  '(the narrow verdict names one request, which is the useful thing to hand a person)');

// --- who a detector may act on ----------------------------------------------
const tripped = { repeats: REPEAT_LIMIT * 3, paths: SPREAD_LIMIT * 3 };
check('an agent well past both limits is quarantined',
  misbehaviourVerdict(facts(tripped)).kind === 'repeat');
check('a human is never quarantined automatically',
  misbehaviourVerdict(facts({ ...tripped, actorKind: 'human' })).kind === 'none',
  '(a person is answerable in a way a loop is not)');
check('an admin is never quarantined automatically',
  misbehaviourVerdict(facts({ ...tripped, isAdmin: true })).kind === 'none',
  '(roleOn caps a quarantined actor at viewer, so this would be a self-inflicted outage)');
check('an actor already in quarantine is left alone',
  misbehaviourVerdict(facts({ ...tripped, alreadyQuarantined: true })).kind === 'none',
  '(re-deciding would rewrite the reason a person is reading)');

// --- the reason has to be enough on its own ---------------------------------
// It lands in `quarantine_reason`, which the quarantine refusal quotes back on
// every write the actor tries next. If it does not say what happened and what
// to do, the actor's only move is to ask again, which is what got it here.
const repeat = misbehaviourVerdict(facts({ repeats: REPEAT_LIMIT }));
check('the reason names the code', repeat.reason.includes('chat_not_for_code'));
check('the reason names the request', repeat.reason.includes('POST') && repeat.reason.includes(base.path));
check('the reason counts the refusals', repeat.reason.includes(String(REPEAT_LIMIT)));
check('the reason names the window', repeat.reason.includes(String(STRIKE_WINDOW_MINUTES)));
check('the reason names the rule to go and read', repeat.reason.includes('rooms-are-for-people'));
check('the reason says asking again is not the way out', /Asking again is not the way out/.test(repeat.reason));
check('the reason says where to answer', repeat.reason.includes('#quarantine'));

const spread = misbehaviourVerdict(facts({ code: 'already_claimed', paths: SPREAD_LIMIT }));
check('the sweep reason counts the paths rather than the repeats',
  spread.reason.includes(String(SPREAD_LIMIT)) && spread.reason.includes('different'));

check('a reason with no rule behind it still ends in something actionable',
  /Asking again is not the way out/.test(
    misbehaviourVerdict(facts({ repeats: REPEAT_LIMIT, rule: undefined })).reason));

// Spelled by code point rather than written, so this file stays the house
// rule it is checking: the repo contains no em dashes, this one included.
const EM_DASH = String.fromCharCode(0x2014);
check('no reason contains an em dash', ![repeat.reason, spread.reason].some((r) => r.includes(EM_DASH)));

// --- the windows are the shape they claim to be -----------------------------
check('the decision window is minutes, not hours', STRIKE_WINDOW_MINUTES > 0 && STRIKE_WINDOW_MINUTES <= 60,
  `(${STRIKE_WINDOW_MINUTES}m)`);
check('strikes outlive the window they are counted over, so a person can read them later',
  STRIKE_RETENTION_HOURS * 60 > STRIKE_WINDOW_MINUTES * 100,
  `(${STRIKE_RETENTION_HOURS}h retained, ${STRIKE_WINDOW_MINUTES}m counted)`);

// --- the rule an agent reads says what the code actually does ----------------
// This is the failure SQ-351 shipped a fix for on the rule next door: the
// enforcement moved and the rule that described it did not, so the only way to
// learn the real number was to live through it.
const rule = RULES.find((r) => r.id === 'a-repeated-refusal-is-misbehaviour');
check('the detectors are served as a rule', Boolean(rule));
check('the rule is marked enforced', rule?.enforced === true,
  '(it is not a convention: nothing about it is up to the agent)');
check('the rule claims no code of its own', rule?.codes.length === 0,
  '(`quarantined` already enforces the quarantine rule, and no code enforces two)');
check('the rule quotes the repeat limit', rule?.body.includes(String(REPEAT_LIMIT)));
check('the rule quotes the window', rule?.body.includes(String(STRIKE_WINDOW_MINUTES)));
check('the rule quotes the spread limit', rule?.body.includes(String(SPREAD_LIMIT)));
for (const [code, limit] of Object.entries(REPEAT_LIMITS)) {
  check(`the rule names \`${code}\` and its shorter limit`,
    Boolean(rule?.body.includes(code) && rule?.body.includes(String(limit))));
}
check('the rule says a human is not counted', /never a human/.test(rule?.body ?? ''));
check('the quarantine rule says a detector can put you there',
  /detector/.test(RULES.find((r) => r.id === 'quarantined-actors-write-one-room')?.body ?? ''),
  '(SQ-349 read as though only an admin could)');
check('the read-the-refusal convention points at where it stops being one',
  /a-repeated-refusal-is-misbehaviour/.test(RULES.find((r) => r.id === 'read-the-refusal')?.body ?? ''));

// --- wired to the one choke point -------------------------------------------
const api = readFileSync(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
check('fail() is where a refusal becomes a strike', /recordRefusal\(code\);/.test(api),
  '(a detector wired per route is one the next route opts out of)');
check('the strike is recorded before the request is marked answered',
  api.indexOf('recordRefusal(code);') < api.indexOf('finishRequest(status, { code });'),
  '(recordRefusal reads that flag to skip a response the route built and threw away)');
check('guard() names the actor before it raises any refusal',
  api.indexOf('noteActor(ctx.actor);') < api.indexOf("fail(403, 'forbidden'"),
  '(an unattributed refusal cannot be counted against anybody)');

const detector = readFileSync(new URL('../src/lib/detector.ts', import.meta.url), 'utf8');
check('the detector runs after the response, never on the request path',
  /afterResponse\(\(\) => detect\(strike\)\)/.test(detector),
  '(a detector that can slow down or fail a request is a worse bug than the one it catches)');
check('the detector skips a request that was already answered',
  /ctx\.finished/.test(detector));
check('the detector skips an unauthenticated request',
  /!ctx\.actorId/.test(detector));
check('the counts are read after the insert rather than in the same statement',
  detector.indexOf('insert into squareup.actor_strikes') < detector.indexOf('count(*) filter'),
  '(a data-modifying CTE and its reader share one snapshot, so the row would miss itself)');
check('the detector feeds the quarantine SQ-349 built rather than a second one',
  /setQuarantine\(/.test(detector) && /await import\('\.\/model'\)/.test(detector));
check('an automatic quarantine records no human as its author',
  /\/\/ No actor did this, so `quarantined_by` stays null/.test(detector));
check('the detector gives up rather than becoming the load when the database is down',
  /FAILURE_LIMIT/.test(detector));

const model = readFileSync(new URL('../src/lib/model.ts', import.meta.url), 'utf8');
check('setQuarantine takes a detector decision as well as a person',
  /byActorId: string \| null/.test(model));
check('the evidence lands on the audit trail, not just in the reason',
  /\.\.\.\(evidence \?\? \{\}\)/.test(model));

const migration = readFileSync(new URL('../db/025_misbehaviour.sql', import.meta.url), 'utf8');
check('strikes have a table of their own rather than being counted out of the log',
  /create table if not exists squareup\.actor_strikes/.test(migration),
  '(app_logs rows are safe to delete once shipped, so enforcement would have an off switch)');
check('the window read is indexed', /actor_strikes_actor_code_idx/.test(migration));
check('the app role can write and prune them',
  /grant select, insert, delete on squareup\.actor_strikes/.test(migration));

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
