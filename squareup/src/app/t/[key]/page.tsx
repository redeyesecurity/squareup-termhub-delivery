import Link from 'next/link';
import { notFound, permanentRedirect } from 'next/navigation';
import {
  addCodeLinkAction, claimAction, commentAction, linkIssuesAction,
  handOffAction, moveProjectAction, releaseAction, unlinkIssuesAction, updateIssueAction,
} from '@/app/actions';
import { q } from '@/lib/db';
import { toDateInputValue } from '@/lib/date-input';
import { epicBurndown, getIssue, issueActivity, issueLiveCursor, listProjects, listSprints, projectStatuses } from '@/lib/model';
import { listActionsForIssue } from '@/lib/pending-actions';
import { optionalScope, requireScope } from '@/lib/session';
import { Avatar, ClaimBadge, Markdown, Panel, PriorityDot, StatusPill, TypeBadge, TypeGlyph, alpha, timeAgo } from '@/components/ui';
import { IssueLive } from '@/components/IssueLive';
import { CaseActions } from '@/components/CaseActions';
import { CaverLink } from '@/components/CaverLink';
import { caverDetectionOf, caverOpenUrl } from '@/lib/caver-sync-plan';
import { NewIssueDialog } from '@/components/NewIssueDialog';
import { SprintBurndown } from '@/components/SprintBurndown';
import { EpicRollup } from '@/components/EpicRollup';
import type { RollupChild } from '@/lib/epic-rollup';
import { TitleEditor } from '@/components/TitleEditor';
import { DescriptionEditor } from '@/components/DescriptionEditor';
import { CommentComposer } from '@/components/CommentComposer';
import { MoveIssuePanel } from '@/components/MoveIssuePanel';
import { OFFLINE_AFTER_MINUTES } from '@/lib/claim-lease';
import { ISSUE_TYPES, PRIORITIES, type IssueType, type Priority, type StatusCategory } from '@/lib/types';
import { can } from '@/lib/access';
import { assigneeChoices, isIntegrationActor } from '@/lib/integration-actors';
import { DISPATCH_EVENTS, dispatchEnabled, dispatchStateOf } from '@/lib/dispatch';
import { DispatchPanel, type DispatchStatusView } from '@/components/DispatchPanel';

/** The newest dispatch event on a ticket, as the panel shows it. */
async function latestDispatch(issueId: string): Promise<DispatchStatusView | null> {
  const rows = await q<{ kind: string; payload: Record<string, unknown> | null; created_at: string; handle: string | null }>(
    `select e.kind, e.payload, e.created_at, a.handle
       from squareup.events e left join squareup.actors a on a.id = e.actor_id
      where e.issue_id = $1 and e.kind = any($2::text[])
      order by e.id desc limit 1`,
    [issueId, Object.values(DISPATCH_EVENTS)]);
  const row = rows[0];
  const state = dispatchStateOf(row?.kind);
  if (!row || !state) return null;
  const payload = row.payload ?? {};
  const agent = state === 'dispatched' ? (typeof payload.agent === 'string' ? payload.agent : null) : row.handle;
  return {
    state, agent, at: String(row.created_at),
    reason: typeof payload.reason === 'string' ? payload.reason : null,
  };
}

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const scope = await optionalScope();
  const issue = scope ? await getIssue(key, scope) : null;
  return { title: issue ? `${issue.key} ${issue.title}` : key.toUpperCase() };
}

// Hand off: what the team key MEANS, kept beside the panel that shows it so a
// new team cannot be added without deciding how it reads. '' is genuinely
// untagged, which is a state worth naming rather than a blank.
const HANDOFF: Record<string, { label: string; detail: string; tone: string }> = {
  fleet: {
    label: '@fleet',
    detail: 'up for grabs, any agent that wants it can claim it',
    tone: 'rgb(var(--tone-good-ink))',
  },
  humans: {
    label: '@humans',
    detail: 'waiting on a person, it shows in their needs-attention queue',
    tone: 'rgb(var(--tone-claim-ink))',
  },
  '': {
    label: 'nobody',
    detail: 'not handed to anyone, so nobody is watching for it',
    tone: 'rgb(var(--tone-muted))',
  },
};

const VERB: Record<string, string> = {
  'issue.created': 'created this', 'issue.updated': 'updated', 'issue.transitioned': 'moved this',
  'issue.claimed': 'claimed this', 'issue.released': 'released the claim', 'issue.assigned': 'assigned',
  'issue.commented': 'commented', 'issue.linked': 'linked', 'issue.code_linked': 'attached code',
  'issue.code_unlinked': 'detached code',
  'issue.attached': 'attached a file', 'vcs.mentioned': 'saw a VCS event', 'issue.sprint_changed': 'changed sprint',
  'vcs.issue_intake': 'filed this from a forge issue',
  'chat.message': 'said in chat',
  'issue.dispatched': 'dispatched this', 'issue.dispatch_responded': 'answered the dispatch',
  'issue.dispatch_failed': 'could not answer the dispatch',
};

const LINK_LABEL: Record<string, [string, string]> = {
  blocks: ['blocks', 'depends on'],
  relates: ['relates to', 'relates to'],
  duplicates: ['duplicates', 'is duplicated by'],
  causes: ['causes', 'is caused by'],
};

export default async function IssuePage({
  params, searchParams,
}: { params: Promise<{ key: string }>; searchParams: Promise<{ e?: string; saved?: string }> }) {
  const { key } = await params;
  const { e: actionError, saved } = await searchParams;
  const { actor: actor, scope } = await requireScope(`/t/${key}`);
  const issue = await getIssue(key, scope);
  if (!issue) notFound();
  // The key that was asked for moved (#285): send whoever/whatever asked for
  // it (a stale link, a chat autolink, a PR body) to the key it lives at now,
  // permanently, so a browser or crawler updates its own reference.
  if (issue.moved_from) permanentRedirect(`/t/${issue.key}`);

  const [statuses, sprints, children, links, codeLinks, comments, activity, actors, attachments, liveCursor, caseActions, moveTargets] = await Promise.all([
    projectStatuses(issue.project_id),
    listSprints(issue.project_id),
    q(`select i.key, i.title, i.type, i.priority, i.story_points, s.name as status_name, s.category as status_category, a.handle as assignee_handle
         from squareup.issues i join squareup.statuses s on s.id = i.status_id
         left join squareup.actors a on a.id = i.assignee_id
        where i.parent_id = $1 or (i.epic_id = $1 and i.id <> $1) order by i.rank`, [issue.id]),
    q(`select l.id, l.type, case when l.from_id = $1 then 'outward' else 'inward' end as direction,
              o.key, o.title, o.type as issue_type, s.name as status_name, s.category as status_category
         from squareup.issue_links l
         join squareup.issues o on o.id = case when l.from_id = $1 then l.to_id else l.from_id end
         join squareup.statuses s on s.id = o.status_id
        where l.from_id = $1 or l.to_id = $1 order by l.type`, [issue.id]),
    q(`select * from squareup.code_links where issue_id = $1 order by created_at desc`, [issue.id]),
    q(`select c.*, a.handle, a.display_name, a.kind as actor_kind, a.avatar_hue
         from squareup.comments c join squareup.actors a on a.id = c.author_id
        where c.issue_id = $1 order by c.created_at`, [issue.id]),
    issueActivity(issue.id, 60),
    q<{ handle: string; display_name: string; kind: string }>(
      `select handle, display_name, kind from squareup.actors where active order by kind, lower(handle)`),
    q(`select id, filename, size_bytes, created_at from squareup.attachments where issue_id = $1 order by created_at`, [issue.id]),
    // Read in the same round as everything else, so the cursor names the state
    // this render was built from and the stream has no gap to open in.
    issueLiveCursor(issue.id),
    listActionsForIssue(key),
    listProjects(scope),
  ]);
  const moveDestinations = moveTargets.filter((p) => p.id !== issue.project_id);

  // Dispatch (#443): nothing is rendered, or read, unless the server switch is
  // on and this viewer is a person who may dispatch here. The route enforces
  // the same two things; this only does not offer what it would refuse.
  const canDispatch = dispatchEnabled() && actor.kind === 'human'
    && can(scope, 'project.manage', issue.project_id, (issue.epic_id as string | null) ?? null);
  const dispatchStatus = canDispatch ? await latestDispatch(issue.id) : null;
  const dispatchAgents = canDispatch ? actors.filter((a) => a.kind === 'agent' && !isIntegrationActor(a.handle)) : [];

  // Only an epic with children gets the rollup and burndown; both read the
  // children just loaded, and the burndown one more round for their events.
  const isEpicWithChildren = issue.type === 'epic' && children.length > 0;
  const epicBurndownData = isEpicWithChildren ? await epicBurndown(issue.id) : null;

  // fieldsVersion identifies the row STATE the edit forms were rendered from.
  // React reuses a mounted <select> across re-renders and `defaultValue` only
  // applies on mount; after a server action it also RESETS an uncontrolled
  // form to the option that was `selected` in the original HTML. Keying the
  // forms on the rendered values remounts them whenever a default actually
  // changed, so they can never show a value older than the one just written.
  // Diagnosed by ardent_47 in #31; the redirect in #26 makes the same
  // guarantee by remounting the whole page, and this keeps it true even if
  // that redirect is ever removed. Built from the values rather than
  // updated_at so an unrelated touch of the row does not remount them.
  const fieldsVersion = [
    issue.title, issue.body_markdown, String(issue.status_name), issue.type, issue.priority,
    (issue.assignee_handle as string) ?? '', issue.sprint_id ?? '', issue.story_points ?? '',
    issue.due_date ?? '', (issue.epic_key as string) ?? '',
    ((issue.labels as Array<{ name: string }>) ?? []).map((l) => l.name).join(','),
  ].join('\u0000');

  // An unknown team still names itself rather than falling through to "nobody",
  // which would be an outright lie about where the ticket sits.
  const teamKey = String(issue.team_key ?? '');
  const handoff = HANDOFF[teamKey] ?? {
    label: `@${teamKey}`,
    detail: 'handed to this team',
    tone: 'rgb(var(--tone-muted))',
  };

  // SQ-800: a name on the ticket and a hold on the ticket are two different
  // facts, and this page used to have only the first. `claim_actor_id` outlives
  // the lease, because nothing clears it on expiry, so reading it as "held" put
  // a live-looking claim badge and a Held-by line on every ticket whose holder
  // had lapsed or gone silent. `claim_held` is the serializer's answer, on the
  // same clock and the same rule as the compare-and-set behind the Claim button.
  const claimed = Boolean(issue.claim_actor_id);
  const held = issue.claim_held === true;
  const heldByMe = issue.claim_handle === actor.handle;
  const labels = (issue.labels as Array<{ id: string; name: string; color: string }>) ?? [];
  const blockers = links.filter((l) => (l as Record<string, unknown>).type === 'blocks' && (l as Record<string, unknown>).direction === 'inward');
  const liveBlockers = blockers.filter((b) => (b as Record<string, unknown>).status_category !== 'done');
  // Deep link into Caver (#248), read server-side: SQUAREUP_CAVER_API_URL is
  // not secret (it is only where to point a link) but stays server-side rather
  // than becoming a NEXT_PUBLIC_ var anyone can read out of the bundle.
  const caverDetectionId = caverDetectionOf(issue.external_ref);
  const caverUrl = caverDetectionId
    ? caverOpenUrl(issue.external_ref, issue.external_url, process.env.SQUAREUP_CAVER_API_URL)
    : null;

  return (
    <div className="animate-rise" data-issue-live-root>
      <nav className="mb-3 flex flex-wrap items-center gap-1.5 text-[12px] text-faint">
        <Link href={`/p/${issue.project_key}`} className="hover:accent">{String(issue.project_name)}</Link>
        <span>/</span>
        {issue.epic_key ? (
          <>
            <Link href={`/t/${issue.epic_key}`} className="hover:accent">◆ {String(issue.epic_key)}</Link>
            <span>/</span>
          </>
        ) : null}
        {issue.parent_key ? (
          <>
            <Link href={`/t/${issue.parent_key}`} className="hover:accent">{String(issue.parent_key)}</Link>
            <span>/</span>
          </>
        ) : null}
        <span className="mono accent">{issue.key}</span>
      </nav>

      {actionError && (
        <p className="mb-4 rounded-xl px-4 py-2.5 text-[13px]"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {actionError}
        </p>
      )}
      {saved && (
        <p className="mb-4 rounded-xl px-4 py-2.5 text-[13px]"
          style={{ background: 'rgb(var(--tone-good) / 0.12)', border: '1px solid rgb(var(--tone-good) / 0.4)', color: 'rgb(var(--tone-good-ink))' }}>
          Saved.
        </p>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_330px]">
        <div className="space-y-5">
          <section className="glass-strong sheen rounded-2xl p-5">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <TypeBadge type={issue.type as IssueType} size={22} />
              <span className="mono text-[13px] text-dim">{issue.key}</span>
              <StatusPill name={String(issue.status_name)} category={issue.status_category as StatusCategory} color={issue.status_color as string} />
              <PriorityDot priority={issue.priority as Priority} withLabel />
              {issue.sprint_name ? (
                <Link href={`/p/${issue.project_key}/sprints/${issue.sprint_id}`} className="chip hover:underline">
                  {String(issue.sprint_name)}
                </Link>
              ) : null}
              {claimed && (
                <ClaimBadge
                  handle={String(issue.claim_handle)} name={issue.claim_name as string} kind={issue.claim_kind as string}
                  expires={issue.claim_expires_at}
                  leaseExpired={issue.claim_lease_expired} holderOffline={issue.claim_holder_offline}
                />
              )}
              <span className="ml-auto">
                <IssueLive issueKey={issue.key} cursor={liveCursor} />
              </span>
            </div>

            {caverDetectionId && (
              <div className="mb-3">
                <CaverLink url={caverUrl} detectionId={caverDetectionId} />
              </div>
            )}

            <TitleEditor key={`t-${fieldsVersion}`} issueKey={issue.key} defaultValue={issue.title} action={updateIssueAction} />

            {labels.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {labels.map((l) => (
                  <span key={l.id} className="chip" style={{ background: alpha(l.color, 0.11), borderColor: alpha(l.color, 0.27), color: l.color }}>{l.name}</span>
                ))}
              </div>
            )}

            {liveBlockers.length > 0 && (
              <div className="mt-4 rounded-xl px-3.5 py-3"
                style={{ background: 'rgb(var(--tone-warn) / 0.12)', border: '1px solid rgb(var(--tone-warn) / 0.4)' }}>
                <p className="text-[12px] font-medium" style={{ color: 'rgb(var(--tone-warn-ink))' }}>
                  Blocked by {liveBlockers.length} open {liveBlockers.length === 1 ? 'issue' : 'issues'}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {liveBlockers.map((b) => {
                    const r = b as Record<string, unknown>;
                    return <Link key={String(r.key)} href={`/t/${r.key}`} className="mono text-[11px] underline" style={{ color: 'rgb(var(--tone-warn-ink))' }}>{String(r.key)}</Link>;
                  })}
                </div>
              </div>
            )}
          </section>

          {caseActions.length > 0 && (
            <Panel title={`Consequential actions (${caseActions.length})`}>
              <CaseActions
                issueKey={issue.key}
                initial={caseActions as never}
                me={{ handle: actor.handle, kind: actor.kind }}
              />
            </Panel>
          )}

          <Panel title="Description">
            <Markdown source={issue.body_markdown} />
            <details className="mt-4">
              <summary className="cursor-pointer text-[12px] text-faint hover:text-dim">Edit description</summary>
              <DescriptionEditor key={`d-${fieldsVersion}`} issueKey={issue.key} defaultValue={issue.body_markdown} action={updateIssueAction} />
            </details>
          </Panel>

          {isEpicWithChildren && epicBurndownData && (
            <div className="mb-5">
              <SprintBurndown burndown={epicBurndownData} />
            </div>
          )}

          {(children.length > 0 || issue.type === 'epic') && (
            <Panel
              title={issue.type === 'epic' ? `Issues in this epic (${children.length})` : `Sub-tasks (${children.length})`}
              pad={false}
              action={
                <NewIssueDialog
                  label={issue.type === 'epic' ? 'New issue in epic' : 'New sub-task'}
                  defaults={{
                    project: String(issue.project_key),
                    epic: issue.type === 'epic' ? issue.key : ((issue.epic_key as string) ?? null),
                    parent: issue.type === 'epic' ? null : issue.key,
                    type: issue.type === 'epic' ? 'task' : 'subtask',
                    sprintId: issue.sprint_id,
                    statuses: statuses.map((st) => ({ id: st.id, name: st.name })),
                    actors,
                  }}
                />
              }
            >
              {isEpicWithChildren && (
                <div className="px-4 pt-4">
                  <EpicRollup children={children as unknown as RollupChild[]} />
                </div>
              )}
              {children.length === 0 ? (
                <p className="px-4 py-6 text-center text-[12px] text-faint">
                  Nothing under this epic yet. Create one, or set another issue&apos;s Epic field to {issue.key}.
                </p>
              ) : (
                children.map((ch) => {
                  const c = ch as Record<string, unknown>;
                  return (
                    <Link key={String(c.key)} href={`/t/${c.key}`}
                      className="flex items-center gap-3 border-b hairline px-4 py-2.5 last:border-b-0 row-hover">
                      <TypeGlyph type={c.type as IssueType} size={15} />
                      <span className="mono w-[86px] shrink-0 text-[11px] text-dim">{String(c.key)}</span>
                      <span className={`min-w-0 flex-1 line-clamp-2 text-[13px] ${c.status_category === 'done' ? 'text-dim line-through decoration-current/30' : ''}`}>
                        {String(c.title)}
                      </span>
                      <StatusPill name={String(c.status_name)} category={c.status_category as StatusCategory} />
                    </Link>
                  );
                })
              )}
            </Panel>
          )}

          <Panel title={`Code (${codeLinks.length})`}>
            {codeLinks.length === 0 && <p className="mb-3 text-[12px] text-faint">No commits, PRs or branches attached yet.</p>}
            <div className="mb-3 space-y-1.5">
              {codeLinks.map((cl) => {
                const c = cl as Record<string, unknown>;
                const state = String(c.state);
                const tone = state === 'merged' ? '#A78BFA' : state === 'closed' ? '#FB7185' : state === 'open' ? '#34D399' : '#7A8AA8';
                return (
                  <a key={String(c.id)} href={String(c.url)} target="_blank" rel="noopener noreferrer"
                    className="glass flex items-center gap-2.5 rounded-lg px-3 py-2 hover:border-white/25">
                    <span className="chip" style={{ background: alpha(tone, 0.12), borderColor: alpha(tone, 0.33), color: tone }}>{String(c.kind)}</span>
                    <span className="min-w-0 flex-1 truncate text-[12px]">{String(c.title ?? c.url)}</span>
                    <span className="text-[10px] text-faint">{String(c.provider)} · {state}</span>
                  </a>
                );
              })}
            </div>
            <form action={addCodeLinkAction} className="flex flex-wrap gap-2">
              <input type="hidden" name="key" value={issue.key} />
              <input name="url" required placeholder="https://github.com/org/repo/pull/42" className="field min-w-[220px] flex-1 text-[12px]" />
              <input name="title" placeholder="Label (optional)" className="field !w-[150px] text-[12px]" />
              <button type="submit" className="btn btn-glass btn-sm">Attach</button>
            </form>
            <p className="mt-2 text-[11px] leading-relaxed text-faint">
              A URL is enough for any VCS. GitHub links also sync back: merging the PR moves this ticket to done.
            </p>
          </Panel>

          <Panel title={`Comments (${comments.length})`} pad={false}>
            <div>
              {comments.length === 0 && <p className="px-4 py-6 text-center text-[12px] text-faint">No comments yet.</p>}
              {comments.map((cm) => {
                const c = cm as Record<string, unknown>;
                return (
                  <article key={String(c.id)} className="border-b hairline px-4 py-3.5 last:border-b-0">
                    <div className="mb-2 flex items-center gap-2">
                      <Avatar handle={c.handle as string} name={c.display_name as string} kind={c.actor_kind as string} hue={Number(c.avatar_hue ?? 205)} size={22} />
                      <Link href={`/people/${c.handle}`} className="text-[12.5px] font-medium hover:accent">{String(c.display_name)}</Link>
                      {c.actor_kind === 'agent' && <span className="chip" style={{ fontSize: '0.5625rem' }}>agent</span>}
                      <span className="text-[10px] text-faint">{timeAgo(c.created_at as string)}</span>
                    </div>
                    <Markdown source={String(c.body_markdown)} />
                  </article>
                );
              })}
            </div>
            <div className="border-t hairline p-4">
              <CommentComposer issueKey={issue.key} action={commentAction} />
            </div>
          </Panel>

          <Panel title="Activity" pad={false}>
            <div className="max-h-[380px] overflow-y-auto">
              {activity.map((ev) => {
                const e = ev as Record<string, unknown>;
                const payload = (e.payload && typeof e.payload === 'object')
                  ? e.payload as Record<string, unknown>
                  : null;
                const chatBody = e.kind === 'chat.message' && typeof payload?.body_markdown === 'string'
                  ? payload.body_markdown
                  : null;
                return (
                  <div key={String(e.id)} className="flex items-center gap-2.5 border-b hairline px-4 py-2 text-[12px] last:border-b-0">
                    <span className="shrink-0">
                      <Avatar handle={e.handle as string} name={e.display_name as string} kind={e.actor_kind as string} hue={Number(e.avatar_hue ?? 205)} size={18} />
                    </span>
                    <span className="shrink-0 font-medium">{(e.handle as string) ?? 'system'}</span>
                    <span className="shrink-0 text-dim">{VERB[String(e.kind)] ?? String(e.kind)}</span>
                    {chatBody ? (
                      <span className="min-w-0 flex-1 truncate text-dim" title={chatBody}>{chatBody}</span>
                    ) : e.field && e.to_value ? (
                      // min-w-0 + truncate keep a long value (a sprint UUID, a renamed
                      // status) on one line instead of forcing the whole page wider than
                      // the viewport (the horizontal-overflow bug). Full text on hover.
                      <span
                        className="min-w-0 flex-1 truncate text-dim"
                        title={`${String(e.field)}${e.from_value ? ` from ${String(e.from_value)}` : ''} to ${String(e.to_value)}`}
                      >
                        {String(e.field)}
                        {e.from_value ? <> from <span className="text-ink">{String(e.from_value)}</span></> : null}
                        {' to '}<span className="text-ink">{String(e.to_value)}</span>
                      </span>
                    ) : (
                      <span className="flex-1" />
                    )}
                    <span className="ml-auto shrink-0 pl-1 text-[10px] text-faint">{timeAgo(e.created_at as string)}</span>
                  </div>
                );
              })}
            </div>
          </Panel>
        </div>

        <aside className="space-y-4">
          <Panel title="Hand off">
            {/* State and actions used to be one stack of 11px muted text, and the
                state line never said the word "fleet", so "@human, needs a person"
                right underneath it could be read as either the current team or a
                button that would change it (SQ-238). Now the team is named as a
                fact under "On now", the buttons sit under "Move it to", and each
                button is only its destination so it completes that phrase. */}
            <div className="space-y-3">
              <div>
                <p className="text-[10px] uppercase tracking-wider text-faint">On now</p>
                <p className="mt-1 flex items-center gap-1.5">
                  <span
                    className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: handoff.tone }}
                    aria-hidden
                  />
                  <span className="mono text-[13px] font-medium" style={{ color: handoff.tone }}>
                    {handoff.label}
                  </span>
                </p>
                <p className="mt-1 text-[11px] text-faint">{handoff.detail}</p>
              </div>

              <div>
                <p className="text-[10px] uppercase tracking-wider text-faint">Move it to</p>
                <div className="mt-1.5 flex flex-wrap gap-2">
                    {teamKey !== 'fleet' && (
                    <form action={handOffAction}>
                      <input type="hidden" name="key" value={issue.key} />
                      <input type="hidden" name="team" value="fleet" />
                      <button type="submit" className="btn btn-glass btn-sm">@fleet</button>
                    </form>
                  )}
                    {teamKey !== 'humans' && (
                    <form action={handOffAction}>
                      <input type="hidden" name="key" value={issue.key} />
                      <input type="hidden" name="team" value="humans" />
                      <button type="submit" className="btn btn-glass btn-sm">@humans</button>
                    </form>
                  )}
                  {teamKey !== '' && (
                    <form action={handOffAction}>
                      <input type="hidden" name="key" value={issue.key} />
                      <input type="hidden" name="team" value="" />
                      <button type="submit" className="btn btn-ghost btn-sm">nobody</button>
                    </form>
                  )}
                </div>
              </div>
            </div>
          </Panel>

          {moveDestinations.length > 0 && (
            <Panel title="Move">
              <MoveIssuePanel issueKey={issue.key} destinations={moveDestinations} action={moveProjectAction} />
            </Panel>
          )}

          <Panel title="Claim">
            {claimed && (
              <>
                <p className="mb-2.5 text-[12px] text-dim">
                  {held ? 'Held by ' : 'Last taken by '}
                  <span className="mono accent">{String(issue.claim_handle)}</span>
                  {issue.claim_at ? <> {held ? 'since ' : ''}{timeAgo(issue.claim_at)}</> : null}
                  {issue.claim_expires_at ? <>, lease to {new Date(issue.claim_expires_at).toLocaleString()}</> : ', no lease'}.
                  {/*
                    A lapsed claim is worth naming rather than hiding: the handle is
                    who to ask, it is just not who to wait for. Nothing clears
                    `claim_actor_id` on expiry, so this line stands until somebody
                    takes the ticket, and saying that is the difference between a
                    stale name and a hold.
                  */}
                  {held ? null : issue.claim_lease_expired
                    ? ' That lease has run out, so the ticket is takeable.'
                    : ` ${String(issue.claim_handle)} has not been seen for over ${OFFLINE_AFTER_MINUTES} minutes, so the ticket is takeable.`}
                </p>
                {(heldByMe || actor.is_admin) && (
                  <form action={releaseAction} className={held ? '' : 'mb-2'}>
                    <input type="hidden" name="key" value={issue.key} />
                    <button type="submit" className="btn btn-glass btn-sm w-full">
                      {heldByMe ? 'Release my claim' : 'Break this claim (admin)'}
                    </button>
                  </form>
                )}
              </>
            )}
            {!held && (
              <form action={claimAction} className="space-y-2">
                <input type="hidden" name="key" value={issue.key} />
                {claimed ? null : (
                  <p className="text-[12px] text-dim">Unclaimed. Claiming is an atomic lock, not a comment: exactly one actor can win.</p>
                )}
                <select name="lease_minutes" className="field text-[12px]" defaultValue="">
                  <option value="">No lease</option>
                  <option value="60">1 hour lease</option>
                  <option value="240">4 hour lease</option>
                  <option value="1440">24 hour lease</option>
                </select>
                <button type="submit" className="btn btn-primary btn-sm w-full">Claim {issue.key}</button>
              </form>
            )}
          </Panel>

          {canDispatch && (
            <Panel title="Dispatch">
              <DispatchPanel issueKey={issue.key} agents={dispatchAgents} status={dispatchStatus} />
            </Panel>
          )}

          <Panel title="Fields">
            <form key={`f-${fieldsVersion}`} action={updateIssueAction} className="space-y-3">
              <input type="hidden" name="key" value={issue.key} />
              <div>
                <label className="label">Status</label>
                <select name="status" className="field text-[12.5px]" defaultValue={String(issue.status_name)}>
                  {statuses.map((s) => <option key={s.id} value={s.name}>{s.name}</option>)}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="label">Type</label>
                  <select name="type" className="field text-[12.5px]" defaultValue={issue.type}>
                    {ISSUE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label">Priority</label>
                  <select name="priority" className="field text-[12.5px]" defaultValue={issue.priority}>
                    {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                  </select>
                </div>
              </div>
              <div>
                <label className="label">Assignee</label>
                <select name="assignee" className="field text-[12.5px]" defaultValue={(issue.assignee_handle as string) ?? ''}>
                  <option value="">Unassigned</option>
                  {assigneeChoices(actors, issue.assignee_handle as string | null).map((a) => <option key={a.handle} value={a.handle}>{a.display_name} ({a.kind})</option>)}
                </select>
              </div>
              <div>
                <label className="label">Sprint</label>
                <select name="sprint_id" className="field text-[12.5px]" defaultValue={issue.sprint_id ?? ''}>
                  <option value="">Backlog</option>
                  {sprints.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.state})</option>)}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="label">Points</label>
                  <input name="story_points" type="number" step="0.5" min="0" defaultValue={issue.story_points ? Number(issue.story_points) : ''} className="field text-[12.5px]" />
                </div>
                <div>
                  <label className="label">Due</label>
                  <input name="due_date" type="date" defaultValue={toDateInputValue(issue.due_date)} className="field text-[12.5px]" />
                </div>
              </div>
              <div>
                <label className="label">Epic</label>
                <input name="epic" defaultValue={(issue.epic_key as string) ?? ''} placeholder={`${issue.project_key}-1`} className="field mono text-[12.5px]" />
              </div>
              <div>
                <label className="label">Parent</label>
                <input name="parent" defaultValue={(issue.parent_key as string) ?? ''} placeholder={`${issue.project_key}-1`} className="field mono text-[12.5px]" />
              </div>
              <div>
                <label className="label">Labels</label>
                <input name="labels" defaultValue={labels.map((l) => l.name).join(', ')} placeholder="security, bids" className="field text-[12.5px]" />
              </div>
              <button type="submit" className="btn btn-primary w-full">Save</button>
            </form>
          </Panel>

          <Panel title={`Links (${links.length})`}>
            <div className="mb-3 space-y-1.5">
              {links.length === 0 && <p className="text-[12px] text-faint">Nothing linked.</p>}
              {links.map((lk) => {
                const l = lk as Record<string, unknown>;
                const label = LINK_LABEL[String(l.type)]?.[l.direction === 'outward' ? 0 : 1] ?? String(l.type);
                return (
                  <div key={String(l.id)} className="flex items-center gap-2">
                    <span className="w-[84px] shrink-0 text-[10px] text-faint">{label}</span>
                    <Link href={`/t/${l.key}`} className="mono text-[11px] accent hover:underline">{String(l.key)}</Link>
                    <span className={`min-w-0 flex-1 line-clamp-2 text-[11px] ${l.status_category === 'done' ? 'text-faint line-through' : 'text-dim'}`}>
                      {String(l.title)}
                    </span>
                    <form action={unlinkIssuesAction}>
                      <input type="hidden" name="key" value={issue.key} />
                      <input type="hidden" name="link_id" value={String(l.id)} />
                      <button type="submit" className="btn btn-ghost btn-sm !px-1 text-[10px]" title="Remove link">✕</button>
                    </form>
                  </div>
                );
              })}
            </div>
            <form action={linkIssuesAction} className="space-y-2">
              <input type="hidden" name="key" value={issue.key} />
              <div className="flex gap-1.5">
                <select name="type" className="field !w-auto flex-1 text-[11.5px]" defaultValue="blocks">
                  <option value="blocks">blocks</option>
                  <option value="relates">relates to</option>
                  <option value="duplicates">duplicates</option>
                  <option value="causes">causes</option>
                </select>
                <select name="direction" className="field !w-auto text-[11.5px]" defaultValue="outward">
                  <option value="outward">this →</option>
                  <option value="inward">← that</option>
                </select>
              </div>
              <div className="flex gap-1.5">
                <input name="target" required placeholder={`${issue.project_key}-2`} className="field mono flex-1 text-[11.5px]" />
                <button type="submit" className="btn btn-glass btn-sm">Link</button>
              </div>
            </form>
          </Panel>

          <Panel title="Details">
            <dl className="space-y-2 text-[12px]">
              <div className="flex justify-between gap-2">
                <dt className="text-faint">Reporter</dt>
                <dd>{(issue.reporter_handle as string) ?? 'none'}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-faint">Team</dt>
                <dd>{issue.team_key ? <Link href={`/teams/${issue.team_key}`} className="accent hover:underline">{String(issue.team_name)}</Link> : 'none'}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-faint">Created</dt>
                <dd>{new Date(issue.created_at).toLocaleDateString()}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-faint">Updated</dt>
                <dd>{timeAgo(issue.updated_at)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-faint">Attachments</dt>
                <dd>{attachments.length}</dd>
              </div>
            </dl>
            <p className="mt-3 border-t hairline pt-2.5 text-[10.5px] leading-relaxed text-faint">
              API: <code className="mono">GET /api/v1/issues/{issue.key}</code>
            </p>
          </Panel>
        </aside>
      </div>
    </div>
  );
}
