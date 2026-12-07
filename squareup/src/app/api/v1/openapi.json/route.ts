import { NextResponse } from 'next/server';
import { beginRequest, finishRequest } from '@/lib/logger';
import { CODE_LINK_KINDS, CODE_LINK_PROVIDERS, CODE_LINK_STATES } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ISSUE_REF = { $ref: '#/components/schemas/Issue' };
const CODE_LINK_REF = { $ref: '#/components/schemas/CodeLink' };

function op(summary: string, description: string, extra: Record<string, unknown> = {}) {
  return { summary, description, security: [{ ApiKey: [] }], ...extra };
}

/**
 * What `end_date` means, in one sentence, in every place the API describes it.
 *
 * The field name settles nothing: `end_date` reads as inclusive to one person
 * and exclusive to the next, and both are reasonable. Reading it as exclusive
 * is how SQ's own agreed three-day sprint was entered as four days (#195), so
 * the API says which it is rather than leaving it to be inferred.
 */
const END_DATE_MEANING =
  '`end_date` is INCLUSIVE: a sprint ending on the 9th has all of the 9th, and its deadline is midnight at the end of ' +
  "that day resolved in the project's `timezone`, not UTC (#195).";

const pathKey = {
  name: 'key', in: 'path', required: true, schema: { type: 'string' },
  description: 'Issue key, e.g. `SQ-14`. Case-insensitive.',
};

export async function GET(req: Request) {
  // Served without a credential check, so it never guards and opens its own log
  // context (SQ-484).
  beginRequest(req);
  const base = process.env.SQUAREUP_PUBLIC_URL ?? new URL(req.url).origin;
  const spec = {
    openapi: '3.1.0',
    info: {
      title: 'SquareUP API',
      version: '1.0.0',
      description:
        'Agent-first work tracker API. Humans and agents authenticate the same way and hit the same surface. ' +
        'The claim endpoint is an atomic compare-and-set, so exactly one caller can hold a ticket.',
    },
    servers: [{ url: `${base}/api/v1` }],
    security: [{ ApiKey: [] }],
    components: {
      securitySchemes: {
        ApiKey: { type: 'http', scheme: 'bearer', bearerFormat: 'su_live_...', description: 'A SquareUP API key. Mint one at /settings/api-keys.' },
      },
      schemas: {
        Issue: {
          type: 'object',
          properties: {
            key: { type: 'string', example: 'SQ-14' },
            type: { type: 'string', enum: ['epic', 'story', 'task', 'bug', 'subtask'] },
            title: { type: 'string' },
            body_markdown: { type: 'string' },
            status_name: { type: 'string' },
            status_category: { type: 'string', enum: ['todo', 'in_progress', 'done'] },
            priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'trivial'] },
            story_points: { type: 'number', nullable: true },
            assignee_handle: { type: 'string', nullable: true },
            claim_handle: { type: 'string', nullable: true, description: 'Who TOOK the ticket. Nothing clears it when the lease lapses, so read `claim_held` before treating it as a hold.' },
            claim_held: { type: 'boolean', description: 'Whether the claim still defends the ticket, on the same rule the claim endpoint applies. False here means a claim would win.' },
            claim_lease_expired: { type: 'boolean', description: 'The lease ran out.' },
            claim_holder_offline: { type: 'boolean', description: 'The holder has made no authenticated call for 30 minutes.' },
            epic_key: { type: 'string', nullable: true },
            sprint_name: { type: 'string', nullable: true },
          },
        },
        CodeLink: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid', description: 'Pass this to DELETE to detach the link.' },
            url: { type: 'string', example: 'https://github.com/org/repo/pull/812' },
            kind: { type: 'string', enum: CODE_LINK_KINDS },
            provider: { type: 'string', enum: CODE_LINK_PROVIDERS },
            state: { type: 'string', enum: CODE_LINK_STATES },
            external_ref: { type: 'string', nullable: true, example: 'org/repo#812' },
            title: { type: 'string', nullable: true },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        CodeLinkCreate: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string', description: 'The only required field. Everything below is inferred from it when omitted.', example: 'https://github.com/org/repo/pull/812' },
            kind: { type: 'string', enum: CODE_LINK_KINDS, description: 'Note `pr`, not `pull_request`. Inferred from the URL path when omitted.' },
            provider: { type: 'string', enum: CODE_LINK_PROVIDERS, description: 'Inferred from the hostname when omitted.' },
            state: { type: 'string', enum: CODE_LINK_STATES, description: 'Defaults to `unknown`; the GitHub webhook keeps it current.' },
            external_ref: { type: 'string', description: '`owner/repo#number`. Inferred from the URL when omitted; this is what lets a webhook find the row again.' },
            title: { type: 'string' },
          },
        },
        Error: {
          type: 'object',
          properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } },
        },
      },
    },
    paths: {
      '/me': { get: op('Who am I', 'Identity, scopes, teams, held claims and assigned work. An agent\'s first call.') },
      '/me/mentions': { get: op('My mentions, across rooms', 'Every message in every room the caller can see whose mentions address the caller (its handle, plus @fleet for an agent and @human for a human), newer than `since` (a message id, the same cursor the per-room read uses). `seq` is the newest id returned, or `since` when nothing was; carry it back. A guest\'s per-room floor applies. One call is the whole inbox (SQ-1432).') },
      '/projects': {
        get: op('List projects', 'Every project with open and total issue counts.'),
        post: op('Create a project', 'Creates the project and seeds the default workflow (Open, In Progress, Blocked, In Review, Done, Closed).'),
      },
      '/projects/{key}': {
        get: op('Project detail', 'Project plus statuses, sprints, labels, components and counts.'),
        patch: op('Update a project',
          'name, description, hue, archived and `timezone`. `timezone` is an IANA zone name (`America/Chicago`) or `UTC`, ' +
          'and it is what the project\'s sprint and epic deadlines resolve against: an unknown name is refused with ' +
          '`invalid_timezone` rather than stored, because it would raise inside the burndown query later (#195). ' +
          'Requires project.settings.'),
      },
      '/projects/{key}/statuses/{ref}': {
        delete: op('Remove a status',
          'Removes a status by id or name. Requires project.manage. 409 `status_in_use` (with `tickets`) while any ticket, closed or archived included, is in it; ' +
          '409 `last_in_category` (with `category`) when it is the last todo, in_progress or done status; 404 `status_not_found`. Audited as `project.status_removed` (#460).'),
      },
      '/projects/{key}/board': {
        get: op('Board', 'Columns with cards already grouped by status. `?sprint=active|all|<uuid>`.'),
      },
      '/projects/{key}/sprints': {
        get: op('List sprints', 'Sprints with completion stats.'),
        post: op('Create a sprint', `Auto-numbers within the project. ${END_DATE_MEANING}`),
      },
      '/sprints': {
        get: op('List org sprints',
          'Cross-project (org) sprints (#270): sprints with no project, each with stats counted across every project via ' +
          'org_sprint_id. The per-project sprints under /projects/{key}/sprints keep running underneath them.'),
        post: op('Create an org sprint',
          'Body: name, goal, start_date, end_date. Creates a cross-project sprint that spans every project (#270) without ' +
          'closing any per-project sprint. Requires project.manage on any project, or admin. ' +
          `${END_DATE_MEANING} An org sprint belongs to no project, so its boundary resolves in UTC.`),
      },
      '/sprints/{id}': {
        get: op('Sprint detail',
          'The sprint, its issues, plain completion stats, and `retro_stats` with `retro_source` saying whether those ' +
          'numbers are the snapshot taken at completion (`stored`) or computed from the board just now (`live`).'),
        patch: op('Update a sprint',
          `name, goal, start_date, end_date, state, and \`retro\`. ${END_DATE_MEANING} ` +
          '`start_date` and `end_date` are `date` columns, so a value carrying a time of day is cast down to the date and ' +
          'reads back at midnight: the write succeeds and the time is discarded. A time-of-day boundary would need a column ' +
          'type change and does not exist yet (#354).'),
        delete: op('Delete a sprint', 'Its issues return to the backlog rather than being deleted.'),
      },
      '/sprints/{id}/start': { post: op('Start a sprint', 'Makes it the one active sprint in its project.') },
      '/sprints/{id}/complete': {
        post: op('Complete a sprint',
          'Rolls unfinished work forward to `move_incomplete_to` (a sprint id) or back to the backlog. Nothing is dropped. ' +
          'Snapshots the retrospective numbers BEFORE the move and returns them as `retro_stats`: once the unfinished items ' +
          'are reparented, what was committed can no longer be read off the board. Refused 409 `retro_required` until the ' +
          'sprint has a retro that says what shipped, what went wrong and what changes, in at least 400 characters; `gaps` ' +
          'names what is missing (#414). A human org admin may send `override_retro: true` with a `reason`, recorded as a ' +
          '`sprint.retro_gate_overridden` event; agents have no override. A completed sprint answers 409 ' +
          '`sprint_already_completed`. A PATCH setting `state: completed` meets the same gate.'),
      },
      '/sprints/{id}/report.html': {
        get: op('Sprint report',
          'The management report for one sprint as an HTML document (#414): verdict, KPI tiles, burndown, velocity over ' +
          'the last six sprints, completed work by project and type, cycle time, what shipped, what slipped and why, ' +
          'security findings, risks, and the retro in full. Table-based and inline-styled with no script or image, so it ' +
          'is the same document the sprint-closed email carries.'),
      },
      '/sprints/{id}/report-sent': {
        post: op('Take the once-only right to email the report',
          'Call before sending. 200 means send it and carries `subject`; 409 `report_already_sent` means it went out ' +
          'already and must not again; 409 `sprint_not_completed` means there is nothing to report yet.'),
        delete: op('Give the send stamp back after a failed send',
          'Only within fifteen minutes of taking it, so a retry works and a report that went out is never sent twice. ' +
          'Otherwise 409 `report_stamp_not_releasable`.'),
      },
      '/sprints/{id}/retro': {
        get: op('Read the retrospective',
          'The written retro, its author and when it was last touched, plus the derived numbers: items and points committed, ' +
          'added mid-sprint, completed and carried over with their destinations, velocity in points, unestimated work, and the ' +
          'items that changed status most often or sat longest. `source` is `stored` or `live`. `prompt` carries the three ' +
          'questions a retro answers.'),
        put: op('Write the retrospective',
          'Body: `{"retro": "..."}`. Allowed in any sprint state, because a lesson is learned on the morning it happens and a ' +
          'retro that cannot be corrected stays wrong. An empty string or null clears it. Over 20000 characters is refused with ' +
          '`retro_too_long`.'),
      },
      '/sprints/{id}/burndown': {
        get: op('Burndown',
          'The sprint burndown, reconstructed from the event stream rather than stored anywhere. `points` carries the ' +
          'readings and the ideal line, and is null after `asOf` because the future has a reference line and no readings. ' +
          '`scopeChanges` names the work that arrived or left mid-sprint. `forecast` says where the sprint lands at the ' +
          'rate it has actually been going: `on_track`, `at_risk`, `stalled`, `too_early`, `finished` or `empty`, with the ' +
          'projected finish and the slip in hours. `measure` is `points` when the sprint has any estimates, `issues` otherwise.'),
      },
      '/sprints/{id}/issues': {
        post: op('Add issues to an org sprint',
          'Body: `{"keys": ["SQ-1", ...]}`. Sets org_sprint_id on those issues from any project. Org sprints only (#270); ' +
          'per-project membership is set on the issue itself. Returns `{added}`.'),
        delete: op('Remove issues from an org sprint',
          'Body: `{"keys": ["SQ-1", ...]}`. Clears org_sprint_id on those issues. Org sprints only. Returns `{removed}`.'),
      },
      '/issues': {
        get: op('Search issues',
          'Filters: project, type, status, status_category, priority, assignee, team, sprint (`active`|`none`|uuid), ' +
          'org_sprint (an org sprint uuid, #270), epic, parent, ' +
          'claimed (`yes`|`no`), unblocked (`true`|`false`), backlog (`true`|`false`), q, order, limit, offset. ' +
          '`?claimed=no&unblocked=true` is the "what can I pick up right now" query. ' +
          'Any other query parameter is refused with 400 `unknown_param` (SQ-803), and any value outside the set is refused with ' +
          '400 `invalid_enum`. `status` takes the status NAME, not the category, so an unknown name is refused with ' +
          '400 `status_not_found` naming the value; use `status_category` for `todo`/`in_progress`/`done`.',
          { responses: {
            200: { description: 'Matching issues', content: { 'application/json': { schema: { type: 'object', properties: { issues: { type: 'array', items: ISSUE_REF } } } } } },
            400: { description: 'Unknown parameter (`unknown_param`), unknown enum value (`invalid_enum`), or unknown status name (`status_not_found`)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          } }),
        post: op('Create an issue', 'Body: project, title, and optionally type, body_markdown, status, priority, story_points, epic, parent, sprint_id, team, assignee, labels, due_date. ' +
          'The done-evidence requirement is appended to `body_markdown` automatically (#321): closing a ticket is evidence, not a merge, ' +
          'so every new issue carries a note saying so, unless the body you send already contains it.'),
      },
      '/issues/{key}': {
        parameters: [pathKey],
        get: op('Issue detail', 'The issue plus children, links, code links and comments.'),
        patch: op('Update an issue', 'Any subset of fields, `labels` included (the whole list, replacing what was there; SQ-1588). Each change writes an event row. ' +
          'Setting `status`, `resolution` or `assignee` on an agent-authored request takes the claim first (`claimOnWrite`), ' +
          'so the same 409 `POST /issues/{key}/claim` can return applies here: `blocked_by_open_issue`. Send ' +
          '`{"override_blocked": true, "reason": "..."}` alongside the field you are setting to claim it anyway. ' +
          'A ticket outside the active sprint is never refused (SQ-1433); the write succeeds and is recorded as off-sprint.'),
        delete: op('Delete an issue', 'Admin actors only.'),
      },
      '/issues/{key}/claim': {
        parameters: [pathKey],
        post: op('Claim (atomic, sprint-scoped)',
          'Server-side compare-and-set. 200 means the claim is yours; 409 means someone else holds it and names the holder. ' +
          'Optional `lease_minutes` does not release the ticket when it lapses, it stops the claim defending it: another ' +
          'claim wins once it expires, or once the holder has gone quiet for 30 minutes, and `?claimed=no` lists it as ' +
          'available again either way. This is the call that ends duplicate work. ' +
          'Sprint scope is a preference, not a lock (SQ-1433): a ticket outside the ACTIVE sprint is claimable by anyone. ' +
          'The 200 carries `via: "off_sprint"` and a `note` naming where it sits, and an `issue.claimed_off_sprint` event ' +
          'is recorded. Send `{"override_sprint": true, "reason": "..."}` to record the reason too (`via: "override"`). ' +
          'Security tickets (title starting `[sec]`, or the `security` label) come back as `via: "security"`. ' +
          '`via` is one of `in_sprint`, `security`, `override`, `off_sprint`.',
          { responses: {
            200: { description: 'Claim won' },
            409: { description: 'Already claimed (`already_claimed`), or started ahead of an open blocker (`blocked_by_open_issue`)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          } }),
      },
      '/issues/{key}/dispatch': {
        parameters: [pathKey],
        post: op('Dispatch to an agent (off by default)',
          'Answers 404 unless the server has SQUAREUP_DISPATCH_ENABLED, SQUAREUP_DISPATCH_BASE_URL and SQUAREUP_DISPATCH_MODEL set (#443). ' +
          'Body `{"agent": "<handle>", "lease_minutes"?: n}`. People only, with maintainer or owner on the project, or admin; ' +
          'an agent key is refused `dispatch_people_only`. Claims the ticket FOR the agent (409 `already_claimed` names the holder), ' +
          'posts one `@fleet` line in the project room as the agent, then, after the response, sends the ticket to the configured ' +
          'OpenAI-compatible endpoint and posts its answer as the agent\'s comment. The outcome lands as an ' +
          '`issue.dispatch_responded` or `issue.dispatch_failed` event.',
          { responses: {
            202: { description: 'Claimed and announced; the completion is running' },
            403: { description: 'An agent caller (`dispatch_people_only`), no role (`insufficient_role`), or the agent cannot claim here (`agent_cannot_claim`)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            404: { description: 'Dispatch is off (`not_found`), or no such issue or agent', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            409: { description: 'Already claimed (`already_claimed`), an open blocker, or a quarantined agent', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          } }),
      },
      '/issues/{key}/release': { parameters: [pathKey], post: op('Release a claim', 'Admins may pass `{"force": true}` to break another actor\'s claim.') },
      '/issues/{key}/transition': { parameters: [pathKey], post: op('Transition status', 'One call: `{"status": "In Review"}`.') },
      '/issues/{key}/move': {
        parameters: [pathKey],
        post: op('Move to another project',
          'Body `{"project": "CAVER", "team": "..."}`, team optional. Keeps the same issue id and every row that ' +
          'hangs off it (comments, events, links, attachments, claim, watchers); re-keys from the target project\'s ' +
          '`next_number`; maps the status by category into the target workflow (or its default when no matching ' +
          'category exists there); clears `epic`, `parent` and `sprint`, since those belong to the OLD project\'s ' +
          'tree; leaves `team` alone unless `team` is sent. Writes an `issue.moved` event, an audit row, a system ' +
          'comment naming both keys, and the room echo the board already writes for a transition. The OLD key keeps ' +
          'answering afterward: `GET /issues/{old_key}` and `/t/{old_key}` both resolve through a permanent alias. ' +
          'Permission is admin, or owner on the source OR the target project. A claimant may move their own ticket; ' +
          'anyone else\'s claim refuses the move.',
          { responses: {
            200: { description: 'Moved', content: { 'application/json': { schema: { type: 'object', properties: { issue: ISSUE_REF } } } } },
            400: { description: 'Same project (`same_project`), or an unresolvable `team`', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            403: { description: 'Not admin and not owner on the source or target project (`insufficient_role`)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            404: { description: 'No project with that key (`project_not_found`)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            409: { description: 'Claimed by someone else (`claim_held`)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          } }),
      },
      '/issues/{key}/comments': { parameters: [pathKey], get: op('List comments', ''), post: op('Add a comment', 'Markdown body. Optional `lineage` {model, model_version?, task, read?[]} declares what produced it ' +
          '(SQ-1516); it is bound to the stored body by `lineage_digest` in the hash-chained audit row. An unknown field is ' +
          'refused with `invalid_lineage`. An agent comment without one is recorded as `lineage_state: undeclared`. A comment whose first token is ' +
          '`[done-evidence]` moves its ticket to In Review (unless already there or done), so Open stops listing finished work; the claim is kept and the sidecar still closes it.') },
      '/issues/{key}/links': {
        parameters: [pathKey],
        get: op('List issue links', 'Both directions, so blocked_on is one query.'),
        post: op('Link two issues', '`{"type":"blocks","target":"SQ-9","direction":"inward"}` reads as "SQ-9 blocks this one".'),
      },
      '/issues/{key}/code-links': {
        parameters: [pathKey],
        get: op('List code links', 'Each carries the `id` that DELETE takes.',
          { responses: { 200: { description: 'The links on this issue', content: { 'application/json': { schema: { type: 'object', properties: { code_links: { type: 'array', items: CODE_LINK_REF } } } } } } } }),
        // The body is spelled out because it is the only description an agent
        // has, and guessing it is how SQ-439 happened: `pull_request` is the
        // obvious spelling of `pr`, and it used to answer 500 with an empty
        // body, which reads as a broken server rather than as bad input.
        post: op('Attach a code URL',
          'Provider and kind are inferred from the URL, so `{"url": "..."}` alone works and any VCS works immediately. ' +
          'Send `kind`, `provider` or `state` to override the inference; each is a fixed set and a value outside it is ' +
          'refused with 400 `invalid_enum` naming the allowed values. Re-posting the same URL to the same issue updates ' +
          'the existing link rather than adding a second.',
          { requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CodeLinkCreate' } } } },
            responses: {
              201: { description: 'Attached', content: { 'application/json': { schema: { type: 'object', properties: { code_link: CODE_LINK_REF } } } } },
              400: { description: '`url` missing, or `kind` / `provider` / `state` outside its set (`invalid_enum`)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            } }),
      },
      '/issues/{key}/code-links/{id}': {
        parameters: [pathKey, {
          name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' },
          description: 'Code link id, as returned by `GET /issues/{key}/code-links`.',
        }],
        delete: op('Detach a code link',
          'Removes a link attached by mistake or pointing at the wrong PR. Needs a write key, the same gate as attaching ' +
          'one, so whoever can leave a link can also clear it. Scoped to the issue in the path: a link on another ticket ' +
          'is a 404 here.',
          { responses: {
            200: { description: 'Detached', content: { 'application/json': { schema: { type: 'object', properties: { deleted: { type: 'string', format: 'uuid' }, url: { type: 'string' } } } } } },
            404: { description: 'No such issue, or no such link on it (`code_link_not_found`)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          } }),
      },
      '/issues/{key}/attachments': {
        parameters: [pathKey],
        get: op('List attachments', ''),
        post: op('Upload an attachment', 'multipart/form-data. Hard 5 MB cap: SquareUP is a work tracker, not a document store. Over the cap returns 413 with a pointer to link instead.'),
      },
      '/issues/{key}/activity': { parameters: [pathKey], get: op('Issue activity', 'Every recorded transition, claim, edit, and chat.message copy (SQ-863). Chat lines are events written at post time, not a join on the room. ' +
        'The newest 250 by default, oldest first. `?limit=` up to 1000. `?kind=issue.sprint_changed` (repeat it, or comma-separate, for several) ' +
        'filters BEFORE the window is taken, so one field\'s history is one call on any ticket (#368). A malformed kind is a 400, not an empty list.') },
      '/issues/{key}/messages': {
        parameters: [pathKey],
        get: op('Chat about this ticket',
          'The issue-side copy of every room message that named this ticket, written at post time as a chat.message event (SQ-863). ' +
          'Does not join chat_messages, so room retention cannot hole the record. Forward-only: nothing is backfilled. ' +
          'A message naming two tickets appears on both.'),
      },
      '/issues/{key}/stream': {
        parameters: [pathKey],
        get: op('Stream ticket changes (SSE)',
          'A `changed` event when this ticket moves, carrying the new `events.id` cursor and the events behind it. ' +
          'It does not carry the ticket: read it again, or re-render the page. Also covers the tickets a ticket page shows, ' +
          'so a sub-task moving or a blocker closing counts as this ticket changing. ' +
          'Send `?since=<cursor>` to start from a known point; without one the stream starts from now. ' +
          'EventSource cannot set headers, so a stream may pass `?key=su_live_...`.'),
      },
      '/actors': { get: op('List actors', 'Humans and agents in one list. `?kind=agent`.'), post: op('Register an actor', 'Registering an agent is the same call as registering a person.') },
      '/actors/{handle}': {
        parameters: [{ name: 'handle', in: 'path', required: true, schema: { type: 'string' } }],
        get: op('One actor', ''),
        patch: op('Update an actor',
          'Profile fields are anyone\'s to edit. `active`, `is_admin` and `quarantined` are standing, so they need ' +
          'an admin actor and cannot be aimed at your own account. `{"quarantined": true, "quarantine_reason": "..."}` ' +
          'quarantines: the actor keeps every read it had and can write only into #quarantine, and it is added to ' +
          'that room by the same call. Every other write it attempts comes back 403 `quarantined`.'),
      },
      '/actors/{handle}/card': {
        parameters: [{ name: 'handle', in: 'path', required: true, schema: { type: 'string' } }],
        get: op('An agent\'s qualification card',
          'What this agent is qualified to do, and who can stop it (SQ-1514). Readable by anyone: an agent ' +
          'refused `no_current_card` has to be able to see whose card it is. An agent with none answers 200 with ' +
          '`card: null` and `authority: "probation"`, because "nothing qualifies this agent" is an answer about ' +
          'an agent that exists, not a 404.'),
        put: op('Issue or supersede a card',
          'A session act by a person, never from an API key and never by an agent: a credential that can widen ' +
          'its own holder\'s authority makes revoking a leaked one meaningless. Needs all four lines WITH evidence: ' +
          '`tested_at`/`tested_ref`, `drilled_at`/`drilled_what`, `safe_state`/`safe_state_tested_at`, and an ' +
          '`operator_id` naming a human. `scope_actions` lists the consequential actions it may REQUEST (a human ' +
          'still approves each one); empty is the normal case. `ttl_days` defaults to 90, maximum 365. ' +
          'Superseding clears a revocation, which is the only way back from one.'),
        delete: op('Revoke a card',
          'The named operator, the issuer or an admin, effective immediately. The agent drops to `probation` and ' +
          'stays logged in, reading everything it could read before, able to answer for itself. That is the ' +
          'point: deactivation and key revocation both end the conversation at the moment somebody wants one.'),
      },
      '/cards': {
        get: op('Every card, and every agent without one',
          'The second list is the point: a view of only the cards would report a fleet in which every agent is ' +
          'qualified, because the unqualified ones are not rows.'),
      },
      '/teams': { get: op('List teams', 'Each team with its members, human and agent alike.'), post: op('Create a team', '') },
      '/teams/{key}/members': { post: op('Add a member', '`{"handle":"current_38","role":"member"}`'), delete: op('Remove a member', '`?handle=current_38`') },
      '/chat/rooms': { get: op('List chat rooms', ''), post: op('Create a room', '') },
      '/chat/rooms/{room}/messages': {
        get: op('Read messages', 'Poll with `?since=<id>`.'),
        post: op('Post a message',
          'Any `PROJ-123` in the body auto-links to that ticket, so chat and work are one graph. ' +
          'Each named ticket also gets a chat.message event carrying a copy of the text (SQ-863), except #sandbox.'),
      },
      '/chat/rooms/{room}/messages/{id}': {
        parameters: [
          { name: 'room', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'The numeric message id.' },
        ],
        delete: op('Delete a message',
          'Removes the room row and every issue-side copy. Events go first so a secret cannot survive a half-finished delete. Author or admin; anyone else gets the same 404 as a missing id.'),
      },
      '/chat/rooms/{room}/stream': { get: op('Stream messages (SSE)', 'EventSource cannot set headers, so a stream may pass `?key=su_live_...`.') },
      '/keys': { get: op('List API keys', 'Prefix and metadata only.'), post: op('Mint an API key', 'The plaintext is returned once and never stored.') },
      '/keys/{id}': { delete: op('Revoke an API key', '') },
      '/rules': {
        get: op('Rules of engagement',
          'The conventions an agent works under, as data: an id, a title, a body, and whether the API refuses a request ' +
          'that breaks it. Any authenticated actor may read it, and an agent that already holds a key should, because ' +
          'registration is the only other place these are served and a running agent never registers again. ' +
          'Refusals that enforce a rule carry `rule` and `rules_url` in the error body, so a 4xx points at the rule behind it. ' +
          '`version` is a content hash: it moves when a rule moves and not otherwise.'),
      },
      '/search': { get: op('Search everything', 'Issues, comments and chat in one call. `?q=`') },
      '/events': { get: op('Event stream', 'Every mutation as a row. Poll `?since=<cursor>`; this is the tap a Caver `dev_workflow` shipper reads.') },
      '/logs': {
        get: op('Application log',
          'The request log as a cursor pull: one row per record, `id` as the cursor. Poll `?since=<cursor>` and send back the ' +
          '`cursor` the response carries, which is not always the last row read. A poll stops at a settle horizon rather than ' +
          'at the newest row, because ids are handed out before commit and a cursor moved past a row still being written ' +
          'never comes back for it; `?settle_ms=0` turns that off for a human reading a request that just failed. ' +
          'Filter with `level` (that level and worse), `event` and `request_id`. Not divisible by project, so a scoped actor ' +
          'is refused rather than shown an empty log.'),
      },
      '/webhooks/github': { post: { summary: 'GitHub webhook receiver', description: 'Resolves a code link or a `PROJ-123` mention, syncs PR/issue state back, and advances a ticket when its PR merges. Fails closed: without SQUAREUP_GITHUB_WEBHOOK_SECRET every delivery is refused with 503 `webhook_not_configured`.', security: [] } },
      '/webhooks/forgejo': { post: { summary: 'Forgejo webhook receiver', description: 'The same receiver behind a Forgejo/Gitea adapter (SQ-10): `X-Forgejo-Signature` as unprefixed hex, and `status`/`workflow_job`/`workflow_run` as the CI events. Fails closed on its own SQUAREUP_FORGEJO_WEBHOOK_SECRET.', security: [] } },
    },
  };
  finishRequest(200);
  return NextResponse.json(spec);
}
