#!/usr/bin/env node
/**
 * Caver alert normalization, routing and signature, checked deterministically
 * (SQ-992, part of SQ-982).
 *
 * Every failure mode here is silent in production. A detection that normalizes
 * to the wrong severity pages the wrong way or not at all; a dedupeKey that is
 * not stable across a redelivery spams a SOC room with the same alert; a
 * signature that verifies when it should not lets anything post as Caver. None
 * raises an error anywhere, so all three are asserted here, with no database.
 *
 *   node --experimental-strip-types scripts/caver-alert-check.mjs
 */
import { createHmac } from 'node:crypto';
import {
  normalizeCaverAlert, alertLine, routeAlert, toSeverity, verifyCaverSignature,
  DEFAULT_ALERT_POLICY, casePriority, caseTitle, caseBody,
} from '../src/lib/caver-alert.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// --- severity: OCSF id is authoritative, string is the fallback -------------
check('OCSF severity_id maps 2..6 to low/medium/high/critical/critical',
  toSeverity(null, 2) === 'low' && toSeverity(null, 3) === 'medium' &&
  toSeverity(null, 4) === 'high' && toSeverity(null, 5) === 'critical' &&
  toSeverity(null, 6) === 'critical');
check('OCSF Informational/Unknown (1/0) is info',
  toSeverity(null, 1) === 'info' && toSeverity(null, 0) === 'info');
check('a string severity is used when no id is present',
  toSeverity('High', undefined) === 'high' && toSeverity('critical', undefined) === 'critical' &&
  toSeverity('med', undefined) === 'medium');
check('severity_id wins over a disagreeing string',
  toSeverity('low', 5) === 'critical');
check('OCSF 99/Other falls through to the string, not to critical',
  toSeverity('medium', 99) === 'medium' && toSeverity(null, 99) === 'info');
check('an unrecognized severity floors at info, never dropped',
  toSeverity('purple', undefined) === 'info' && toSeverity(undefined, undefined) === 'info');

// --- normalize: OCSF-shaped finding -----------------------------------------
const ocsf = {
  detection_id: 'det-abc-123',
  severity_id: 4,
  finding_info: { title: 'Credential stuffing against VPN', uid: 'RULE-VPN-07', desc: 'Many failed logins then a success' },
  src_endpoint: { hostname: 'vpn-gw-01', ip: '10.0.0.9' },
  time: 1_750_000_000_000,
  url: 'https://caver.example.com/detections/det-abc-123',
  count: 42,
};
const a = normalizeCaverAlert(ocsf);
check('an OCSF finding normalizes title/severity/entity/rule from where OCSF puts them',
  !!a && a.severity === 'high' && a.title === 'Credential stuffing against VPN' &&
  a.entity === 'vpn-gw-01' && a.ruleId === 'RULE-VPN-07' && a.detectionId === 'det-abc-123');
check('an epoch-ms time becomes an ISO string, never invented',
  !!a && typeof a.occurredAt === 'string' && a.occurredAt.startsWith('2025-'));
check('count carries through', !!a && a.count === 42);

// --- dedupeKey: stable across a redelivery, distinct across detections -------
const a2 = normalizeCaverAlert({ ...ocsf });
check('two identical deliveries produce the same dedupeKey (no room spam on retry)',
  !!a && !!a2 && a.dedupeKey === a2.dedupeKey);
const a3 = normalizeCaverAlert({ ...ocsf, detection_id: 'det-xyz-999' });
check('a different detection produces a different dedupeKey',
  !!a3 && a3.dedupeKey !== a.dedupeKey);
// No id: the key is derived and still stable between two identical id-less deliveries.
const noId = { severity: 'medium', title: 'Port scan', rule: 'RULE-SCAN', entity: 'host-7', time: 1_750_000_000 };
const k1 = normalizeCaverAlert(noId), k2 = normalizeCaverAlert({ ...noId });
check('an id-less detection derives a stable dedupeKey from its content',
  !!k1 && !!k2 && k1.dedupeKey === k2.dedupeKey && k1.dedupeKey.startsWith('d:'));
check('a 10-digit (seconds) time is read as seconds, not milliseconds',
  !!k1 && typeof k1.occurredAt === 'string' && k1.occurredAt.startsWith('2025-'));

// --- normalize: defensive on thin and empty payloads ------------------------
const thin = normalizeCaverAlert({ message: 'Something happened' });
check('a payload with only a message still yields an alert at the info floor',
  !!thin && thin.severity === 'info' && thin.title === 'Something happened');
check('a payload with nothing detection-like returns null (a skip, not a crash)',
  normalizeCaverAlert({ foo: 'bar' }) === null &&
  normalizeCaverAlert(null) === null && normalizeCaverAlert('nope') === null);

// --- alertLine: one ascii line, bounded -------------------------------------
const line = alertLine(a);
check('the room line leads with the severity tag and title',
  line.startsWith('[CAVER HIGH] Credential stuffing against VPN'));
check('the room line carries the entity and link', line.includes('vpn-gw-01') && line.includes('caver.example.com'));
check('the room line is single-line ASCII within bounds',
  !/[\r\n]/.test(line) && /^[\x20-\x7e]*$/.test(line) && line.length <= 300);

// --- routeAlert: thresholds -------------------------------------------------
const hi = routeAlert(a); // high, default policy
check('a high detection posts, opens a case, and pages the room',
  hi.post && hi.openCase && hi.mention === '@fleet');
const med = routeAlert({ ...a, severity: 'medium' });
check('a medium detection posts but does not open a case or page',
  med.post && !med.openCase && med.mention === null);
const info = routeAlert({ ...a, severity: 'info' });
check('an info detection is recorded but does not post under the default policy',
  !info.post && info.mention === null);
const crit = routeAlert({ ...a, severity: 'critical' });
check('a critical detection posts, opens a case, and pages', crit.post && crit.openCase && crit.mention === '@fleet');
check('DEFAULT_ALERT_POLICY does not hardcode a customer room to a private key',
  DEFAULT_ALERT_POLICY.room === 'main');

// --- verifyCaverSignature ---------------------------------------------------
const raw = JSON.stringify(ocsf);
const secret = 'shared-secret';
const good = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
check('a correct HMAC verifies', verifyCaverSignature(raw, good, secret) === 'ok');
check('a bare hex digest (no sha256= prefix) also verifies',
  verifyCaverSignature(raw, createHmac('sha256', secret).update(raw).digest('hex'), secret) === 'ok');
check('a wrong signature is rejected', verifyCaverSignature(raw, good, 'other-secret') === 'bad_signature');
check('a tampered body is rejected', verifyCaverSignature(raw + ' ', good, secret) === 'bad_signature');
check('no secret configured refuses everything, distinctly from a bad signature',
  verifyCaverSignature(raw, good, undefined) === 'not_configured');
check('a missing header with a secret set is a bad signature, not not_configured',
  verifyCaverSignature(raw, null, secret) === 'bad_signature');


// --- case helpers (case-open slice) -----------------------------------------
check('casePriority maps severities to the issue priority enum, info to trivial',
  casePriority('critical') === 'critical' && casePriority('high') === 'high' &&
  casePriority('medium') === 'medium' && casePriority('low') === 'low' &&
  casePriority('info') === 'trivial');
const ct = caseTitle(a);
check('caseTitle leads with the Caver severity tag and is bounded ASCII',
  ct.startsWith('[Caver HIGH] Credential stuffing against VPN') && ct.length <= 200 &&
  !/[\r\n]/.test(ct) && /^[\x20-\x7e]*$/.test(ct));
const cb = caseBody(a);
check('caseBody reports only the fields the payload carried, none invented',
  cb.includes('severity **high**') && cb.includes('det-abc-123') && cb.includes('RULE-VPN-07') &&
  cb.includes('vpn-gw-01') && cb.includes('caver.example.com'));
const cbThin = caseBody(normalizeCaverAlert({ message: 'Lonely event' }));
check('caseBody omits missing fields rather than printing empty rows',
  !cbThin.includes('Detection:') && !cbThin.includes('Rule:') && !cbThin.includes('Entity:') &&
  /^[\x20-\x7e\n]*$/.test(cbThin));

console.log(`\n${failures ? `${failures} FAILED` : 'all caver-alert checks passed'}`);
process.exit(failures ? 1 : 0);
