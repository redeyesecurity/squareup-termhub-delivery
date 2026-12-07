#!/usr/bin/env node
/**
 * Issue-linked chat is copied onto the ticket at post time (SQ-863).
 *
 * Two implementations look identical today and diverge the day the room ages
 * out. A read-time join on `chat_messages.issue_id` answers the activity
 * endpoint correctly right now, and on day 31 every issue's history develops
 * holes exactly where the oldest discussion was. The load-bearing rule is
 * therefore "the issue holds its own copy", and a check that only asserts the
 * parser would pass both.
 *
 * Offline: the parser and the payload shape are pure, and the call sites are
 * pinned against source so a join cannot land without this going red.
 *
 *   node --experimental-strip-types scripts/issue-chat-mirror-check.mjs
 */
import { readFileSync } from 'node:fs';
import {
  CHAT_MESSAGE_EVENT, EDIT_UPDATES_MIRROR, ISSUE_REF, SANDBOX_ROOM,
  chatMirrorPayload, issueKeysIn, roomMirrorsToIssues,
} from '../src/lib/issue-chat-mirror.ts';
import { SANDBOX_ROOM as GUARD_SANDBOX } from '../src/lib/chat-guard.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

// --- the event kind is a real name, not whatever the constant happens to be
check('the event kind is chat.message', CHAT_MESSAGE_EVENT === 'chat.message');
check('edits do not update the mirror', EDIT_UPDATES_MIRROR === false);
check('sandbox is the room the guard already exempts', SANDBOX_ROOM === 'sandbox' && SANDBOX_ROOM === GUARD_SANDBOX);

// --- keys: every ticket the line names, not only the first ---------------
check('no keys in a people-sized line', issueKeysIn('taking the next one') .length === 0);
check('one key in the body', issueKeysIn('taking SQ-863, ~2h').join(',') === 'SQ-863');
check('two keys both land, first-seen order',
  issueKeysIn('SQ-863 and SQ-867, same sprint').join(',') === 'SQ-863,SQ-867',
  'taking only the first is the silent defect: the second ticket never sees the line');
check('a repeated key is stored once',
  issueKeysIn('SQ-863 then SQ-863 again').join(',') === 'SQ-863');
check('an explicit key is included even when the body names others',
  issueKeysIn('also SQ-867', 'SQ-863').join(',') === 'SQ-863,SQ-867');
check('explicit and body of the same key collapse',
  issueKeysIn('taking SQ-863', 'sq-863').join(',') === 'SQ-863');
check('a junk explicit key is dropped, not stored',
  issueKeysIn('hello', 'not-a-key').length === 0);
check('lower-case keys in the body do not match, same as the room auto-link',
  issueKeysIn('taking sq-863').length === 0,
  'widening the regex here would link tickets the room does not');

// The regex the parser uses is the same object the room posts with. Drift
// would re-open the "body names it, issue never sees it" gap in one direction
// or start linking tickets the room does not in the other.
check('ISSUE_REF still requires an uppercase project key',
  new RegExp(ISSUE_REF.source).test('SQ-1') && !new RegExp(ISSUE_REF.source).test('sq-1'));

// --- sandbox is not a record ----------------------------------------------
check('a named room mirrors', roomMirrorsToIssues('main') === true && roomMirrorsToIssues('pm') === true);
check('sandbox does not', roomMirrorsToIssues('sandbox') === false && roomMirrorsToIssues('Sandbox') === false,
  'test posts would otherwise land on real tickets');

// --- the copy is the text, not a pointer back at the room -----------------
const payload = chatMirrorPayload({
  room: 'main', messageId: 15790, body: 'taking SQ-863, ~2h', createdAt: '2026-09-03T16:36:28.000Z',
});
check('payload carries the body, not just the message id',
  payload.body_markdown === 'taking SQ-863, ~2h' && payload.message_id === '15790' && payload.room === 'main');
check('message_id is a string even when the row id is a number',
  chatMirrorPayload({ room: 'pm', messageId: 1, body: 'x', createdAt: 't' }).message_id === '1');

// --- call sites: a join cannot land without this going red ----------------
const activitySrc = read('../src/lib/model.ts');
const activityStart = activitySrc.indexOf('export async function issueActivity');
const activityFn = activitySrc.slice(activityStart, activitySrc.indexOf('\n}\n', activityStart));
check('issueActivity exists', activityStart !== -1);
check('issueActivity does not join chat_messages',
  !/chat_messages/.test(activityFn),
  'a join looks right today and holes the record the day the room ages out');
check('issueActivity reads events', /from squareup\.events/.test(activityFn));

const chatMsgsSrc = read('../src/lib/model.ts');
const chatFnStart = chatMsgsSrc.indexOf('export async function issueChatMessages');
const chatFn = chatMsgsSrc.slice(chatFnStart, chatMsgsSrc.indexOf('\n}\n', chatFnStart));
check('issueChatMessages exists', chatFnStart !== -1);
check('issueChatMessages filters on the event kind, not a join',
  chatFn.includes('CHAT_MESSAGE_EVENT') && !/from\s+squareup\.chat_messages|join\s+squareup\.chat_messages/i.test(chatFn));

// The insert moved into src/lib/chat-post.ts (#443) so dispatch's `@fleet`
// line is the same row a typed one is. The route must still go through it,
// and it must still mirror.
const routeSrc = read('../src/app/api/v1/chat/rooms/[room]/messages/route.ts');
const postSrc = read('../src/lib/chat-post.ts');
check('POST writes through insertRoomMessage',
  /await insertRoomMessage\(/.test(routeSrc) && !/insert into squareup\.chat_messages/i.test(routeSrc));
check('insertRoomMessage mirrors through mirrorChatToIssues',
  /await mirrorChatToIssues\(/.test(postSrc),
  'writing the event inline is how the next edit forgets the sandbox skip');
check('insertRoomMessage still uses issueKeysIn for the issue_id column or the mirror',
  /issueKeysIn\(/.test(postSrc));

const delSrc = read('../src/app/api/v1/chat/rooms/[room]/messages/[id]/route.ts');
check('DELETE un-mirrors before deleting the room row', (() => {
  const un = delSrc.indexOf('unmirrorChatMessage');
  const gone = delSrc.search(/delete from squareup\.chat_messages/i);
  return un !== -1 && gone !== -1 && un < gone;
})(), 'events first: if the room row went first and the request died, the durable copy would keep the secret');
check('DELETE does not update the payload in place',
  !/payload.*body_markdown/.test(delSrc));

const getSrc = read('../src/app/api/v1/issues/[key]/messages/route.ts');
check('GET /issues/{key}/messages does not join chat_messages',
  !/from\s+squareup\.chat_messages|join\s+squareup\.chat_messages/i.test(getSrc));
check('GET /issues/{key}/messages reads issueChatMessages',
  getSrc.includes('issueChatMessages'));

// The mutation the parser cases cannot catch: a first-match-only issueKeysIn
// still extracts SQ-863 from a two-key line, so every one-key assertion stays
// green. This is the one that would have shipped.
check('the second key is not a substring coincidence',
  issueKeysIn('SQ-863 and SQ-867, same sprint')[1] === 'SQ-867');

console.log(failures ? `\n${failures} failure(s)` : '\nissue-chat-mirror: all checks pass');
process.exit(failures ? 1 : 0);
