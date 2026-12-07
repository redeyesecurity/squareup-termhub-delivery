#!/usr/bin/env node
/**
 * A forge issue opened in a work repo becomes its SquareUP ticket (SQ-1410,
 * #326).
 *
 * The flow gap this closes was itself silent, which is the whole lesson: the
 * webhook subscribed to `check_suite` and `pull_request` only, agents were
 * meant to file tickets by hand, and nobody noticed until an audit counted
 * 1,116 open caver-go issues and 137 open caver-collector issues with no
 * ticket. Every way the replacement can fail is silent in the same way, so it
 * is checked here with no database and no live delivery:
 *
 *   - A mapping that parses wrong files a repo's issues NOWHERE, and nothing
 *     anywhere errors. One malformed entry must not take the other repos with
 *     it either.
 *   - A lookup that misses makes a redelivery, or an issue an agent already
 *     filed by hand, into a SECOND ticket, which is the 52-ticket hand import
 *     all over again with worse provenance.
 *   - A close comment built from the server's clock differs on every
 *     redelivery, so the dedupe cannot see it and the ticket grows a comment
 *     per retry.
 *   - A quoted mirror claim in the issue's own text makes the new ticket a
 *     second answer for somebody else's issue number, and the next PR saying
 *     `fixes #N` walks it to done. That one is silent AND destructive.
 *   - And the rule that is not negotiable: this path must never close a
 *     ticket. Done-evidence and the sidecar own closing (#321, #325).
 *
 * The payloads below were CAPTURED, not written: they are real `issues`
 * deliveries from this repo's own webhook (hook 670441046, deliveries
 * 3846133013828075520 `opened` and 3846117938457214976 `closed`), trimmed to
 * the fields the adapter reads. A fixture that invents the interface under
 * test cannot fail in the direction that matters.
 *
 *   node --experimental-strip-types scripts/issue-intake-check.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLOSE_NOTES_STATUS, EXCERPT_MAX, ISSUE_EVENT, PROJECT_MAP_ENV,
  defuseMirrorClaims, factsOf, parseProjectMap, planIssueIntake, projectForRepo, ticketBody,
} from '../src/lib/issue-intake.ts';
import { githubAdapter } from '../src/lib/webhook-adapters.ts';
import { mirrorBodyPattern } from '../src/lib/vcs-refs.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, '..', p), 'utf8');

const MAP = parseProjectMap('redeyesecurity/caver-go=CAVER,redeyesecurity/caver-collector=CC');

// --- the mapping is config, and config is where it fails ---------------------
check('two repos map to two projects',
  projectForRepo('redeyesecurity/caver-go', MAP) === 'CAVER'
  && projectForRepo('redeyesecurity/caver-collector', MAP) === 'CC');
check('a repo nobody mapped files nowhere, rather than into the first project',
  projectForRepo('redeyesecurity/redeye_squareup', MAP) === null);
check('there is NO built-in repo list, so an empty setting maps nothing',
  parseProjectMap('').length === 0 && parseProjectMap(undefined).length === 0
  && projectForRepo('redeyesecurity/caver-go', parseProjectMap(undefined)) === null,
  '(a default would be the hardcoding #326 asked us not to write)');
check('newlines and semicolons separate entries too, so the value is readable in a compose file',
  parseProjectMap('redeyesecurity/caver-go=CAVER\n redeyesecurity/caver-collector=CC ;').length === 2);
check('a short repo name is honoured, because that is what an operator writes',
  projectForRepo('redeyesecurity/caver-go', parseProjectMap('caver-go=CAVER')) === 'CAVER');
check('but a short CONFIG key never swallows a different owner\'s repo of the same name',
  projectForRepo('someoneelse/caver-go', parseProjectMap('redeyesecurity/caver-go=CAVER')) === null);
check('repo matching is case-insensitive, as forge repo names are',
  projectForRepo('RedEyeSecurity/Caver-Go', MAP) === 'CAVER');
const mixed = parseProjectMap('redeyesecurity/caver-go=CAVER,this one is broken,=CC,x=,redeyesecurity/caver-collector=CC');
check('ONE malformed entry is dropped and the rest still map',
  mixed.length === 2 && projectForRepo('redeyesecurity/caver-collector', mixed) === 'CC',
  '(a typo must not take intake down for the repos written correctly)');

// --- which deliveries do anything -------------------------------------------
const facts = (over = {}) => ({
  event: ISSUE_EVENT, action: 'opened', repoFullName: 'redeyesecurity/caver-go',
  origin: 'https://github.com', number: 3346, title: 'A thing', body: 'because of a reason',
  url: 'https://github.com/redeyesecurity/caver-go/issues/3346', state: 'open', at: null, ...over,
});
const plan = (over = {}, map = MAP) => planIssueIntake(facts(over), map);

check('an opened issue in a mapped repo files a ticket', plan().kind === 'create');
check('a closed issue plans a comment, never a close',
  plan({ action: 'closed', state: 'closed' }).kind === 'comment');
check('a reopened issue plans a comment', plan({ action: 'reopened' }).kind === 'comment');
for (const action of ['labeled', 'unlabeled', 'assigned', 'edited', 'transferred', 'deleted', 'locked', null]) {
  check(`action ${action ?? '(none)'} does nothing`, plan({ action }).kind === 'ignore');
}
check('a pull_request delivery does nothing here, whatever its action',
  plan({ event: 'pull_request' }).kind === 'ignore');
check('an unmapped repo does nothing, including on a close',
  plan({ action: 'closed' }, parseProjectMap('other/repo=X')).kind === 'ignore',
  '(the mapping is the enablement switch, in both directions)');
check('a delivery with no repository does nothing',
  plan({ repoFullName: '' }).kind === 'ignore');
check('a delivery with no issue number does nothing',
  plan({ number: null }).kind === 'ignore' && plan({ number: 0 }).kind === 'ignore');
check('an ignore says WHY, so webhook_events.result is readable',
  typeof plan({ action: 'labeled' }).why === 'string' && plan({ action: 'labeled' }).why.length > 0);

// --- what the ticket says ----------------------------------------------------
const created = plan();
check('external_ref is the host-free ref, so it survives a forge move',
  created.ref === 'redeyesecurity/caver-go#3346');
check('external_url is the issue page the forge named',
  created.url === 'https://github.com/redeyesecurity/caver-go/issues/3346');
check('the title is the issue title', created.title === 'A thing');
check('an issue with no title falls back to the ref rather than filing an untitled ticket',
  plan({ title: null }).title === 'redeyesecurity/caver-go#3346');
check('a very long title is clipped rather than filed whole',
  plan({ title: 'x'.repeat(400) }).title.length === 200);
check('the body links the issue and quotes its text',
  created.body.includes('redeyesecurity/caver-go#3346')
  && created.body.includes('https://github.com/redeyesecurity/caver-go/issues/3346')
  && created.body.includes('> because of a reason'));
check('an issue opened with no description says so instead of quoting nothing',
  plan({ body: null }).body.includes('no description'));
check('the quote is clipped, so a 40k issue does not become a 40k ticket body',
  plan({ body: 'y'.repeat(EXCERPT_MAX * 3) }).body.length < EXCERPT_MAX + 400);
check('the done-requirement note is NOT written here',
  !created.body.includes('**Done requirement.**'),
  '(createIssue appends it for every create; a second copy would read twice)');
check('the forge issue is labelled as such, and by repo, so the import is filterable',
  created.labels.includes('forge-issue') && created.labels.includes('caver-go'));

// --- the mirror claim, pinned against the module that does the matching -----
//
// mirrorBodyPattern is a POSTGRES pattern; `[[:space:]]` and `\M` have no JS
// equivalent, so it is translated here, narrowly and visibly, to run the real
// thing's real output against the real body text.
const asJs = (pg) => new RegExp(pg.replace(/\[\[:space:\]\]/g, '\\s').replace(/\\M/g, '\\b'), 'i');
const refOf = (repo, n) => ({
  repoFullName: `redeyesecurity/${repo}`, repoShortName: repo, number: n,
  ref: `redeyesecurity/${repo}#${n}`, implemented: false, closes: false,
  issueUrl: `https://github.com/redeyesecurity/${repo}/issues/${n}`,
});
check('the body IS resolvable as the mirror of its own issue',
  asJs(mirrorBodyPattern(refOf('caver-go', 3346))).test(created.body),
  '(this is what lets a PR saying "part of #3346" reach the ticket)');

// The labels vcs-link.ts actually matches on, read back out of its own
// generated pattern, so adding one there fails this until intake defuses it.
const labels = /^\((.+?)\)\[\[:space:\]\]/.exec(mirrorBodyPattern(refOf('caver-go', 3346)))[1]
  .split('|').map((l) => l.replace(/\\/g, ''));
check('every mirror label vcs-link.ts matches on is known here',
  labels.length >= 4, `(${labels.join(', ')})`);
for (const label of labels) {
  const quoted = plan({ body: `Background: ${label} caver-go#99 covers the other half.` });
  check(`a quoted "${label}" claim on #99 does NOT make this ticket answer for #99`,
    !asJs(mirrorBodyPattern(refOf('caver-go', 99))).test(quoted.body),
    '(it would, and the next "fixes #99" would walk this ticket to done)');
  check(`...and the quoted claim is still readable to a person`,
    quoted.body.includes(label) && quoted.body.includes('/issues/99'));
}
check('a bare mention in quoted text is left exactly as written',
  plan({ body: 'see #99 and part of #100' }).body.includes('see #99 and part of #100'),
  '(neither was ever a mirror claim, so neither needs defusing)');
check('defusing carries the issue\'s own forge, not github.com by default',
  defuseMirrorClaims('Mirrors caver-go#99', 'redeyesecurity/caver-go', 'https://code.etairos.ai')
    .includes('https://code.etairos.ai/redeyesecurity/caver-go/issues/99'));

// --- the close/reopen comment, and why it carries the forge's clock ----------
const closed = plan({ action: 'closed', state: 'closed', at: '2026-10-03T00:43:48Z' });
check('a close comment links the issue and names the forge\'s own time',
  closed.body.includes('https://github.com/redeyesecurity/caver-go/issues/3346')
  && closed.body.includes('2026-10-03T00:43:48Z'));
check('a close comment asks for final notes and says the ticket is not marked Done',
  /done-evidence/i.test(closed.body) && /In Review/.test(closed.body) && /not marked Done/.test(closed.body));
check('a close asks for notes, a reopen does not',
  closed.asksForNotes === true && plan({ action: 'reopened' }).asksForNotes === false);
check('the same close delivered twice produces the IDENTICAL comment, so it dedupes',
  closed.body === plan({ action: 'closed', state: 'closed', at: '2026-10-03T00:43:48Z' }).body);
check('a SECOND, genuine close produces a different comment, so it is not swallowed',
  closed.body !== plan({ action: 'closed', state: 'closed', at: '2026-10-05T09:00:00Z' }).body);
check('a close is only restated while the ticket is open', closed.onlyWhileOpen === true);
check('a REOPEN is recorded wherever the ticket sits',
  plan({ action: 'reopened', at: '2026-10-04T08:00:00Z' }).onlyWhileOpen === false,
  '(a reopen against a done ticket is the surprising case, not the one to hide)');

// --- a REAL delivery, through the real adapter ------------------------------
const fixtures = JSON.parse(src('scripts/lib/issue-intake-deliveries.json'));
for (const [name, payload] of Object.entries(fixtures)) {
  const delivery = githubAdapter.normalize(ISSUE_EVENT, payload);
  check(`the real ${name} delivery normalizes with its action`, delivery.action === name);
  const f = factsOf(delivery);
  check(`the real ${name} delivery yields the issue number, title and page`,
    f.number === payload.issue.number && f.title === payload.issue.title
    && f.url === payload.issue.html_url);
  check(`the real ${name} delivery yields a timestamp from the payload, never a clock read`,
    f.at === (payload.issue.closed_at ?? payload.issue.updated_at));
  const p = planIssueIntake(f, parseProjectMap(`${payload.repository.full_name}=SQ`));
  check(`the real ${name} delivery plans ${name === 'opened' ? 'a create' : 'a comment'}`,
    p.kind === (name === 'opened' ? 'create' : 'comment'));
}
const real = ticketBody(factsOf(githubAdapter.normalize(ISSUE_EVENT, fixtures.opened)), 'redeyesecurity/redeye_squareup#326');
check('a real issue body survives quoting intact (apostrophes, bullets, newlines)',
  real.includes("> Matt, 2026-10-03: 'the rule is github should already have a squareup")
  && real.includes('> - Handle the issues event.'));

// --- the rules that cannot be checked by calling anything -------------------
const receiver = src('src/lib/issue-intake-receiver.ts');
check('the webhook receiver actually calls intake',
  /intakeIssue\(delivery\)/.test(src('src/lib/webhook-receiver.ts')),
  '(unwired, every check above passes and no ticket is ever filed)');
check('intake runs AFTER the existing match paths',
  src('src/lib/webhook-receiver.ts').indexOf('handleSubject(adapter, delivery)')
  < src('src/lib/webhook-receiver.ts').indexOf('intakeIssue(delivery)'),
  '(so an issue whose text claims a key lands on that ticket, not a new one)');
check('a ticket is filed through createIssue, not a hand-rolled insert',
  receiver.includes('createIssue(') && !/insert\s+into\s+squareup\.issues/.test(receiver),
  '(the number allocation, the done-requirement note and the created event all live there)');
const mover = src('src/lib/in-review-move.ts');
check('intake NEVER closes or resolves a ticket',
  !receiver.includes('resolved_at') && !/category\s*=\s*.done./.test(receiver)
  && !mover.includes('resolved_at') && !/category\s*=\s*.done./.test(mover)
  && !/update\s+squareup\.issues\s+set\s+status_id/.test(receiver)
  && (mover.match(/update\s+squareup\.issues\s+set\s+status_id/g) ?? []).length === 1
  && receiver.includes('moveToInReview('),
  '(done-evidence and the sidecar own closing, #321 and #325; the one status write is the shared move to In Review, SQ-1415/SQ-1723)');
check('the close-notes status is In Review, not a done status',
  CLOSE_NOTES_STATUS === 'In Review' && mover.includes(`IN_REVIEW_STATUS = '${CLOSE_NOTES_STATUS}'`));
check('the comment is deduped before it is written',
  receiver.indexOf('from squareup.comments where issue_id') < receiver.indexOf('insert into squareup.comments'));
check('external_ref and external_url are both set on the filed ticket',
  receiver.includes('external_ref: plan.ref') && receiver.includes('external_url: plan.url'));
check('the reporter actor is resolved by PROVIDER, so it stays true after a forge move',
  /lower\(handle\) = lower\(\$1\)/.test(receiver) && receiver.includes('delivery.provider'));
check('the forge actor migration exists',
  /insert into squareup\.actors/.test(src('db/039_forge_actor.sql')));
check(`${PROJECT_MAP_ENV} is documented for operators`,
  src('.env.example').includes(PROJECT_MAP_ENV) && src('docs/SELF-HOSTING.md').includes(PROJECT_MAP_ENV));
check('the filed ticket shows up as something, rather than a raw event kind',
  ['src/app/t/[key]/page.tsx', 'src/app/page.tsx', 'src/components/IssueLive.tsx',
   'src/app/perspective/page.tsx'].every((f) => src(f).includes('vcs.issue_intake')));

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
