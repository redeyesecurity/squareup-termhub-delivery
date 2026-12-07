#!/usr/bin/env node
/**
 * Evidence Retention deposit shape, checked deterministically (#250, part of
 * SQ-992, against caver-go #4323).
 *
 * The mapping from a case record to a deposit body is the whole contract:
 * a non-deterministic body breaks the Idempotency-Key's promise (a retry
 * would not replay, it would deposit twice), an oversized bundle 413s at
 * Caver instead of failing here where it is cheap to see, and a path built
 * for the wrong object type 404s a real deposit. Pinned with no database and
 * no network, same discipline as caver-sync-check.mjs.
 *
 *   node --experimental-strip-types scripts/caver-evidence-check.mjs
 */
import {
  EVIDENCE_STATUS, isEvidenceStatus, buildEvidenceBundle, evidenceCall,
} from '../src/lib/caver-evidence.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const baseCase = {
  key: 'SOC-2',
  url: 'https://sq.local/t/SOC-2',
  title: 'Unusual outbound traffic from finance VLAN',
  body_markdown: 'Investigating a beacon pattern to 203.0.113.9.',
  status: EVIDENCE_STATUS,
  priority: 'high',
  labels: ['caver', 'detection', 'high'],
  assignee: 'matt',
  created_at: '2026-09-18T12:00:00.000Z',
  comments: [
    { author: 'matt', created_at: '2026-09-18T12:05:00.000Z', body: 'Confirmed beacon, holding for legal.' },
    { author: 'caver', created_at: '2026-09-18T12:06:00.000Z', body: 'acknowledged the notable in Caver' },
  ],
  attachments: [{ name: 'pcap.zip', size: 40960, url: 'https://sq.local/api/v1/issues/SOC-2/attachments/a1' }],
  code_links: [{ provider: 'github', kind: 'pr', url: 'https://github.com/redeyesecurity/caver-go/pull/4323', title: 'evidence endpoint', state: 'open' }],
};

console.log('EVIDENCE_STATUS');
check('is Evidence Retention', EVIDENCE_STATUS === 'Evidence Retention');

console.log('isEvidenceStatus');
check('exact match', isEvidenceStatus('Evidence Retention'));
check('case-insensitive', isEvidenceStatus('evidence retention') && isEvidenceStatus('EVIDENCE RETENTION'));
check('padding tolerated', isEvidenceStatus('  Evidence Retention  '));
check('other statuses are not it', !isEvidenceStatus('In Review') && !isEvidenceStatus('Done'));
check('null/undefined/empty are not it', !isEvidenceStatus(null) && !isEvidenceStatus(undefined) && !isEvidenceStatus(''));

console.log('bundle shape');
const bundle = buildEvidenceBundle(baseCase);
check('source is squareup', bundle.source === 'squareup');
check('case carries key and url', bundle.case.key === 'SOC-2' && bundle.case.url === baseCase.url);
check('title names the case', bundle.title === 'SOC-2 case record');
check('legal_hold is always true', bundle.legal_hold === true);
check('bundle.key/url/title/status/priority round-trip', bundle.bundle.key === 'SOC-2' && bundle.bundle.url === baseCase.url
  && bundle.bundle.title === baseCase.title && bundle.bundle.status === EVIDENCE_STATUS && bundle.bundle.priority === 'high');
check('labels round-trip as a plain array', JSON.stringify(bundle.bundle.labels) === JSON.stringify(baseCase.labels));
check('assignee round-trips', bundle.bundle.assignee === 'matt');
check('comments carry author/created_at/body', bundle.bundle.comments.length === 2
  && bundle.bundle.comments[0].author === 'matt' && bundle.bundle.comments[1].body === 'acknowledged the notable in Caver');
check('attachments are by reference: no bytes, just name/size/url',
  JSON.stringify(bundle.bundle.attachments) === JSON.stringify([{ name: 'pcap.zip', size: 40960, url: baseCase.attachments[0].url }]));
check('code links carry through when the record has them',
  Array.isArray(bundle.bundle.code_links) && bundle.bundle.code_links[0].url === baseCase.code_links[0].url);

console.log('optional fields absent');
const minimal = buildEvidenceBundle({
  key: 'SOC-3', url: 'https://sq.local/t/SOC-3', title: 'Minimal case', status: EVIDENCE_STATUS, priority: 'low', created_at: '2026-09-18T00:00:00.000Z',
});
check('no code_links key when the record carries none', !('code_links' in minimal.bundle));
check('missing labels/comments/attachments default to empty arrays, not undefined',
  Array.isArray(minimal.bundle.labels) && minimal.bundle.labels.length === 0
  && Array.isArray(minimal.bundle.comments) && minimal.bundle.comments.length === 0
  && Array.isArray(minimal.bundle.attachments) && minimal.bundle.attachments.length === 0);
check('missing body_markdown is an empty string, not undefined', minimal.bundle.body_markdown === '');
check('missing assignee is null', minimal.bundle.assignee === null);

console.log('determinism');
const again = buildEvidenceBundle(baseCase);
check('the same record builds byte-identical JSON', JSON.stringify(again) === JSON.stringify(bundle));
check('key order is fixed', JSON.stringify(Object.keys(bundle)) === JSON.stringify(['source', 'case', 'title', 'legal_hold', 'bundle']));
check('bundle key order is fixed', JSON.stringify(Object.keys(bundle.bundle)) === JSON.stringify(
  ['key', 'url', 'title', 'body_markdown', 'status', 'priority', 'labels', 'assignee', 'created_at', 'comments', 'code_links', 'attachments']
));
check('bundle key order is fixed with no code_links too',
  JSON.stringify(Object.keys(minimal.bundle)) === JSON.stringify(
    ['key', 'url', 'title', 'body_markdown', 'status', 'priority', 'labels', 'assignee', 'created_at', 'comments', 'attachments']
  ));

console.log('size stays under the 5 MiB cap');
const oneHugeComment = buildEvidenceBundle({
  ...baseCase,
  comments: [{ author: 'matt', created_at: baseCase.created_at, body: 'x'.repeat(50_000) }],
});
check('a single very long comment is clipped', oneHugeComment.bundle.comments[0].body.length < 50_000);
check('the clip leaves a marker', oneHugeComment.bundle.comments[0].body.includes('[truncated]'));
check('the clipped bundle serializes well under the cap', Buffer.byteLength(JSON.stringify(oneHugeComment), 'utf8') < 5 * 1024 * 1024);

const manyLongComments = Array.from({ length: 2000 }, (_, i) => ({
  author: `actor_${i}`, created_at: baseCase.created_at, body: 'y'.repeat(3900),
}));
const manyComments = buildEvidenceBundle({ ...baseCase, comments: manyLongComments });
const manyBytes = Buffer.byteLength(JSON.stringify(manyComments), 'utf8');
check('2000 near-cap comments still fit under 5 MiB', manyBytes < 5 * 1024 * 1024, `${manyBytes} bytes`);
check('a case with more comments than fit says so',
  manyComments.bundle.comments.some((c) => /omitted/.test(c.body)));
check('the omitted-count marker comes first, oldest dropped first',
  /omitted/.test(manyComments.bundle.comments[0].body));

console.log('evidenceCall: notable vs incident routing');
const notableCall = evidenceCall('n_9f2c', bundle, 7);
check('a plain detection id is a notable', notableCall.method === 'POST' && notableCall.path === '/api/slam/notables/n_9f2c/evidence');
check('idempotency key is per case and version', notableCall.idempotencyKey === 'sq-SOC-2-evidence-7');
check('the body is the deposit body', notableCall.body === bundle);

const incidentCall = evidenceCall('INC-42', bundle, 3);
check('an INC-<n> id is an incident', incidentCall.path === '/api/slam/incidents/INC-42/evidence');
check('incident routing is case-insensitive on the prefix', evidenceCall('inc-42', bundle, 1).path === '/api/slam/incidents/inc-42/evidence');
check('incident idempotency key still keys off the case and version', incidentCall.idempotencyKey === 'sq-SOC-2-evidence-3');

console.log('evidenceCall: same input, same key (a retry replays)');
const retry = evidenceCall('n_9f2c', bundle, 7);
check('same detection/version -> same idempotency key', retry.idempotencyKey === notableCall.idempotencyKey);
check('a different version is a different key', evidenceCall('n_9f2c', bundle, 8).idempotencyKey !== notableCall.idempotencyKey);

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
