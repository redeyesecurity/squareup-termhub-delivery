// Extensions required, not style: scripts/dispatch-check.mjs loads this file
// under `node --experimental-strip-types`, which strips rather than compiles a
// module's imports, so an extensionless specifier is ERR_MODULE_NOT_FOUND.
import { chatGuard } from './chat-guard.ts';
import { isIntegrationActor } from './integration-actors.ts';

/**
 * Dispatch (#443): a person hands a ticket to a registered agent actor, and
 * SquareUP asks ONE configured OpenAI-compatible endpoint to answer it as that
 * agent.
 *
 * The steps, each an audit row on the existing chain and an event on the
 * ticket:
 *   1. claim the ticket FOR the agent, through claimIssue's compare-and-set
 *      (a 409 names the holder, exactly as POST /claim does);
 *   2. post one `@fleet` line in the project's room AS the agent (chatGuard
 *      applies: no code, under 1500 characters);
 *   3. send the ticket (key, title, body) as a chat completion, after the
 *      response has gone back, with a timeout;
 *   4. post the answer as a comment authored by the agent.
 *
 * OFF BY DEFAULT. `SQUAREUP_DISPATCH_ENABLED` must be on AND the endpoint
 * named, or `dispatchConfig()` is null: the route answers 404 and the button is
 * not rendered. A half-configured deployment stays inert, the same rule the
 * Caver sync and SSO follow.
 *
 * THE TOKEN. `SQUAREUP_DISPATCH_TOKEN` is read here and put on one outbound
 * header. It is never returned, logged, stored, or put in an error: a failure
 * is recorded as a fixed reason code (`timeout`, `http_502`, ...), never the
 * underlying message, because a fetch error can carry the URL and a response
 * body can echo a header back.
 *
 * Pure of app imports on purpose: the database writes are injected as
 * `DispatchDeps`, so scripts/dispatch-check.mjs drives every branch, the HTTP
 * call against a real local server, with no database.
 */

export const DISPATCH_DEFAULT_TIMEOUT_MS = 120_000;
export const DISPATCH_MAX_TIMEOUT_MS = 600_000;
export const DISPATCH_DEFAULT_LEASE_MINUTES = 240;
/** The most of a response read before giving up: limit after cost. */
export const DISPATCH_MAX_RESPONSE_BYTES = 1_048_576;
/** Ticket body sent upstream, and answer stored as a comment, are both capped. */
export const DISPATCH_MAX_BODY_CHARS = 50_000;
export const DISPATCH_MAX_ANSWER_CHARS = 20_000;
const TITLE_IN_ROOM_MAX = 200;

export const DISPATCH_EVENTS = {
  dispatched: 'issue.dispatched',
  responded: 'issue.dispatch_responded',
  failed: 'issue.dispatch_failed',
} as const;

export type DispatchState = 'dispatched' | 'responded' | 'failed';

export interface DispatchConfig {
  /** The full chat-completions URL. */
  url: string;
  token: string | null;
  model: string;
  timeoutMs: number;
}

type Env = Record<string, string | undefined>;

/** On only for an explicit yes. A typo leaves it off: this one fails closed. */
function switchedOn(v: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((v ?? '').trim().toLowerCase());
}

/**
 * The endpoint, or null when dispatch is off. Off means: the switch is not on,
 * the base URL or model is missing, the URL is not http(s), or the URL carries
 * credentials (a token belongs in SQUAREUP_DISPATCH_TOKEN, where it is never
 * echoed, not in a URL that ends up in somebody's log).
 */
export function dispatchConfig(env: Env = process.env): DispatchConfig | null {
  if (!switchedOn(env.SQUAREUP_DISPATCH_ENABLED)) return null;
  const base = (env.SQUAREUP_DISPATCH_BASE_URL ?? '').trim();
  const model = (env.SQUAREUP_DISPATCH_MODEL ?? '').trim();
  if (!base || !model) return null;
  let parsed: URL;
  try { parsed = new URL(base); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const trimmed = parsed.href.replace(/\/+$/, '');
  const url = /\/chat\/completions$/.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
  const token = (env.SQUAREUP_DISPATCH_TOKEN ?? '').trim() || null;
  const rawTimeout = Number(env.SQUAREUP_DISPATCH_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(Math.max(Math.floor(rawTimeout), 1000), DISPATCH_MAX_TIMEOUT_MS)
    : DISPATCH_DEFAULT_TIMEOUT_MS;
  return { url, token, model, timeoutMs };
}

export function dispatchEnabled(env: Env = process.env): boolean {
  return dispatchConfig(env) !== null;
}

/**
 * Who may dispatch: a PERSON with `project.manage` on the ticket's project
 * (maintainer or owner, the role that runs sprints; an admin is owner
 * everywhere). An agent is refused whatever its role or key, because dispatch
 * makes an agent act and an agent handing work to another agent through this
 * door is the loop the fleet rules exist to stop.
 */
export function dispatchRefusal(caller: { kind: string }, canManage: boolean): { status: number; code: string; message: string } | null {
  if (caller.kind !== 'human') {
    return { status: 403, code: 'dispatch_people_only', message: 'Dispatch is for people. An agent key cannot dispatch a ticket.' };
  }
  if (!canManage) {
    return { status: 403, code: 'insufficient_role', message: 'Dispatch needs maintainer or owner on this project (project.manage), or admin.' };
  }
  return null;
}

/**
 * The target must be a worker (#452). Integration identities (caver, github,
 * forgejo) hold events and comments but never claim or act, so a dispatch to one
 * would claim a ticket for something that cannot work it.
 */
export function dispatchAgentRefusal(handle: string): { status: number; code: string; message: string } | null {
  if (isIntegrationActor(handle.trim().replace(/^@/, ''))) {
    return { status: 400, code: 'agent_is_integration', message: `@${handle.replace(/^@/, '')} is an integration identity, not an agent that can take work.` };
  }
  return null;
}

/** One line for the room, through chatGuard. A title the guard refuses is dropped, never the line. */
export function announceLine(input: { key: string; title: string; agent: string; by: string; roomKey: string }): string {
  const title = input.title.replace(/[\r\n]+/g, ' ').replace(/`/g, "'").trim();
  const short = title.length > TITLE_IN_ROOM_MAX ? `${title.slice(0, TITLE_IN_ROOM_MAX - 3)}...` : title;
  const head = `@fleet ${input.key} dispatched to @${input.agent} by @${input.by}`;
  const full = short ? `${head}: ${short}` : head;
  return chatGuard(full, input.roomKey) ? head : full;
}

export interface DispatchTicket {
  key: string;
  title: string;
  body: string | null;
  type?: string | null;
  priority?: string | null;
  status?: string | null;
}

/** The chat-completions request body. Ticket text only: no keys, no tokens, no URLs of ours. */
export function completionRequest(model: string, agent: string, t: DispatchTicket) {
  const body = (t.body ?? '').length > DISPATCH_MAX_BODY_CHARS
    ? `${(t.body ?? '').slice(0, DISPATCH_MAX_BODY_CHARS)}\n\n[truncated at ${DISPATCH_MAX_BODY_CHARS} characters]`
    : (t.body ?? '');
  const facts = [
    t.type ? `Type: ${t.type}` : null,
    t.priority ? `Priority: ${t.priority}` : null,
    t.status ? `Status: ${t.status}` : null,
  ].filter(Boolean).join('\n');
  return {
    model,
    stream: false,
    messages: [
      {
        role: 'system',
        content: `You are ${agent}, an agent working tickets in SquareUP. You have been dispatched ticket ${t.key} and hold its claim. `
          + 'Reply with your plan or answer for this ticket, including how you will meet its acceptance criteria. '
          + 'Your reply is posted as a comment on the ticket.',
      },
      {
        role: 'user',
        content: `Ticket ${t.key}: ${t.title}\n${facts ? `${facts}\n` : ''}\n${body || '(no description)'}`,
      },
    ],
  };
}

export type CallOutcome =
  | { ok: true; content: string; ms: number; truncated: boolean }
  | { ok: false; reason: string; ms: number };

/** Read at most `max` bytes of a body. Over the cap is a refusal, not a partial parse. */
async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/**
 * One chat completion, bounded in time and size. Never throws, and never puts
 * an underlying error message in what it returns: the reason is a fixed code.
 */
export async function callEndpoint(
  config: DispatchConfig,
  payload: unknown,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<CallOutcome> {
  const started = now();
  const ms = () => now() - started;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
    if (config.token) headers.authorization = `Bearer ${config.token}`;
    let res: Response;
    try {
      res = await fetchImpl(config.url, {
        method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal, redirect: 'error',
      });
    } catch {
      return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'network_error', ms: ms() };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: `http_${res.status}`, ms: ms() };
    }
    let text: string | null;
    try {
      text = await readCapped(res, DISPATCH_MAX_RESPONSE_BYTES);
    } catch {
      return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'network_error', ms: ms() };
    }
    if (text === null) return { ok: false, reason: 'response_too_large', ms: ms() };
    let data: unknown;
    try { data = JSON.parse(text); } catch { return { ok: false, reason: 'bad_response', ms: ms() }; }
    const content = (data as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return { ok: false, reason: 'bad_response', ms: ms() };
    const trimmed = content.trim();
    if (!trimmed) return { ok: false, reason: 'empty_response', ms: ms() };
    const truncated = trimmed.length > DISPATCH_MAX_ANSWER_CHARS;
    return { ok: true, content: truncated ? trimmed.slice(0, DISPATCH_MAX_ANSWER_CHARS) : trimmed, ms: ms(), truncated };
  } finally {
    clearTimeout(timer);
  }
}

/** The comment the agent posts. Says where it came from, so a reader can weigh it. */
export function answerComment(content: string, model: string, truncated: boolean): string {
  const note = truncated ? `\n\n_(answer cut at ${DISPATCH_MAX_ANSWER_CHARS} characters)_` : '';
  return `${content}${note}\n\n_Dispatched: generated by \`${model}\`._`;
}

/* ----------------------------------------------------------- orchestration */

export interface DispatchActor { id: string; handle: string; kind: string }

export type ClaimResult =
  | { ok: true; via?: string | null; leaseUntil?: string | null }
  | { ok: false; holder: { handle?: string | null } | null };

export interface DispatchDeps {
  claim: (issueKey: string, agentId: string, leaseMinutes: number) => Promise<ClaimResult>;
  /** Posts the line as the agent. Throws on a refused or failed write. */
  announce: (roomKey: string, roomId: string, agentId: string, md: string, issueKey: string) => Promise<{ id: string | number }>;
  addComment: (issueId: string, projectId: string, agentId: string, md: string, model: string) => Promise<{ id: string }>;
  logEvent: (e: { issue_id: string; project_id: string; actor_id: string; kind: string; payload: Record<string, unknown> }) => Promise<void>;
  audit: (action: string, detail: Record<string, unknown>, objectId: string) => Promise<void>;
  /** Run work after the response. Production: afterResponse. */
  schedule: (work: () => Promise<unknown>) => void;
  fetchImpl?: typeof fetch;
  warn?: (code: string, message: string) => void;
}

export interface DispatchJob {
  issue: { id: string; key: string; project_id: string; project_key?: string | null } & DispatchTicket;
  agent: DispatchActor;
  by: DispatchActor;
  room: { id: string; key: string } | null;
  leaseMinutes: number;
  config: DispatchConfig;
}

export type StartOutcome =
  | { ok: true; state: 'dispatched'; via: string | null; message_id: string | null; room: string | null }
  | { ok: false; status: 409; code: 'already_claimed'; message: string; holder: { handle?: string | null } | null };

/**
 * Steps 1 and 2 now, 3 and 4 scheduled. A refused claim stops here with a 409
 * and nothing else written but its audit row. A room post that fails does not
 * undo the claim: the claim is the lock and it is already won, so the failure
 * is recorded and the call still goes out.
 */
export async function startDispatch(deps: DispatchDeps, job: DispatchJob): Promise<StartOutcome> {
  const { issue, agent, by, config } = job;
  const base = { issue_key: issue.key, agent: agent.handle, by: by.handle };

  let claim: ClaimResult;
  try {
    claim = await deps.claim(issue.key, agent.id, job.leaseMinutes);
  } catch (e) {
    // claimIssue refuses some claims by throwing (a ticket with an open
    // blocker, #118). Still a step, so still a row; the route turns the
    // thrown refusal into its own status.
    const code = (e as { code?: unknown })?.code;
    await deps.audit('dispatch.claim', { ...base, outcome: 'refused', code: typeof code === 'string' ? code : 'error' }, issue.key);
    throw e;
  }
  if (!claim.ok) {
    await deps.audit('dispatch.claim', { ...base, outcome: 'refused', holder: claim.holder?.handle ?? null }, issue.key);
    return {
      ok: false, status: 409, code: 'already_claimed',
      message: `${issue.key} is already claimed by ${claim.holder?.handle ?? 'another actor'}. Nothing was dispatched.`,
      holder: claim.holder,
    };
  }
  await deps.audit('dispatch.claim', { ...base, outcome: 'claimed', via: claim.via ?? null, lease_minutes: job.leaseMinutes }, issue.key);

  let messageId: string | null = null;
  if (job.room) {
    const md = announceLine({ key: issue.key, title: issue.title, agent: agent.handle, by: by.handle, roomKey: job.room.key });
    try {
      const posted = await deps.announce(job.room.key, job.room.id, agent.id, md, issue.key);
      messageId = String(posted.id);
      await deps.audit('dispatch.announce', { ...base, room: job.room.key, message_id: messageId }, issue.key);
    } catch {
      deps.warn?.('dispatch.announce_failed', `could not post the @fleet line for ${issue.key}`);
      await deps.audit('dispatch.announce', { ...base, room: job.room.key, outcome: 'failed' }, issue.key);
    }
  } else {
    await deps.audit('dispatch.announce', { ...base, room: null, outcome: 'no_room' }, issue.key);
  }

  // The ticket leaves the system here, so this row is written FIRST and the
  // route's audit dep makes it fail-closed (#466): when it cannot be written
  // that dep throws (503 `audit_unavailable`) and neither the `dispatched`
  // event nor the outbound call happens. The claim and the room line above
  // are already done by then and stay, each with its own row.
  await deps.audit('dispatch.request', { ...base, model: config.model, timeout_ms: config.timeoutMs }, issue.key);
  await deps.logEvent({
    issue_id: issue.id, project_id: issue.project_id, actor_id: by.id, kind: DISPATCH_EVENTS.dispatched,
    payload: { agent: agent.handle, model: config.model, room: job.room?.key ?? null, message_id: messageId },
  });

  deps.schedule(() => completeDispatch(deps, job));
  return { ok: true, state: 'dispatched', via: claim.via ?? null, message_id: messageId, room: job.room?.key ?? null };
}

/** Steps 3 and 4. Never throws: whatever happens ends in a responded or failed event. */
export async function completeDispatch(deps: DispatchDeps, job: DispatchJob): Promise<DispatchState> {
  const { issue, agent, by, config } = job;
  const base = { issue_key: issue.key, agent: agent.handle, by: by.handle, model: config.model };
  const outcome = await callEndpoint(config, completionRequest(config.model, agent.handle, issue), deps.fetchImpl ?? fetch);

  if (outcome.ok) {
    try {
      const comment = await deps.addComment(issue.id, issue.project_id, agent.id,
        answerComment(outcome.content, config.model, outcome.truncated), config.model);
      await deps.logEvent({
        issue_id: issue.id, project_id: issue.project_id, actor_id: agent.id, kind: DISPATCH_EVENTS.responded,
        payload: { comment_id: String(comment.id), model: config.model, ms: outcome.ms, truncated: outcome.truncated },
      });
      await deps.audit('dispatch.response', { ...base, comment_id: String(comment.id), ms: outcome.ms, truncated: outcome.truncated }, issue.key);
      return 'responded';
    } catch {
      return fail('comment_failed', outcome.ms);
    }
  }
  return fail(outcome.reason, outcome.ms);

  async function fail(reason: string, ms: number): Promise<DispatchState> {
    deps.warn?.('dispatch.failed', `dispatch of ${issue.key} to ${agent.handle} failed: ${reason}`);
    await deps.logEvent({
      issue_id: issue.id, project_id: issue.project_id, actor_id: agent.id, kind: DISPATCH_EVENTS.failed,
      payload: { reason, model: config.model, ms },
    }).catch(() => {});
    await deps.audit('dispatch.failed', { ...base, reason, ms }, issue.key).catch(() => {});
    return 'failed';
  }
}

/** The ticket's dispatch status, from its newest dispatch event. Null when never dispatched. */
export function dispatchStateOf(kind: string | null | undefined): DispatchState | null {
  if (kind === DISPATCH_EVENTS.dispatched) return 'dispatched';
  if (kind === DISPATCH_EVENTS.responded) return 'responded';
  if (kind === DISPATCH_EVENTS.failed) return 'failed';
  return null;
}
