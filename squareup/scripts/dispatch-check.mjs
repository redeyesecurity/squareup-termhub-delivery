#!/usr/bin/env node
/**
 * Dispatch (#443): off by default, people only, the claim is the lock, and the
 * endpoint token never leaves the one outbound header.
 *
 * Two halves. The orchestration in src/lib/dispatch.ts is driven with its
 * database writes injected and the endpoint a REAL local HTTP server, so the
 * request that goes out and everything recorded afterwards are read back, not
 * assumed. The route is then driven as Next serves it (scripts/lib/
 * next-route-hooks.mjs) over a fake pool under db.ts, for the two refusals that
 * must happen before anything is touched: switched off, and an agent key.
 *
 *   node --experimental-strip-types scripts/dispatch-check.mjs
 */
import { createServer } from 'node:http';
import { AsyncResource } from 'node:async_hooks';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installNextRouteHooks } from './lib/next-route-hooks.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
installNextRouteHooks(ROOT);
const importSrc = (rel) => import(pathToFileURL(join(ROOT, 'src', rel)).href);

let failed = 0;
function check(name, ok, detail = '') {
  console.info(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` :: ${detail}` : ''}`);
  if (!ok) failed += 1;
}

const D = await importSrc('lib/dispatch.ts');
const TOKEN = 'sk-dispatch-check-SECRET-7f3a9c';

/* ------------------------------------------------------------- the switch */

{
  const base = { SQUAREUP_DISPATCH_ENABLED: '1', SQUAREUP_DISPATCH_BASE_URL: 'http://127.0.0.1:9/v1', SQUAREUP_DISPATCH_MODEL: 'm' };
  check('off by default: nothing set', D.dispatchConfig({}) === null);
  check('off: endpoint set, switch not', D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_ENABLED: undefined }) === null);
  check('off: a typo in the switch fails closed', D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_ENABLED: 'tru' }) === null);
  check('off: switch on, no base URL', D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_BASE_URL: '' }) === null);
  check('off: switch on, no model', D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_MODEL: '' }) === null);
  check('off: a URL that is not http(s)', D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_BASE_URL: 'file:///etc/passwd' }) === null);
  check('off: credentials in the URL are refused, not used',
    D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_BASE_URL: 'https://u:pw@host.example/v1' }) === null);
  const on = D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_TOKEN: TOKEN });
  check('on: appends /chat/completions to a base URL', on?.url === 'http://127.0.0.1:9/v1/chat/completions', on?.url);
  check('on: a full completions URL is kept', D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_BASE_URL: 'http://h:1/v1/chat/completions/' })?.url === 'http://h:1/v1/chat/completions');
  check('on: default timeout', on?.timeoutMs === D.DISPATCH_DEFAULT_TIMEOUT_MS);
  check('on: timeout is clamped', D.dispatchConfig({ ...base, SQUAREUP_DISPATCH_TIMEOUT_MS: '99999999' })?.timeoutMs === D.DISPATCH_MAX_TIMEOUT_MS);
  check('on: no token is allowed (sent without one)', D.dispatchConfig(base)?.token === null);
  check('dispatchEnabled agrees', D.dispatchEnabled(base) && !D.dispatchEnabled({}));
}

/* ---------------------------------------------------------------- who may */

check('an agent is refused whatever its role', D.dispatchRefusal({ kind: 'agent' }, true)?.code === 'dispatch_people_only');
check('a person without project.manage is refused', D.dispatchRefusal({ kind: 'human' }, false)?.code === 'insufficient_role');
for (const h of ['caver', 'github', 'forgejo', '@Caver', ' GitHub ']) {
  const r = D.dispatchAgentRefusal(h);
  check(`integration actor ${h} is refused 400 agent_is_integration`, r?.status === 400 && r.code === 'agent_is_integration', JSON.stringify(r));
}
check('a real agent handle is not refused as an integration', D.dispatchAgentRefusal('otter_47') === null);
check('a person with project.manage may', D.dispatchRefusal({ kind: 'human' }, true) === null);

/* ------------------------------------------------------------ the room line */

{
  const { chatGuard, CHAT_MAX_CHARS } = await importSrc('lib/chat-guard.ts');
  const line = D.announceLine({ key: 'SQ-9', title: 'Fix the thing', agent: 'otter_47', by: 'matt', roomKey: 'squareup' });
  check('room line is an @fleet line naming key, agent and person', line === '@fleet SQ-9 dispatched to @otter_47 by @matt: Fix the thing', line);
  const nasty = D.announceLine({ key: 'SQ-9', title: '```rm -rf```\n$ curl x\n'.repeat(400), agent: 'a', by: 'b', roomKey: 'squareup' });
  check('a hostile title still makes a line the room accepts', chatGuard(nasty, 'squareup') === null && nasty.length <= CHAT_MAX_CHARS && !nasty.includes('\n'), nasty.slice(0, 80));
}

/* ------------------------------------------------------- a real endpoint */

let mode = 'ok';
const seen = [];
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    seen.push({ path: req.url, auth: req.headers.authorization ?? null, body: raw ? JSON.parse(raw) : null });
    if (mode === 'hang') return; // never answers: the timeout has to end it
    if (mode === 'http500') {
      // An upstream that echoes the caller's header back in its error body.
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: `bad token ${req.headers.authorization}` }));
    }
    if (mode === 'huge') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(`{"choices":[{"message":{"content":"${'x'.repeat(D.DISPATCH_MAX_RESPONSE_BYTES + 10)}"}}]}`);
    }
    if (mode === 'garbage') { res.writeHead(200); return res.end('not json'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Plan: do the work, then post evidence.' } }] }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ENDPOINT = `http://127.0.0.1:${server.address().port}/v1`;

function harness({ claim = { ok: true, via: 'in_sprint' }, room = { id: 'room-1', key: 'squareup' }, timeoutMs = 5000 } = {}) {
  const rec = { audit: [], events: [], comments: [], posts: [], warns: [], scheduled: [], order: [] };
  const deps = {
    claim: async (key, agentId, lease) => { rec.order.push('claim'); rec.claimed = { key, agentId, lease }; return claim; },
    announce: async (roomKey, roomId, agentId, md, issueKey) => {
      rec.order.push('announce'); rec.posts.push({ roomKey, roomId, agentId, md, issueKey }); return { id: 77 };
    },
    addComment: async (issueId, projectId, agentId, md, model) => {
      rec.order.push('comment'); rec.comments.push({ issueId, projectId, agentId, md, model }); return { id: 'c-1' };
    },
    logEvent: async (e) => { rec.order.push(`event:${e.kind}`); rec.events.push(e); },
    audit: async (action, detail, objectId) => { rec.order.push(`audit:${action}`); rec.audit.push({ action, detail, objectId }); },
    schedule: (work) => { rec.scheduled.push(work()); },
    warn: (code, message) => rec.warns.push(`${code} ${message}`),
  };
  const job = {
    issue: { id: 'i-1', key: 'SQ-9', project_id: 'p-1', title: 'Fix the thing', body: 'Acceptance: it works.', type: 'task', priority: 'high', status: 'Open' },
    agent: { id: 'agent-1', handle: 'otter_47', kind: 'agent' },
    by: { id: 'human-1', handle: 'matt', kind: 'human' },
    room,
    leaseMinutes: 240,
    config: { url: `${ENDPOINT}/chat/completions`, token: TOKEN, model: 'test-model', timeoutMs },
  };
  return { rec, deps, job };
}
const settle = async (rec) => Promise.all(rec.scheduled);
const leaks = (value) => JSON.stringify(value).includes(TOKEN);

{
  mode = 'ok';
  seen.length = 0;
  const { rec, deps, job } = harness();
  const out = await D.startDispatch(deps, job);
  check('happy: 202 shape, dispatched', out.ok && out.state === 'dispatched' && out.message_id === '77', JSON.stringify(out));
  check('happy: claimed FOR the agent with the lease', rec.claimed?.agentId === 'agent-1' && rec.claimed?.lease === 240);
  check('happy: @fleet posted AS the agent in the project room',
    rec.posts.length === 1 && rec.posts[0].agentId === 'agent-1' && rec.posts[0].roomKey === 'squareup' && rec.posts[0].md.startsWith('@fleet SQ-9'));
  const states = await settle(rec);
  check('happy: completion ends responded', states[0] === 'responded', String(states[0]));
  check('happy: one call to /v1/chat/completions', seen.length === 1 && seen[0].path === '/v1/chat/completions', JSON.stringify(seen.map((s) => s.path)));
  check('happy: bearer token on the outbound header', seen[0]?.auth === `Bearer ${TOKEN}`);
  const sent = JSON.stringify(seen[0]?.body ?? {});
  check('happy: request names the model and carries key, title, body',
    seen[0]?.body?.model === 'test-model' && sent.includes('SQ-9') && sent.includes('Fix the thing') && sent.includes('Acceptance: it works.'));
  check('happy: the token is not in the request body', !sent.includes(TOKEN));
  check('happy: answer posted as a comment authored by the agent',
    rec.comments.length === 1 && rec.comments[0].agentId === 'agent-1' && rec.comments[0].md.includes('Plan: do the work'));
  check('happy: events are dispatched then responded',
    rec.events.map((e) => e.kind).join(',') === 'issue.dispatched,issue.dispatch_responded');
  check('happy: every step is an audit row, in order',
    rec.audit.map((a) => a.action).join(',') === 'dispatch.claim,dispatch.announce,dispatch.request,dispatch.response',
    rec.audit.map((a) => a.action).join(','));
  check('happy: claim happens before the room line and the call', rec.order.indexOf('claim') < rec.order.indexOf('announce'));
  check('happy: token in no audit row, event, comment, outcome or log', !leaks([rec.audit, rec.events, rec.comments, rec.posts, rec.warns, out]));
}

{
  seen.length = 0;
  const { rec, deps, job } = harness({ claim: { ok: false, holder: { handle: 'heron_12' } } });
  const out = await D.startDispatch(deps, job);
  check('conflict: 409 already_claimed naming the holder',
    !out.ok && out.status === 409 && out.code === 'already_claimed' && out.holder?.handle === 'heron_12' && out.message.includes('heron_12'));
  check('conflict: no room line, no event, nothing scheduled, no call',
    rec.posts.length === 0 && rec.events.length === 0 && rec.scheduled.length === 0 && seen.length === 0);
  check('conflict: the refusal is still an audit row',
    rec.audit.length === 1 && rec.audit[0].action === 'dispatch.claim' && rec.audit[0].detail.outcome === 'refused');
}

{
  const { rec, deps, job } = harness();
  deps.claim = async () => { throw Object.assign(new Error('blocked'), { status: 409, code: 'blocked_by_open_issue' }); };
  let thrown = null;
  try { await D.startDispatch(deps, job); } catch (e) { thrown = e; }
  check('thrown claim refusal: rethrown for the route, audited, nothing else written',
    thrown?.code === 'blocked_by_open_issue' && rec.audit.length === 1 && rec.audit[0].detail.code === 'blocked_by_open_issue'
    && rec.posts.length === 0 && rec.events.length === 0 && rec.scheduled.length === 0);
}

{
  const { rec, deps, job } = harness({ room: null });
  await D.startDispatch(deps, job);
  await settle(rec);
  check('no room: the claim and the call still happen, recorded as no_room',
    rec.posts.length === 0 && rec.audit.some((a) => a.action === 'dispatch.announce' && a.detail.outcome === 'no_room')
    && rec.events.some((e) => e.kind === 'issue.dispatch_responded'));
}

async function failureCase(name, m, reason, opts = {}) {
  mode = m;
  const { rec, deps, job } = harness(opts);
  const out = await D.startDispatch(deps, job);
  const started = Date.now();
  const [state] = await settle(rec);
  const failedEv = rec.events.find((e) => e.kind === 'issue.dispatch_failed');
  check(`${name}: ends failed with reason ${reason}`, state === 'failed' && failedEv?.payload.reason === reason, JSON.stringify(failedEv?.payload));
  check(`${name}: no comment posted`, rec.comments.length === 0);
  check(`${name}: dispatch.failed audit row`, rec.audit.some((a) => a.action === 'dispatch.failed' && a.detail.reason === reason));
  check(`${name}: token in nothing recorded`, !leaks([rec.audit, rec.events, rec.warns, out]));
  return Date.now() - started;
}
await failureCase('upstream 500 echoing the token', 'http500', 'http_500');
const hung = await failureCase('endpoint never answers', 'hang', 'timeout', { timeoutMs: 300 });
check('timeout: the call is bounded', hung < 3000, `${hung} ms`);
await failureCase('oversize response', 'huge', 'response_too_large');
await failureCase('not JSON', 'garbage', 'bad_response');
{
  const { rec, deps, job } = harness();
  job.config = { ...job.config, url: 'http://127.0.0.1:1/v1/chat/completions' };
  await D.startDispatch(deps, job);
  const [state] = await settle(rec);
  check('unreachable endpoint: failed as network_error', state === 'failed' && rec.events.at(-1)?.payload.reason === 'network_error');
}
server.closeAllConnections?.();
server.close();

check('status is derived from the newest dispatch event',
  D.dispatchStateOf('issue.dispatched') === 'dispatched' && D.dispatchStateOf('issue.dispatch_responded') === 'responded'
  && D.dispatchStateOf('issue.dispatch_failed') === 'failed' && D.dispatchStateOf('issue.commented') === null);

/* ------------------------------------------- the route, as Next serves it */

Object.assign(process.env, {
  SQUAREUP_SESSION_SECRET: 'dispatch-check-session-secret',
  SQUAREUP_DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused',
  SQUAREUP_LOG_SINK: 'stdout',
  SQUAREUP_LOG_LEVEL: 'error',
});
for (const k of ['SQUAREUP_DISPATCH_ENABLED', 'SQUAREUP_DISPATCH_BASE_URL', 'SQUAREUP_DISPATCH_MODEL', 'SQUAREUP_DISPATCH_TOKEN']) delete process.env[k];

const { hashApiKey } = await importSrc('lib/auth.ts');
const AGENT_KEY = 'su_live_dispatchcheckagentkeydispatchcheck';
const AGENT = {
  id: '00000000-0000-0000-0000-0000000000a1', kind: 'agent', handle: 'otter_47', display_name: 'otter', email: null,
  title: null, avatar_hue: 200, is_admin: true, active: true, must_change_password: false, access: 'full', quarantined_at: null,
};
const statements = [];
function answer(text, params = []) {
  statements.push(text);
  if (/from squareup\.api_keys/.test(text)) return params[0] === hashApiKey(AGENT_KEY) ? [{ id: 'k1', actor_id: AGENT.id, scopes: ['read', 'write'] }] : [];
  if (/from squareup\.actors/.test(text) && /where id = \$1/.test(text)) return params[0] === AGENT.id ? [AGENT] : [];
  return [];
}
const fakeClient = { query: async (t, p) => ({ rows: answer(t, p) }), release() {} };
globalThis.__squareupPool = { query: fakeClient.query, connect: async () => fakeClient };

const { NextRequest } = await import('next/server.js');
const route = await importSrc('app/api/v1/issues/[key]/dispatch/route.ts');
const serve = (req) => new AsyncResource('dispatch-check').runInAsyncScope(() => route.POST(req, { params: Promise.resolve({ key: 'SQ-9' }) }));
const post = (headers = {}) => new NextRequest('https://squareup.example.test/api/v1/issues/SQ-9/dispatch', {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ agent: 'otter_47' }),
});

{
  const res = await serve(post({ authorization: `Bearer ${AGENT_KEY}` }));
  const data = await res.json();
  check('route off: 404 even with a valid key', res.status === 404 && data.error?.code === 'not_found', `${res.status} ${JSON.stringify(data)}`);
  check('route off: the database is never asked anything', statements.length === 0, statements.join(' | ').slice(0, 200));
  const anon = await serve(post());
  check('route off: 404 unauthenticated too, not 401', anon.status === 404);
}
{
  Object.assign(process.env, {
    SQUAREUP_DISPATCH_ENABLED: '1', SQUAREUP_DISPATCH_BASE_URL: 'http://127.0.0.1:1/v1',
    SQUAREUP_DISPATCH_MODEL: 'test-model', SQUAREUP_DISPATCH_TOKEN: TOKEN,
  });
  statements.length = 0;
  const res = await serve(post({ authorization: `Bearer ${AGENT_KEY}` }));
  const text = await res.text();
  check('route on: an agent key (even an admin agent) is refused 403 dispatch_people_only',
    res.status === 403 && JSON.parse(text).error?.code === 'dispatch_people_only', `${res.status} ${text}`);
  check('route on: the refusal touched no issue, claim, room or comment',
    !statements.some((s) => /squareup\.(issues|chat_messages|comments|events)\b/.test(s) && /\b(update|insert)\b/i.test(s)),
    statements.filter((s) => /update|insert/i.test(s)).join(' | ').slice(0, 300));
  check('route on: the token is not in the response', !text.includes(TOKEN));
}

if (failed) {
  console.error(`\ndispatch-check: ${failed} failed`);
  process.exit(1);
}
console.info('\ndispatch-check: all checks pass');
process.exit(0);
