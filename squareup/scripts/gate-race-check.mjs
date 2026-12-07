#!/usr/bin/env node
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
/**
 * Two CI deliveries for the same PR must not be able to un-fail a gate (SQ-951).
 *
 * THE DEFECT. Handling a check webhook was a read-decide-write with no lock and
 * no compare-and-set. `checksAt` read the checks, `applyGateOutcome` compared
 * the result against a `status_name` captured by an EARLIER query in a possibly
 * different request, and `moveTicket` wrote with a bare update. GitHub delivers
 * `check_run` per job plus `check_suite` routinely within the same second, so
 * two deliveries could interleave like this:
 *
 *   A  security-scan = failure   sees {security failed}, author owes work
 *   B  qa-review     = success   sees {qa green} ONLY, because A's event had
 *                                not committed when B read, so it concludes
 *                                "every check green" -> Waiting: Merge
 *
 * B's write lands second and the board says the ticket is ready to merge while
 * the security scan is on record as failed. Nothing errors. On this fleet a
 * security finding freezes every lane, so a gate that silently reports a pass it
 * never got is the worst direction for this to fail in.
 *
 * WHY IT GOES THROUGH THE EDGE, like the lost-update probe. Two things cannot be
 * reproduced in one process. `src/lib/db.ts` caps `SQUAREUP_DB_POOL_MAX` at 1 by
 * default, so two in-process calls queue on a single connection and serialise
 * for a reason that has nothing to do with the fix. And production is Netlify
 * functions: many instances, each with its own pool, which is exactly why the
 * fix has to be a DATABASE row lock rather than anything in-process. Posting two
 * signed deliveries concurrently is the only way to exercise the real thing.
 *
 *   doppler run -p squareup -c prd -- node scripts/gate-race-check.mjs [baseUrl]
 *
 * Point it at a PR preview to test a branch. Against production it tests what is
 * deployed. It works on a probe project of its own and drops it at the end, so
 * it never touches a real ticket.
 */
import pg from 'pg';
import { createProbeProject, dropProbeProject, sweepStaleProbeProjects } from './lib/probe-project.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const SECRET = process.env.SQUAREUP_GITHUB_WEBHOOK_SECRET;
const TAG = randomBytes(3).toString('hex');
const REPO = `redeyesecurity/gate-race-probe-${TAG}`;
// The race is intermittent: it landed 1 round in 6 on the first production run.
// So the count is a knob, and a run that is proving a FIX should use a lot more
// than a run that is only looking for the defect. GATE_RACE_ROUNDS=30 is a
// reasonable post-fix bar.
const ROUNDS = Number(process.env.GATE_RACE_ROUNDS ?? 6);
const STAGE_MERGE = 'Waiting: Merge';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

if (!SECRET) {
  console.error('SQUAREUP_GITHUB_WEBHOOK_SECRET is not set; run under doppler');
  process.exit(2);
}

const db = new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

function post(name, status, conclusion, sha, pr) {
  const body = JSON.stringify({
    repository: { full_name: REPO, html_url: `https://github.com/${REPO}` },
    check_run: {
      name, status, conclusion, head_sha: sha,
      check_suite: { head_branch: 'fix/gate-race-probe' },
      pull_requests: [{ number: pr }],
    },
  });
  const sig = createHmac('sha256', SECRET).update(body).digest('hex');
  return fetch(`${BASE}/api/v1/webhooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': UA,
      'x-github-event': 'check_run',
      'x-github-delivery': randomUUID(),
      'x-hub-signature-256': `sha256=${sig}`,
    },
    body,
  });
}

async function statusOf(issueId) {
  const { rows: [r] } = await db.query(
    `select s.name from squareup.issues i join squareup.statuses s on s.id = i.status_id where i.id = $1`,
    [issueId]);
  return r?.name ?? null;
}

async function makeTicket(probe, inProgressId, label, pr) {
  // The number is ALLOCATED from the project counter, never taken from a literal
  // or from max(number). A probe that inserted a row without advancing
  // next_number left the counter handing out numbers that already existed, and
  // that took issue creation down on production for three roles (SQ-811).
  const { rows: [alloc] } = await db.query(
    `update squareup.projects set next_number = next_number + 1
      where id = $1 returning next_number - 1 as n`, [probe.projectId]);
  const number = alloc.n;
  const { rows: [issue] } = await db.query(
    `insert into squareup.issues (project_id, number, key, title, status_id)
     values ($1,$2,$3,$4,$5) returning id`,
    [probe.projectId, number, `${probe.projectKey}-${number}`, `gate race ${label}`, inProgressId]);
  await db.query(
    `insert into squareup.code_links (issue_id, url, kind, provider, external_ref, state)
     values ($1,$2,'pr','github',$3,'open')`,
    [issue.id, `https://github.com/${REPO}/pull/${pr}`, `${REPO}#${pr}`]);
  return issue.id;
}

async function main() {
  console.log(`gate-race-check against ${BASE}`);
  await db.connect();
  await sweepStaleProbeProjects(db).catch(() => {});
  const probe = await createProbeProject(db, TAG, { name: 'GateRace' });

  // The Waiting stages the gate maps onto. PROBE_STATUSES deliberately carries
  // only the ordinary board columns, so a gate probe adds its own.
  for (const [n, pos] of [['Waiting: Security', 10], ['Waiting: QA', 11], [STAGE_MERGE, 12]]) {
    await db.query(
      `insert into squareup.statuses (project_id, name, category, position, color, is_default)
       values ($1,$2,'in_progress',$3,'#FF9A3C',false)`, [probe.projectId, n, pos]);
  }
  const { rows: [inProgress] } = await db.query(
    `select id from squareup.statuses where project_id = $1 and name = 'In Progress'`, [probe.projectId]);

  try {
    for (let round = 1; round <= ROUNDS; round++) {
      // A fresh ticket, PR number and sha each round: the gate decision is keyed
      // on the sha, so reuse would let one round read the previous round's checks.
      const sha = randomBytes(20).toString('hex');
      const pr = 4000 + round;
      const issueId = await makeTicket(probe, inProgress.id, `round ${round}`, pr);

      // Fired together. The order is swapped on alternate rounds because the
      // property is "the failing check wins REGARDLESS of arrival order", and
      // testing one order proves half of it.
      const securityFirst = round % 2 === 1;
      const calls = securityFirst
        ? [() => post('security-scan', 'completed', 'failure', sha, pr),
           () => post('qa-review', 'completed', 'success', sha, pr)]
        : [() => post('qa-review', 'completed', 'success', sha, pr),
           () => post('security-scan', 'completed', 'failure', sha, pr)];
      const res = await Promise.all(calls.map((f) => f()));
      const codes = res.map((r) => r.status);
      if (codes.some((c) => c >= 400)) {
        check(`round ${round} deliveries accepted`, false, `http ${codes.join(',')}`);
        continue;
      }

      const final = await statusOf(issueId);
      check(`round ${round} (${securityFirst ? 'security first' : 'qa first'}) does not read as mergeable`,
        final !== STAGE_MERGE,
        `status=${final}`);
    }

    // The control. A ticket whose only check is green SHOULD reach the merge
    // stage, so the assertions above are not passing merely because nothing ever
    // moves. A guard that refused every transition would pass all of them.
    const sha = randomBytes(20).toString('hex');
    const pr = 4999;
    const cleanId = await makeTicket(probe, inProgress.id, 'all green control', pr);
    const r = await post('qa-review', 'completed', 'success', sha, pr);
    const controlStatus = await statusOf(cleanId);
    check('control: an all-green ticket DOES reach the merge stage',
      r.status < 400 && controlStatus === STAGE_MERGE, `http ${r.status} status=${controlStatus}`);
  } finally {
    await dropProbeProject(db, probe).catch((e) => console.error('cleanup failed:', e.message));
    await db.end();
  }

  console.log(failures ? `\n${failures} FAILED` : `\nall ${ROUNDS + 1} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => { console.error(e); try { await db.end(); } catch {} process.exit(1); });
