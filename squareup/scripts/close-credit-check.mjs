#!/usr/bin/env node
/**
 * Who a merge-webhook close is credited to, which identities are integrations,
 * and the new-project status list (#450). No database.
 *
 *   node --experimental-strip-types scripts/close-credit-check.mjs
 */
import { readFileSync } from 'node:fs';
import { closeCreditCandidates } from '../src/lib/close-credit.ts';
import { isIntegrationActor } from '../src/lib/integration-actors.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const handles = (i) => closeCreditCandidates(i).map((c) => `${c.handle}:${c.agentOnly ? 'agent' : 'any'}`).join(',');

check('a [handle] body prefix is credited first, as an agent',
  handles({ body: '[otter_47] fixes PROJ-12', commitMessage: null, author: 'shared-bot' }) === 'otter_47:agent,shared-bot:any');
check('a Co-authored-by trailer is credited when the body has no prefix',
  handles({ body: 'plain', commitMessage: 'x\n\nCo-authored-by: worker-01 <w@x>', author: null }) === 'worker-01:agent');
check('with no attribution the PR author login is the candidate, person or agent',
  handles({ body: 'plain', commitMessage: null, author: 'alice' }) === 'alice:any');
check('a model trailer credits nobody',
  handles({ body: null, commitMessage: 'x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>', author: null }) === '');
check('nothing named, nothing credited', handles({ body: null, commitMessage: null, author: null }) === '');
check('the same login by prefix and author is one candidate',
  handles({ body: '[Alice] x', commitMessage: null, author: 'alice' }) === 'Alice:agent');
check('an integration identity is never credited with a close',
  handles({ body: '[github] x', commitMessage: null, author: 'caver' }) === '');

check('caver, github and forgejo are integrations, case-insensitively',
  isIntegrationActor('caver') && isIntegrationActor('GitHub') && isIntegrationActor(' forgejo '));
check('an ordinary agent or person is not',
  !isIntegrationActor('caver-otter_47') && !isIntegrationActor('alice') && !isIntegrationActor(null));

// New projects start without the two RedEye-only statuses; the Waiting stages
// the generic gate flow uses stay.
const model = readFileSync(new URL('../src/lib/model.ts', import.meta.url), 'utf8');
const start = model.indexOf('export const DEFAULT_STATUSES');
const block = model.slice(start, model.indexOf('\n];', start));
check('new projects do not get Waiting: Security', !block.includes("name: 'Waiting: Security'"));
check('new projects do not get Evidence Retention', !block.includes("name: 'Evidence Retention'"));
check('new projects still get Open, Done and the QA and Merge stages',
  ['Open', 'Done', 'Waiting: QA', 'Waiting: Merge'].every((n) => block.includes(`name: '${n}'`)));
const positions = [...block.matchAll(/position: (\d+)/g)].map((m) => Number(m[1]));
check('positions are contiguous from 0', positions.length > 0 && positions.every((p, i) => p === i), positions.join(','));

// The receiver credits the event it writes, and the Team page counts the rest.
const rx = readFileSync(new URL('../src/lib/webhook-receiver.ts', import.meta.url), 'utf8');
check('the merge close event carries the credited actor',
  rx.includes("actor_id: credited?.id ?? null, kind: 'issue.transitioned'"));
const team = readFileSync(new URL('../src/lib/team.ts', import.meta.url), 'utf8');
check('Team counts actorless closes on their own line',
  team.includes('code_host_closed') && team.includes("e.actor_id is null and e.kind = 'issue.transitioned'"));
check('Team Closed counts any actor moving to done, API moves included',
  team.includes("e.kind = 'issue.transitioned' and st.category = 'done')::int as closed"));

// Integration actors stay out of the per-actor groups (#454).
check('Team keeps integration actors out of the fleets',
  team.includes('if (s.integration) {') && team.includes('integrations }'));
const teamPage = readFileSync(new URL('../src/app/team/page.tsx', import.meta.url), 'utf8');
check('Team page shows integrations only as one collapsed summary',
  teamPage.includes('<summary className="cursor-pointer">Integrations</summary>'));

const dash = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
check('Dashboard Agents panel leaves integration actors out',
  dash.includes("lower(a.handle) <> all($1::text[])") && dash.includes('[INTEGRATION_HANDLES]'));

if (failures) { console.log(`close-credit: ${failures} check(s) failed`); process.exit(1); }
console.log('close-credit: all checks passed');
