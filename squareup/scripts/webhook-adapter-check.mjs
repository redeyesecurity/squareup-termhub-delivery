#!/usr/bin/env node
/**
 * The webhook adapters, checked deterministically (SQ-10).
 *
 * A second adapter is only worth having if it lands on the SAME downstream, and
 * every way that fails is silent. A Forgejo signature read with GitHub's
 * encoding refuses every delivery, and the forge's own delivery log shows a 401
 * with no reason. A Forgejo pull request URL built with GitHub's `pull` segment
 * matches no code link, so tickets simply stop moving and look untouched. A
 * commit status whose `pending` is read as a conclusion fails closed into
 * `clear`, which hands work back to an author who owes none. None of those show
 * up as an error anywhere; they show up as a board that stopped.
 *
 * So the pure half is exercised here, against payloads in the shape each forge
 * actually sends, with no database and no live delivery.
 *
 *   node --experimental-strip-types scripts/webhook-adapter-check.mjs
 */
import { createHmac } from 'node:crypto';
import {
  ADAPTERS, firstHeader, forgejoAdapter, githubAdapter, mergedOffDefault, originOf, prUrl, verifySignature,
} from '../src/lib/webhook-adapters.ts';
import { checkState, gateOutcome } from '../src/lib/gate-stage.ts';
import { extractRefs } from '../src/lib/vcs-refs.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const SECRET = 'not-a-real-secret';
const BODY = '{"zen":"design for failure"}';
const hmac = (secret = SECRET, body = BODY) => createHmac('sha256', secret).update(body).digest('hex');
const headers = (map) => (name) => map[name.toLowerCase()] ?? null;
const verify = (adapter, map, secret = SECRET, body = BODY) =>
  verifySignature(adapter, body, headers(map), secret);

// --- signatures: the security boundary, per forge ---------------------------
check('GitHub verifies its own sha256= header',
  verify(githubAdapter, { 'x-hub-signature-256': `sha256=${hmac()}` }) === 'ok');
check('GitHub refuses a bare hex digest, which is not what it sends',
  verify(githubAdapter, { 'x-hub-signature-256': hmac() }) === 'bad_signature');
check('Forgejo verifies its own UNPREFIXED hex header',
  verify(forgejoAdapter, { 'x-forgejo-signature': hmac() }) === 'ok');
check('the Gitea-compatible header is accepted, since older Forgejo sends it',
  verify(forgejoAdapter, { 'x-gitea-signature': hmac() }) === 'ok');
check('so is the GitHub-compatible header, in GitHub encoding',
  verify(forgejoAdapter, { 'x-hub-signature-256': `sha256=${hmac()}` }) === 'ok');
check('a Forgejo digest written in GitHub encoding on the Forgejo header is refused',
  verify(forgejoAdapter, { 'x-forgejo-signature': `sha256=${hmac()}` }) === 'bad_signature');

for (const [name, adapter] of Object.entries(ADAPTERS)) {
  const sig = adapter === githubAdapter
    ? { 'x-hub-signature-256': `sha256=${hmac()}` }
    : { 'x-forgejo-signature': hmac() };
  check(`${name} FAILS CLOSED with no secret configured`,
    verifySignature(adapter, BODY, headers(sig), undefined) === 'not_configured',
    '(an open receiver forges commit links onto tickets)');
  check(`${name} treats an EMPTY secret as unconfigured too`,
    verifySignature(adapter, BODY, headers(sig), '') === 'not_configured');
  check(`${name} refuses a delivery carrying no signature at all`,
    verify(adapter, {}) === 'bad_signature');
  check(`${name} refuses a digest made with a different secret`,
    verify(adapter, sig, 'some-other-secret') === 'bad_signature');
  check(`${name} refuses a digest over a different body`,
    verifySignature(adapter, `${BODY} `, headers(sig), SECRET) === 'bad_signature');
}
check('the two receivers read DIFFERENT secrets, so one cannot forge the other',
  githubAdapter.secretEnv !== forgejoAdapter.secretEnv,
  `(${githubAdapter.secretEnv}, ${forgejoAdapter.secretEnv})`);

// --- headers ----------------------------------------------------------------
check('Forgejo prefers its own event header over the compatibility ones',
  firstHeader(forgejoAdapter.eventHeaders,
    headers({ 'x-forgejo-event': 'pull_request', 'x-gitea-event': 'issues' })) === 'pull_request');
check('a Gitea-only delivery still names its event',
  firstHeader(forgejoAdapter.eventHeaders, headers({ 'x-gitea-event': 'push' })) === 'push');
check('an unheadered delivery names nothing rather than guessing',
  firstHeader(forgejoAdapter.eventHeaders, headers({})) === null);

// --- origin and URL shapes --------------------------------------------------
const ghRepo = { full_name: 'redeyesecurity/caver-go', html_url: 'https://github.com/redeyesecurity/caver-go' };
const fjRepo = { full_name: 'redeyesecurity/caver-go', html_url: 'https://code.etairos.ai/redeyesecurity/caver-go' };
check('the forge is read off the payload, not configured',
  originOf(fjRepo, 'redeyesecurity/caver-go') === 'https://code.etairos.ai');
check('GitHub still resolves to github.com, unchanged',
  originOf(ghRepo, 'redeyesecurity/caver-go') === 'https://github.com');
check('a repository under a path prefix keeps the prefix',
  originOf({ full_name: 'a/b', html_url: 'https://host.example/git/a/b' }, 'a/b') === 'https://host.example/git');
check('an unusable html_url yields no origin rather than a wrong one',
  originOf({ full_name: 'a/b', html_url: 'not a url' }, 'a/b') === '');
check('no repository at all yields no origin', originOf(undefined, '') === '');
check('GitHub puts a pull request at /pull/N',
  prUrl(githubAdapter, 'https://github.com', 'redeyesecurity/caver-go', 12)
    === 'https://github.com/redeyesecurity/caver-go/pull/12');
check('FORGEJO PUTS IT AT /pulls/N, which is the link lookup, not cosmetics',
  prUrl(forgejoAdapter, 'https://code.etairos.ai', 'redeyesecurity/caver-go', 12)
    === 'https://code.etairos.ai/redeyesecurity/caver-go/pulls/12');
check('no origin means no URL is invented',
  prUrl(forgejoAdapter, '', 'redeyesecurity/caver-go', 12) === '');

// --- pull requests: the same subject out of two forges ----------------------
const prPayload = (repo, extra = {}) => ({
  action: 'closed',
  number: 12,
  repository: repo,
  pull_request: {
    number: 12,
    html_url: `${originOf(repo, repo.full_name)}/${repo.full_name}/pull/12`,
    title: 'fix(gates): SQ-14 parity',
    body: 'part of #3346',
    state: 'closed',
    merged: true,
    head: { ref: 'fix/3346-gate-parity' },
    ...extra,
  },
});

const gh = githubAdapter.normalize('pull_request', prPayload(ghRepo));
const fj = forgejoAdapter.normalize('pull_request', prPayload(fjRepo));
check('both adapters produce a pull request subject', gh.subject?.kind === 'pr' && fj.subject?.kind === 'pr');
check('the subject fields match across forges, provider and origin aside',
  JSON.stringify({ ...gh.subject, url: null }) === JSON.stringify({ ...fj.subject, url: null }),
  '(this is the whole point of the split)');
check('MERGED OUTRANKS CLOSED, or a merged PR never advances its ticket',
  gh.subject.state === 'merged' && fj.subject.state === 'merged');
check('a closed but unmerged pull request is closed, not merged',
  forgejoAdapter.normalize('pull_request',
    prPayload(fjRepo, { merged: false })).subject.state === 'closed');
check('an open pull request is open',
  forgejoAdapter.normalize('pull_request',
    prPayload(fjRepo, { merged: false, state: 'open' })).subject.state === 'open');
check('the head branch comes through, since it carries the ticket key',
  fj.subject.branch === 'fix/3346-gate-parity');
check('the repository is named for both', gh.repoFullName === fj.repoFullName);
check('the provider is the one that sent it',
  gh.provider === 'github' && fj.provider === 'forgejo');

// Base branch (#373). A stacked PR merged into its parent's branch has not
// landed, and moving its ticket to done closed CAVER-2857 while the carry to
// main (caver-go#9686) was still open.
const withRepo = (repo, base, extra = {}) =>
  prPayload({ ...repo, default_branch: 'main' }, { base: { ref: base }, ...extra });
const ghMain = githubAdapter.normalize('pull_request', withRepo(ghRepo, 'main'));
const ghStacked = githubAdapter.normalize('pull_request', withRepo(ghRepo, 'search-yield-hysteresis'));
const fjStacked = forgejoAdapter.normalize('pull_request', withRepo(fjRepo, 'search-yield-hysteresis'));
check('the base branch and the default branch come through on both forges',
  ghStacked.subject.baseBranch === 'search-yield-hysteresis' && ghStacked.subject.defaultBranch === 'main'
    && fjStacked.subject.baseBranch === 'search-yield-hysteresis' && fjStacked.subject.defaultBranch === 'main');
check('#373: A MERGE INTO A NON-DEFAULT BRANCH IS OFF-DEFAULT, so it does not finish a ticket',
  mergedOffDefault(ghStacked.subject) && mergedOffDefault(fjStacked.subject));
check('a merge into the default branch still finishes as before',
  !mergedOffDefault(ghMain.subject));
check('unknown base or default is not a mismatch: the old behaviour stands',
  !mergedOffDefault(gh.subject) && !mergedOffDefault(fj.subject));
check('an open or unmerged PR into another branch is not a merge at all',
  !mergedOffDefault(githubAdapter.normalize('pull_request',
    withRepo(ghRepo, 'search-yield-hysteresis', { merged: false })).subject));

// Mergeability. `Boolean(undefined)` is false, and reporting an uncomputed
// pull request as NOT mergeable sends its author to a conflict that is not
// there while the reviewer it actually needs never gets called.
check('UNKNOWN MERGEABILITY IS NOT "not mergeable"',
  fj.subject.mergeable === null,
  '(the field was absent)');
check('null mergeable is unknown too, which is what GitHub sends while it computes',
  githubAdapter.normalize('pull_request', prPayload(ghRepo, { mergeable: null })).subject.mergeable === null);
check('a stated mergeability is recorded',
  githubAdapter.normalize('pull_request',
    prPayload(ghRepo, { mergeable: true, mergeable_state: 'clean' })).subject.mergeable === true);
check('and so is a stated false',
  githubAdapter.normalize('pull_request', prPayload(ghRepo, { mergeable: false })).subject.mergeable === false);

// --- issues and pushes ------------------------------------------------------
const issue = forgejoAdapter.normalize('issues', {
  action: 'closed', repository: fjRepo,
  issue: { number: 7, html_url: 'https://code.etairos.ai/redeyesecurity/caver-go/issues/7', title: 'SQ-9 thing', body: '', state: 'closed' },
});
check('an issue normalises as an issue, closed', issue.subject.kind === 'issue' && issue.subject.state === 'closed');
check('an issue has no branch and no mergeability',
  issue.subject.branch === null && issue.subject.mergeable === null);
const push = forgejoAdapter.normalize('push', {
  ref: 'refs/heads/feat/2799-tokens', repository: fjRepo,
  head_commit: { message: 'feat: implements SQ-31' },
});
check('a push carries its ref and its head commit message',
  push.pushRef === 'refs/heads/feat/2799-tokens' && push.commitMessage === 'feat: implements SQ-31');
check('a push has no subject and no check', push.subject === null && push.check === null);
check('an event with no repository does not throw and names nothing',
  forgejoAdapter.normalize('pull_request', {}).repoFullName === ''
  && githubAdapter.normalize('check_run', {}).check === null);

// --- CI: three vocabularies, one shape --------------------------------------
const ghRun = githubAdapter.normalize('check_run', {
  repository: ghRepo,
  check_run: {
    name: 'security-review', status: 'completed', conclusion: 'success',
    head_sha: 'abc123', check_suite: { head_branch: 'fix/3346-gate-parity' },
    pull_requests: [{ number: 12 }],
  },
});
check('check_run names its gate and its commit',
  ghRun.check?.name === 'security-review' && ghRun.check.sha === 'abc123'
  && ghRun.check.branch === 'fix/3346-gate-parity' && ghRun.check.prNumbers.join() === '12');
check('check_suite names NO gate, so it only recomputes',
  githubAdapter.normalize('check_suite', {
    repository: ghRepo, check_suite: { head_sha: 'abc123', head_branch: 'b', conclusion: 'success' },
  }).check.name === null);

const fjJob = forgejoAdapter.normalize('workflow_job', {
  repository: fjRepo,
  workflow_job: {
    name: 'security-review', status: 'completed', conclusion: 'success',
    head_sha: 'abc123', head_branch: 'fix/3346-gate-parity',
  },
});
check('workflow_job is Forgejo check_run: it names the gate',
  fjJob.check?.name === 'security-review' && fjJob.check.conclusion === 'success'
  && fjJob.check.sha === 'abc123' && fjJob.check.branch === 'fix/3346-gate-parity');
check('workflow_run is Forgejo check_suite: it names no gate',
  forgejoAdapter.normalize('workflow_run', {
    repository: fjRepo,
    workflow_run: { head_sha: 'abc', head_branch: 'b', conclusion: 'success', pull_requests: [{ number: 4 }] },
  }).check.name === null);
check('a workflow_run still carries the pull requests it ran for',
  forgejoAdapter.normalize('workflow_run', {
    repository: fjRepo,
    workflow_run: { head_sha: 'abc', head_branch: 'b', pull_requests: [{ number: 4 }] },
  }).check.prNumbers.join() === '4');

// The commit-status hook, which any external CI can post. One field says both
// "has it finished" and "what did it say", and the split has to survive the
// trip into gate-stage.ts, which owns what counts as passing.
const status = (state, extra = {}) => forgejoAdapter.normalize('status', {
  repository: fjRepo, sha: 'abc123', context: 'qa-review', state,
  branches: [{ name: 'fix/3346-gate-parity' }], ...extra,
}).check;

check('a commit status names its context as the gate', status('success').name === 'qa-review');
check('and takes its branch from the payload, since it names no pull request',
  status('success').branch === 'fix/3346-gate-parity' && status('success').prNumbers.length === 0);
check('a status with no branches falls back to the commit branch',
  status('success', { branches: undefined, commit: { branch: 'main' } }).branch === 'main');
check('the sha survives, since it is what the gate recompute is keyed on',
  status('success').sha === 'abc123');
check('a status naming no sha directly falls back to the commit id',
  status('pending', { sha: undefined, commit: { id: 'deadbeef' } }).sha === 'deadbeef');

check('PENDING IS PENDING, not a failed unknown conclusion',
  checkState(status('pending')) === 'pending',
  '(reading it as failed hands work back to an author who owes none)');
check('a running status is pending too', checkState(status('running')) === 'pending');
check('success passes', checkState(status('success')) === 'passing');
check('failure fails', checkState(status('failure')) === 'failed');
check('Forgejo says `error` where GitHub says `failure`, and it fails too',
  checkState(status('error')) === 'failed');
check('`warning` is not on the allowlist, so it FAILS CLOSED',
  checkState(status('warning')) === 'failed',
  '(an unknown verdict must never walk a ticket to Waiting: Merge)');

// End to end through the module that owns the decision, both forges.
const gates = [
  { name: 'security-review', conclusion: 'success', status: 'completed' },
  { name: 'qa-review', conclusion: null, status: 'pending' },
];
check('a Forgejo pending qa gate parks the ticket in Waiting: QA',
  gateOutcome(gates).stage === 'Waiting: QA');
check('all green through Forgejo statuses reaches Waiting: Merge',
  gateOutcome([status('success'), { ...status('success'), name: 'security-review' }]).stage === 'Waiting: Merge');
check('a failed Forgejo status clears the stage instead of parking the ticket',
  gateOutcome([status('failure')]).kind === 'clear');

// --- references keep their forge --------------------------------------------
const fjRef = extractRefs('part of #3346', 'redeyesecurity/caver-go', 'https://code.etairos.ai')[0];
const ghRef = extractRefs('part of #3346', 'redeyesecurity/caver-go')[0];
check('a reference is HOST-FREE, so mirrors and external_refs survive a move',
  fjRef.ref === 'redeyesecurity/caver-go#3346' && fjRef.ref === ghRef.ref);
check('but its URL points at the forge that sent it',
  fjRef.issueUrl === 'https://code.etairos.ai/redeyesecurity/caver-go/issues/3346');
check('and GitHub is still the default, so nothing existing changed',
  ghRef.issueUrl === 'https://github.com/redeyesecurity/caver-go/issues/3346');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
