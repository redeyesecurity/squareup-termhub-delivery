#!/usr/bin/env node
/**
 * Caver actions-out contract, checked deterministically (SQ-992, part of SQ-982).
 *
 * Silent failure modes: an unpinned verb set drifts the contract Caver builds to;
 * a non-deterministic body breaks a retry's byte-equality and its content id; a
 * non-ASCII byte reaches a signed wire (and slips an em dash past the house
 * rule); a signature that verifies when it should not lets anything act as
 * SquareUP. All asserted here with no database and no network. The signature is
 * round-tripped through caver-alert.ts's INBOUND verifier too, proving one
 * HMAC-SHA256 scheme covers both directions.
 */
import {
  ACTION_VERBS, isActionVerb, buildActionRequest, canonicalActionBody,
  signActionBody, verifyActionSignature,
} from '../src/lib/caver-action.ts';
import { verifyCaverSignature } from '../src/lib/caver-alert.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// non-ASCII fixtures built by code point so this source file stays pure ASCII.
const EMDASH = String.fromCharCode(0x2014);
const EACUTE = String.fromCharCode(0xe9);
const CTRL = String.fromCharCode(0x01);

// --- the verb set is pinned to the brief's five, no more --------------------
check('exactly the five verbs docs/CAVER-ALIGNMENT.md names, no close_case',
  JSON.stringify([...ACTION_VERBS].sort()) ===
  JSON.stringify(['acknowledge', 'assign', 'open_case', 'run_playbook', 'triage']));
check('isActionVerb accepts a real verb and rejects an invented one',
  isActionVerb('acknowledge') && !isActionVerb('close_case') && !isActionVerb('') && !isActionVerb(null));

// --- build: validation ------------------------------------------------------
const okIn = { verb: 'assign', case_key: 'SQ-42', detection_id: 'det-1', actor: 'analyst',
  params: { to: 'responder' }, requested_at: '2026-09-16T00:00:00.000Z' };
const b = buildActionRequest(okIn);
check('a well-formed action builds', b.ok === true && b.request.verb === 'assign' && b.request.actor === 'analyst');
check('an unknown verb is refused', buildActionRequest({ ...okIn, verb: 'nuke' }).ok === false);
check('an action with no case_key and no detection_id is refused',
  buildActionRequest({ ...okIn, case_key: null, detection_id: null }).ok === false);
check('a missing actor is refused', buildActionRequest({ ...okIn, actor: null }).ok === false);
check('a non-ISO requested_at is refused', buildActionRequest({ ...okIn, requested_at: 'yesterday' }).ok === false);
check('an action naming only a detection (no case yet) is allowed',
  buildActionRequest({ ...okIn, case_key: null }).ok === true);

// --- ASCII: the explicit filter clip alone does not do ----------------------
const nonAscii = buildActionRequest({ ...okIn,
  actor: 'ana' + EMDASH + 'lyst',
  params: { note: 'caf' + EACUTE + ' ' + EMDASH + ' alert' + CTRL } });
check('non-ASCII bytes are stripped from every string field (em dash, accent, control)',
  nonAscii.ok === true &&
  /^[\x20-\x7e]*$/.test(nonAscii.request.actor) &&
  Object.values(nonAscii.request.params).every((v) => /^[\x20-\x7e]*$/.test(v)));

// --- id + canonical body: stable across a retry, order-independent ----------
const b2 = buildActionRequest({ ...okIn });
check('the same action derives the same id (retry-safe)', b.ok && b2.ok && b.request.id === b2.request.id);
check('the id changes when the verb changes',
  buildActionRequest({ ...okIn, verb: 'triage' }).request.id !== b.request.id);
const pA = buildActionRequest({ ...okIn, params: { a: '1', b: '2' } });
const pB = buildActionRequest({ ...okIn, params: { b: '2', a: '1' } });
check('param key order does not change the canonical body or the id',
  canonicalActionBody(pA.request) === canonicalActionBody(pB.request) && pA.request.id === pB.request.id);
check('canonical body is single-line ASCII JSON', /^[\x20-\x7e]*$/.test(canonicalActionBody(b.request)));

// --- signature: round-trips, and through the INBOUND verifier too -----------
const body = canonicalActionBody(b.request);
const secret = 'action-secret';
const sig = signActionBody(body, secret);
check('a correct action signature verifies', verifyActionSignature(body, sig, secret) === 'ok');
check('one HMAC scheme: the inbound verifier (caver-alert) accepts the outbound signature',
  verifyCaverSignature(body, sig, secret) === 'ok');
check('a wrong secret is rejected', verifyActionSignature(body, sig, 'other') === 'bad_signature');
check('a tampered body is rejected', verifyActionSignature(body + ' ', sig, secret) === 'bad_signature');
check('no secret set refuses distinctly from a bad signature',
  verifyActionSignature(body, sig, undefined) === 'not_configured' &&
  verifyActionSignature(body, null, secret) === 'bad_signature');

console.log(`\n${failures ? `${failures} FAILED` : 'all caver-action checks passed'}`);
process.exit(failures ? 1 : 0);
