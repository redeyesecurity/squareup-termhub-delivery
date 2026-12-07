#!/usr/bin/env node
/**
 * Pins classifyActionFailure and draftKey against the failure shapes SQ-883
 * exists to catch (#288).
 *
 * src/lib/action-failure.ts has no imports, same reason as
 * issue-move-plan.ts and export-plan.ts: the classification has to answer
 * identically everywhere it is asked (every editor's submit handler, this
 * check) without a shared runtime holding them together. The failure mode
 * this guards against is silent and points the wrong way for a bug about
 * losing text: a status check that drifts (403 no longer treated as
 * edge_blocked, a 5xx read as unknown) shows the user the wrong cause, or the
 * generic "did not go through" message when a specific one was available, on
 * exactly the path where getting it right is the point of the ticket.
 *
 *   node --experimental-strip-types scripts/action-failure-check.mjs
 */
import { classifyActionFailure, draftKey } from '../src/lib/action-failure.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

console.log('edge_blocked: the Cloudflare OWASP skip miss and its aftermath');

const nextUnexpectedResponse = new Error('An unexpected response was received from the server.');
check('the exact Next.js client error for a non-RSC response classifies as edge_blocked',
  classifyActionFailure(nextUnexpectedResponse).kind === 'edge_blocked');

const thrown403 = { status: 403, statusText: 'Forbidden' };
check('a thrown Response-shaped 403 classifies as edge_blocked',
  classifyActionFailure(thrown403).kind === 'edge_blocked');

check('a real Response instance with status 403 classifies as edge_blocked',
  classifyActionFailure(new Response('blocked', { status: 403 })).kind === 'edge_blocked');

check('edge_blocked carries the firewall message, not a generic one',
  classifyActionFailure(thrown403).message
    === 'The site firewall refused this save. Nothing was lost; try a shorter paste or split it.');

console.log('');
console.log('server_error: the app answered, badly');

check('status 500 classifies as server_error',
  classifyActionFailure({ status: 500 }).kind === 'server_error');
check('status 503 classifies as server_error',
  classifyActionFailure({ status: 503 }).kind === 'server_error');
check('an "Internal Server Error" message with no status classifies as server_error',
  classifyActionFailure(new Error('Internal Server Error')).kind === 'server_error');
check('server_error carries the kept-your-text message',
  classifyActionFailure({ status: 500 }).message === 'The server hit an error; your text is kept.');
check('a nested {response:{status}} shape (a fetch-wrapper error) still resolves the status',
  classifyActionFailure({ response: { status: 502 } }).kind === 'server_error');

console.log('');
console.log('network: the request never got an answer');

check('the browser\'s TypeError("Failed to fetch") classifies as network',
  classifyActionFailure(new TypeError('Failed to fetch')).kind === 'network');
check('Safari\'s "Load failed" classifies as network',
  classifyActionFailure(new Error('Load failed')).kind === 'network');
check('a Node fetch ECONNREFUSED classifies as network',
  classifyActionFailure(new Error('connect ECONNREFUSED 127.0.0.1:443')).kind === 'network');
check('network carries the no-connection message',
  classifyActionFailure(new TypeError('Failed to fetch')).message === 'No connection; your text is kept.');

console.log('');
console.log('unknown: caught, still no crash, no invented cause');

check('a plain string with no recognisable shape classifies as unknown',
  classifyActionFailure('boom').kind === 'unknown');
check('undefined classifies as unknown rather than throwing from inside the classifier',
  classifyActionFailure(undefined).kind === 'unknown');
check('null classifies as unknown rather than throwing from inside the classifier',
  classifyActionFailure(null).kind === 'unknown');
check('an empty object classifies as unknown',
  classifyActionFailure({}).kind === 'unknown');
check('unknown still carries a your-text-is-kept message, never a blank one',
  classifyActionFailure('boom').message.includes('kept'));

console.log('');
console.log('priority: status is a fact, message is a guess, status wins');

check('a 500 whose message happens to mention "forbidden" is still server_error',
  classifyActionFailure({ status: 500, message: 'forbidden by policy' }).kind === 'server_error');
check('a 403 whose message happens to mention "500" is still edge_blocked',
  classifyActionFailure({ status: 403, message: 'error 500 upstream' }).kind === 'edge_blocked');

console.log('');
console.log('draftKey: one namespace per entity/key/field, no cross-talk');

check('two different fields on the same issue get different keys',
  draftKey('issue', 'SQ-883', 'title') !== draftKey('issue', 'SQ-883', 'body_markdown'));
check('the same field on two different issues gets different keys',
  draftKey('issue', 'SQ-883', 'title') !== draftKey('issue', 'SQ-884', 'title'));
check('the same field/key on two different entity kinds gets different keys',
  draftKey('issue', 'SQ-883', 'description') !== draftKey('project', 'SQ-883', 'description'));
check('draftKey is deterministic',
  draftKey('issue', 'SQ-883', 'title') === draftKey('issue', 'SQ-883', 'title'));

console.log('');
if (failures) {
  console.log(`action-failure: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('action-failure: all checks passed');
