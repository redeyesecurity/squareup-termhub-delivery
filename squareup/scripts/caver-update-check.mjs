#!/usr/bin/env node
/**
 * Caver case_update mapping, checked deterministically (#246, the SquareUP side
 * of caver-go #4309).
 *
 * Every failure mode here is silent: a close that maps to the wrong column, a
 * reopen that leaves the case in Done, a verdict-only write that closes, an
 * owner that overwrites the assignee with a handle nobody has, a redelivery that
 * moves the case twice. None raises anywhere, so the mapping is pinned here with
 * no database, against the payload shape caver-go documents.
 *
 *   node --experimental-strip-types scripts/caver-update-check.mjs
 */
import {
  normalizeCaverUpdate, isCaseUpdate, moveFor, planCaseUpdate, resolutionFor, updateLine,
} from '../src/lib/caver-update.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const STATUSES = [
  { name: 'Open', category: 'todo' }, { name: 'In Progress', category: 'in_progress' },
  { name: 'In Review', category: 'in_progress' }, { name: 'Done', category: 'done' }, { name: 'Closed', category: 'done' },
];
const ctx = (statusName, statusCategory, ownerIsActor = false) => ({ statusName, statusCategory, statuses: STATUSES, ownerIsActor });

// The shape caver-go #4309 sends (docs/contracts/case-tool-api.md, Events out).
const closeNotable = {
  kind: 'case_update', object: 'notable', id: 'n_9f2c',
  external_ref: { system: 'squareup', key: 'soc-2', url: 'https://sq.example/t/SOC-2' },
  change: { status: 'closed', disposition: 'false_positive' }, prev: { status: 'in_progress', disposition: '' },
  actor: 'alice', note: 'benign admin script', at: 1789857254,
  links: { caver: 'https://caver.example/notables/n_9f2c' },
};

// --- recognition -------------------------------------------------------------
check('a case_update is recognized by body kind', isCaseUpdate(closeNotable, null));
check('a case_update is recognized by the X-Caver-Event header alone', isCaseUpdate({ object: 'notable' }, 'case_update'));
check('a detection is not a case_update', !isCaseUpdate({ title: 'x', severity: 'high' }, null));

// --- normalization -----------------------------------------------------------
const u = normalizeCaverUpdate(closeNotable);
check('normalizes object, id, case key (upper-cased), actor, note, link',
  u && u.object === 'notable' && u.id === 'n_9f2c' && u.caseKey === 'SOC-2' && u.actor === 'alice' &&
  u.note === 'benign admin script' && u.caverUrl === 'https://caver.example/notables/n_9f2c');
check('epoch seconds become ISO', u && u.at === '2026-09-19T22:34:14.000Z', u && u.at);
check('an update with no object or id is null (nothing to act on)',
  normalizeCaverUpdate({ kind: 'case_update', change: { status: 'closed' } }) === null &&
  normalizeCaverUpdate({ kind: 'case_update', object: 'ticket', id: 'x' }) === null);
check('an id with a slash is refused (it would be a path)', normalizeCaverUpdate({ kind: 'case_update', object: 'notable', id: 'a/b' }) === null);
check('a detection payload is not normalized as an update', normalizeCaverUpdate({ title: 'x' }) === null);

// --- moves -------------------------------------------------------------------
check('closed -> close', moveFor(u) === 'close');
check('resolved and dismissed are closes too',
  moveFor(normalizeCaverUpdate({ ...closeNotable, change: { status: 'resolved' } })) === 'close' &&
  moveFor(normalizeCaverUpdate({ ...closeNotable, change: { status: 'dismissed' } })) === 'close');
check('a verdict with no status closes (close-as-verdict is one call)',
  moveFor(normalizeCaverUpdate({ ...closeNotable, change: { disposition: 'true_positive' }, prev: { disposition: '' } })) === 'close');
check('a verdict on an already-closed notable does not close again',
  moveFor(normalizeCaverUpdate({ ...closeNotable, change: { disposition: 'duplicate' }, prev: { status: 'closed', disposition: '' } })) === null);
const reopen = normalizeCaverUpdate({ ...closeNotable, change: { status: 'in_progress' }, prev: { status: 'closed' } });
check('closed -> in_progress is a reopen', moveFor(reopen) === 'reopen');
const inc = normalizeCaverUpdate({ kind: 'case_update', object: 'incident', id: 'INC-7', change: { state: 'closed', disposition: 'benign_positive' }, prev: { state: 'triage' }, actor: 'bob' });
check('an incident closes on state, not status', moveFor(inc) === 'close');
const ack = normalizeCaverUpdate({ kind: 'case_update', object: 'incident', id: 'INC-8', change: { acknowledged: true }, prev: { acknowledged: false }, actor: 'bob' });
check('acknowledged -> acknowledge', moveFor(ack) === 'acknowledge');
const own = normalizeCaverUpdate({ kind: 'case_update', object: 'notable', id: 'n1', change: { owner: 'carol' }, prev: { owner: '' }, actor: 'bob' });
check('an owner change alone is no move', moveFor(own) === null);

check('closed:true closes whatever the status text says',
  moveFor(normalizeCaverUpdate({ ...closeNotable, change: { status: 'done_by_policy', closed: true }, prev: { status: 'new', closed: false } })) === 'close');
check('closed true->false reopens even with no status in the change',
  moveFor(normalizeCaverUpdate({ ...closeNotable, change: { closed: false }, prev: { closed: true } })) === 'reopen');
check('an incident closed flag closes',
  moveFor(normalizeCaverUpdate({ kind: 'case_update', object: 'incident', id: 'INC-9', change: { state: 'closed', closed: true }, prev: { state: 'triage', closed: false }, actor: 'bob' })) === 'close');
check('closed:false with a terminal status text is not a close (the flag wins)',
  moveFor(normalizeCaverUpdate({ ...closeNotable, change: { status: 'resolved', closed: false }, prev: { status: 'new', closed: false } })) === null);

// --- plans -------------------------------------------------------------------
let p = planCaseUpdate(u, ctx('In Progress', 'in_progress'));
check('close from In Progress -> Done with the verdict as resolution and a label',
  p.status === 'Done' && p.resolution === 'false positive' && p.label === 'caver:false_positive' && p.assignee === null);
check('the comment names the actor, the move, the verdict, the note and the link',
  p.comment === '[caver] alice closed the notable as false_positive in Caver: benign admin script (https://caver.example/notables/n_9f2c)', p.comment);
p = planCaseUpdate(u, ctx('Done', 'done'));
check('close on a case already Done does not move it again (redelivery, second close)', p.status === null && p.resolution === 'false positive');
p = planCaseUpdate(reopen, ctx('Done', 'done'));
check('reopen from Done -> In Progress', p.status === 'In Progress' && p.resolution === null);
p = planCaseUpdate(reopen, ctx('In Review', 'in_progress'));
check('reopen on a case that is not Done leaves the column alone', p.status === null);
p = planCaseUpdate(ack, ctx('Open', 'todo'));
check('acknowledge from Open -> In Progress', p.status === 'In Progress');
p = planCaseUpdate(ack, ctx('In Review', 'in_progress'));
check('acknowledge on a case already in progress does not move it', p.status === null);
p = planCaseUpdate(inc, ctx('Open', 'todo'));
check('incident close -> Done, benign positive', p.status === 'Done' && p.resolution === 'benign positive' && p.label === 'caver:benign_positive');
p = planCaseUpdate(own, ctx('Open', 'todo', true));
check('an owner that is a SquareUP actor becomes the assignee', p.assignee === 'carol' && p.status === null);
p = planCaseUpdate(own, ctx('Open', 'todo', false));
check('an owner nobody has is named in the comment, not assigned', p.assignee === null && p.comment.includes('assigned it to carol'));
const unown = normalizeCaverUpdate({ kind: 'case_update', object: 'notable', id: 'n1', change: { owner: '' }, prev: { owner: 'carol' }, actor: 'bob' });
p = planCaseUpdate(unown, ctx('Open', 'todo'));
check('an owner cleared unassigns', p.assignee === '' && p.comment.includes('unassigned it'));
const noop = normalizeCaverUpdate({ kind: 'case_update', object: 'notable', id: 'n1', change: {}, prev: {}, actor: 'bob' });
p = planCaseUpdate(noop, ctx('Open', 'todo'));
check('an update with nothing SquareUP maps still records a comment', p.status === null && p.comment === '[caver] bob updated the notable in Caver');
const done = { name: 'Resolved', category: 'done' };
p = planCaseUpdate(u, { statusName: 'Open', statusCategory: 'todo', statuses: [{ name: 'Open', category: 'todo' }, done], ownerIsActor: false });
check('a project without Done closes into its first done-category status', p.status === 'Resolved');

// --- resolution map matches caver-sync-plan's reverse map ----------------------
check('the four verdicts map to resolutions, anything else to none',
  resolutionFor('true_positive') === 'true positive' && resolutionFor('benign_positive') === 'benign positive' &&
  resolutionFor('false_positive') === 'false positive' && resolutionFor('duplicate') === 'duplicate' && resolutionFor('') === null && resolutionFor('weird') === null);
check('the comment line is bounded', updateLine({ ...u, note: 'x'.repeat(3000) }, 'close').length <= 1500);

console.log(failures === 0 ? '\ncaver-update-check: all checks passed' : `\ncaver-update-check: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
