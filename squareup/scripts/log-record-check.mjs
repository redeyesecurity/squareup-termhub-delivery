#!/usr/bin/env node
/**
 * The shape of a log record and the request id that ties records together,
 * checked deterministically (SQ-484).
 *
 * Everything this module can get wrong, it gets wrong quietly, and it gets it
 * wrong on the surface you look at WHEN SOMETHING ELSE IS ALREADY BROKEN.
 *
 *   - A record that carries a credential looks exactly like one that does not,
 *     and by the time it is visible the key is in a log store off the box.
 *   - Redacting too much is just as silent and much easier to do by accident:
 *     this codebase calls issue keys, project keys, room keys and status keys
 *     `key`, so one careless pattern turns every record into `[redacted]` and
 *     the logs read as working.
 *   - An id that is dropped for being unrecognised leaves exactly the requests
 *     somebody is tampering with as the ones with no trace.
 *   - A record that spans two lines is two broken records to any collector that
 *     splits on newlines, which is all of them, and a value that can put a
 *     newline in a line can forge a record that never happened.
 *   - A NUL byte in a header is not stored by Postgres at all, so the row for
 *     that one request is the row that never lands.
 *
 *   node --experimental-strip-types scripts/log-record-check.mjs
 */
import {
  buildRecord,
  formatRecord,
  isLevel,
  isRequestId,
  LEVELS,
  levelAllowed,
  levelFrom,
  maskSecrets,
  MAX_FIELDS,
  MAX_MESSAGE,
  MAX_STRING,
  newRequestId,
  REDACTED,
  REQUEST_ID_HEADER,
  REQUEST_ID_MAX,
  requestIdFrom,
  sanitizeText,
} from '../src/lib/log.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const AT = new Date('2026-08-29T11:22:33.444Z');
const record = (input) => buildRecord({ level: 'info', event: 'test.event', now: AT, ...input });

// --- levels -----------------------------------------------------------------
check('levels are ordered lowest severity first',
  LEVELS.join(',') === 'debug,info,warn,error',
  '(the index IS the severity, so the order is load bearing)');

check('every level is a level', LEVELS.every(isLevel) && !isLevel('verbose') && !isLevel(''));

check('a threshold admits itself and everything above it',
  levelAllowed('warn', 'warn') && levelAllowed('error', 'warn') && !levelAllowed('info', 'warn'));

check('the default threshold keeps debug out and info in',
  levelAllowed('info', levelFrom(undefined)) && !levelAllowed('debug', levelFrom(undefined)));

check('an unreadable configured level falls back rather than throwing',
  levelFrom('verbose') === 'info' && levelFrom('') === 'info' && levelFrom(null) === 'info',
  '(taking the site down over a typo in a telemetry setting is the wrong trade)');

check('a configured level is read case and whitespace insensitively',
  levelFrom(' WARN ') === 'warn');

// --- request id: what we are willing to repeat ------------------------------
check('a uuid is a request id', isRequestId('0f8fad5b-d9cb-469f-a165-70867728950e'));
check('a cloudflare ray id is a request id', isRequestId('8d1f2a3b4c5d6e7f-LHR'));
check('an otel trace id is a request id', isRequestId('4bf92f3577b34da6a3ce929d0e0e4736'));

for (const [why, value] of [
  ['a newline', 'abcdefgh\nfake-second-record'],
  ['a carriage return', 'abcdefgh\rmore'],
  ['a space', 'abcdefgh and more'],
  ['a quote', 'abcdefgh"quoted'],
  ['a brace', 'abcdefgh{"level":"error"}'],
  ['a NUL', 'abcdefgh\u0000'],
  ['a percent escape', 'abcdefgh%0a'],
]) {
  check(`an inbound id containing ${why} is not repeated back`, !isRequestId(value),
    '(it lands in a log line and a database column, so it is untrusted input)');
}

check('an id shorter than the minimum is refused', !isRequestId('abc'));
check('an id at the length cap is accepted', isRequestId('a'.repeat(REQUEST_ID_MAX)));
check('an id one over the cap is refused', !isRequestId('a'.repeat(REQUEST_ID_MAX + 1)),
  '(an unbounded header is a cheap way to fill a shared database)');
check('a non-string is not a request id',
  !isRequestId(undefined) && !isRequestId(null) && !isRequestId(12345678) && !isRequestId({}));

// --- request id: minting and honouring --------------------------------------
check('a minted id is itself a valid request id', isRequestId(newRequestId()));
check('two minted ids differ', newRequestId() !== newRequestId());

const inbound = '8d1f2a3b4c5d6e7f-LHR';
check('a valid inbound id is REUSED, not replaced',
  requestIdFrom(inbound) === inbound,
  '(this is what makes one trace span two services)');

const replaced = requestIdFrom('not a valid id at all\n');
check('a bad inbound id is replaced, not refused and not dropped',
  isRequestId(replaced) && replaced !== 'not a valid id at all\n',
  '(dropping it leaves the tampered requests as the untraceable ones)');

check('a missing inbound id mints one', isRequestId(requestIdFrom(null)));

check('the header name is the lowercase one Headers normalises to',
  REQUEST_ID_HEADER === REQUEST_ID_HEADER.toLowerCase() && REQUEST_ID_HEADER === 'x-request-id');

// --- redaction: the credential must not travel ------------------------------
const KEY = 'su_live_R0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9';

check('a live key in free text is masked',
  !maskSecrets(`auth failed for ${KEY}`).includes(KEY)
  && maskSecrets(`auth failed for ${KEY}`).includes(REDACTED));

check('masking leaves the rest of the sentence readable',
  maskSecrets(`auth failed for ${KEY}`).startsWith('auth failed for '),
  '(a record that is entirely [redacted] is not a record)');

check('a bearer header value is masked',
  !maskSecrets(`Bearer ${KEY}`).includes(KEY));

check('a stored password hash is masked',
  !maskSecrets('scrypt$16384$8$1$c2FsdA==$aGFzaA==').includes('aGFzaA=='));

const withKey = record({ msg: `key was ${KEY}`, fields: { note: `also ${KEY}`, list: [KEY] } });
check('a key in the message is masked', !JSON.stringify(withKey).includes(KEY));
check('a key nested in fields is masked', !JSON.stringify(withKey.fields).includes(KEY));

const secretNames = record({
  fields: {
    authorization: 'Bearer whatever', cookie: 'su_session=abc', password: 'hunter2',
    api_key: 'plain', 'x-squareup-key': 'plain', session_token: 'plain', signature: 'sha256=x',
  },
});
for (const name of Object.keys(secretNames.fields)) {
  check(`a field named \`${name}\` is redacted by name`, secretNames.fields[name] === REDACTED,
    '(the value need not look like a secret for the field to be one)');
}

// --- redaction: and no more than that ---------------------------------------
const keys = record({ fields: { key: 'SQ-484', project_key: 'SQ', room_key: 'main', keyboard: 'yes' } });
check('an issue key is NOT redacted',
  keys.fields.key === 'SQ-484' && keys.fields.project_key === 'SQ' && keys.fields.room_key === 'main',
  '(this codebase calls four different identifiers `key`; redacting them guts the logs to protect nothing)');
check('a field that merely contains the word key is left alone', keys.fields.keyboard === 'yes');

check('ordinary prose survives untouched',
  maskSecrets('claim refused: SQ-484 is blocked by SQ-352') === 'claim refused: SQ-484 is blocked by SQ-352');

// --- one record, one line ---------------------------------------------------
const forged = record({ msg: 'ok\n{"level":"error","event":"forged","msg":"this never happened"}' });
const line = formatRecord(forged);
check('a record is always exactly one line', !line.includes('\n') && !line.includes('\r'),
  '(a collector splits on newlines, so two lines is two broken records)');
check('a newline in a value cannot forge a second record',
  JSON.parse(line).event === 'test.event' && line.split('\n').length === 1);
check('the line round-trips back to the same record',
  JSON.stringify(JSON.parse(line)) === line);

// --- NUL, the byte Postgres will not take -----------------------------------
check('NUL is stripped from a string',
  !sanitizeText('before\u0000after', MAX_STRING).includes('\u0000')
  && sanitizeText('before\u0000after', MAX_STRING) === 'beforeafter',
  '(jsonb refuses it outright, so the row for that request is the one that never lands)');

const nulled = record({ msg: 'a\u0000b', event: 'x\u0000y', fields: { v: 'c\u0000d' } });
check('NUL is stripped from every part of a record',
  !JSON.stringify(nulled).includes('\\u0000'));

// --- size limits ------------------------------------------------------------
const long = record({ msg: 'x'.repeat(MAX_MESSAGE * 2), fields: { v: 'y'.repeat(MAX_STRING * 2) } });
check('an over-long message is truncated, not dropped',
  long.msg.length === MAX_MESSAGE + 3 && long.msg.startsWith('xxx'));
check('an over-long field value is truncated to the shorter cap',
  long.fields.v.length === MAX_STRING + 3);

const wide = {};
for (let i = 0; i < MAX_FIELDS * 2; i++) wide[`f${i}`] = i;
check('a pathologically wide object is capped',
  Object.keys(record({ fields: wide }).fields).length === MAX_FIELDS);

const deep = record({ fields: { a: { b: { c: { d: { e: 'too far' } } } } } });
check('recursion stops at the depth cap rather than walking forever',
  JSON.stringify(deep.fields).includes('[nested]'));

const bigArray = record({ fields: { items: Array.from({ length: MAX_FIELDS * 3 }, (_, i) => i) } });
check('a long array is capped the same way', bigArray.fields.items.length === MAX_FIELDS);

// --- the record itself ------------------------------------------------------
const full = record({
  msg: 'done', requestId: inbound, method: 'POST', path: '/api/v1/issues/SQ-484/claim',
  status: 409, durationMs: 12.7, actor: 'worker-01', actorKind: 'agent', fields: { code: 'already_claimed' },
});
check('the timestamp is ISO 8601 in UTC', full.ts === '2026-08-29T11:22:33.444Z');
check('the request id is carried', full.request_id === inbound);
check('a fractional duration is rounded to whole milliseconds', full.duration_ms === 13);
check('the status is carried as a number', full.status === 409);
check('fields are carried', full.fields.code === 'already_claimed');

const bare = record({});
check('nothing that was not supplied appears as a key',
  !('msg' in bare) && !('status' in bare) && !('request_id' in bare) && !('fields' in bare),
  '(undefined keys make two records of one kind serialise differently)');

check('an empty fields object is not stored as one',
  !('fields' in record({ fields: {} })));

check('an unusable request id never reaches the record',
  !('request_id' in record({ requestId: 'nope\n' })),
  '(the id is either one we minted or one we validated, never raw input)');

check('a non-finite duration is dropped rather than stored as NaN',
  !('duration_ms' in record({ durationMs: Number.NaN })));

check('a negative duration is clamped to zero',
  record({ durationMs: -5 }).duration_ms === 0);

const err = record({ fields: { err: new Error('boom') } });
check('an Error becomes a readable object rather than {}',
  err.fields.err.name === 'Error' && err.fields.err.message === 'boom' && typeof err.fields.err.stack === 'string',
  '(JSON.stringify(new Error()) is "{}", which is how an error field becomes nothing)');

check('a key order is fixed, so two records of one kind diff cleanly',
  Object.keys(record({ msg: 'a', status: 200 })).join(',') === 'ts,level,event,msg,status');

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
