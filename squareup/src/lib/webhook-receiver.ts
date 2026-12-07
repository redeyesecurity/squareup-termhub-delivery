import { q, q1, tx } from './db';
import { logger } from './logger';
import { classifyKeys } from './vcskeys';
import { logEvent } from './model';
import { MAX_TRANSITIVE_TICKETS, type VcsRef, extractRefs, refFromBranch } from './vcs-refs';
import { resolveTickets } from './vcs-link';
import { mergeFinishes } from './merge-finishes';
import { closeCaseRefusal } from './consequential-action';
import { caverDetectionOf } from './caver-sync-plan';
import { attributionOf } from './attribution';
import { closeCreditCandidates } from './close-credit';
import { claimIssue, HttpError } from './model';
import { type GateCheck, gateOutcome, isWaitingStage } from './gate-stage';
import { intakeIssue } from './issue-intake-receiver';
import { type NormalizedDelivery, type WebhookAdapter, mergedOffDefault, prUrl } from './webhook-adapters';
import { pruneWebhookEvents } from './webhook-retention';

/**
 * The receiver half of the webhook receiver (SQ-10).
 *
 * One receiver, one adapter per provider. Everything here is the same whichever
 * forge sent the delivery: resolve a code link, apply the state change, record
 * why. The provider is a parameter, never a branch.
 *
 * This used to be the body of src/app/api/v1/webhooks/github/route.ts. Moving
 * it is most of what SQ-10 is, because a second route that imported nothing
 * from the first would have been a second receiver, and two receivers drift:
 * the transitive-linkage cap, the mention-is-not-a-claim rule and the
 * pending-against-failed distinction are each one subtle behaviour that would
 * then exist in one forge's path and not the other's.
 *
 * The routes keep only what a route owns: reading the body, verifying the
 * signature, and answering.
 *
 * The gate patterns, the stage names and the decision all live in
 * src/lib/gate-stage.ts, which has no imports and is checked deterministically
 * by scripts/gate-stage-check.mjs. Tune the patterns there.
 */
const STAGE_WORKING = 'In Progress';

export interface ReceiptResult {
  event: string;
  /** How many tickets this delivery touched. */
  matched: number;
  /** The ticket an `issues` delivery filed, when it filed one (SQ-1410). */
  created?: string | null;
}

/**
 * Apply one delivery, and record it either way.
 *
 * The `webhook_events` row is written BEFORE anything is applied, so a delivery
 * that blows up downstream is still on record with its payload. That row is the
 * only copy: a forge shows a delivery it sent and this shows one it received,
 * and when those disagree the disagreement is the finding. It is kept for a
 * fortnight (webhook-retention.ts, #191): the table filled the database once.
 */
export async function receive(
  adapter: WebhookAdapter,
  delivery: NormalizedDelivery,
  deliveryId: string | null,
  payload: Record<string, unknown>,
): Promise<ReceiptResult> {
  const stored = await q1<{ id: string }>(
    `insert into squareup.webhook_events (provider, event, delivery_id, payload) values ($1,$2,$3,$4) returning id`,
    [delivery.provider, delivery.event, deliveryId, payload]);
  void pruneWebhookEvents();

  const applied = delivery.check
    ? await handleChecks(adapter, delivery)
    : await handleSubject(adapter, delivery);

  // Issue intake runs LAST on purpose (SQ-1410). An issue whose own text
  // claims a SquareUP key has a code link attached to it by the key path
  // above, and intake's lookup reads that link, so the ticket an agent is
  // already tracking the issue on is found rather than duplicated.
  const intake = delivery.check ? null : await intakeIssue(delivery);
  const touched = [...new Set([...applied, ...(intake?.applied ?? [])])];

  const note = `${touched.length} issue(s)${intake?.note ? `, ${intake.note}` : ''}`;
  await q(`update squareup.webhook_events set applied_to = $2, result = $3 where id = $1`,
    [stored!.id, touched[0] ?? null, note]);
  return { event: delivery.event, matched: touched.length, created: intake?.created ?? null };
}

/** A pull request or issue delivery: the three ways it can name a ticket. */
async function handleSubject(adapter: WebhookAdapter, delivery: NormalizedDelivery): Promise<string[]> {
  const applied: string[] = [];
  // Tickets this delivery is doing the work for, for the inferred claim at the
  // end (SQ-1429): a linked pull request is proof of work on them.
  const claimants: { issueId: string; key: string }[] = [];
  const subject = delivery.subject;
  const isPr = subject?.kind === 'pr';
  const url = subject?.url ?? null;

  // Whether a merge may FINISH a ticket is a property of this delivery's text,
  // not of how the ticket came to be linked, so it is decided once here and
  // consulted by all three match paths below (SQ-950).
  //
  // Deciding it per-path is what the bug was. The link is written on an early
  // delivery by path 3, and by the time the merge arrives path 1 matches on
  // that link and used to advance unconditionally, never looking at the text
  // again. So a keyword check on paths 2 and 3 alone fixes nothing: CAVER-237
  // was closed four times by four PRs that each said `part of #4037`, every one
  // of them through path 1, while caver-go#4037 stayed open throughout.
  const mentions = classifyKeys({
    title: subject?.title,
    body: subject?.body,
    branch: subject?.branch ?? delivery.pushRef,
    commitMessage: delivery.commitMessage,
  });
  const closingKeys = new Set(mentions.filter((m) => m.closes).map((m) => m.key.toUpperCase()));
  const closingIds = new Set<string>();
  let closingRefs: VcsRef[] = [];
  if (isPr && subject) {
    closingRefs = transitiveRefs(
      [subject.title, subject.body].filter(Boolean).join('\n'),
      subject.branch ?? '', delivery.repoFullName, delivery.origin,
    ).filter((r) => r.closes);
    if (closingRefs.length) {
      for (const t of await resolveTickets(closingRefs)) closingIds.add(t.issue_id);
    }
  }
  /** Does THIS delivery's text close this ticket, by key or by mirrored ref? */
  const isClosing = (issueId: string, key: string | null) =>
    closingIds.has(issueId) || (key ? closingKeys.has(key.toUpperCase()) : false);

  // A closing keyword is necessary (SQ-950) and, since SQ-1505, not
  // sufficient: the merge must leave none of the ticket's tracked issues open.
  // One place decides it for all three match paths below, as isClosing is.
  const finish = async (issueId: string) => {
    if (subject?.state !== 'merged') return;
    const links = await q<{ kind: string; url: string; external_ref: string | null; state: string | null }>(
      `select kind, url, external_ref, state from squareup.code_links where issue_id = $1 and kind = 'issue'`,
      [issueId]);
    const verdict = mergeFinishes(links, closingRefs.map((r) => ({ ref: r.ref, issueUrl: r.issueUrl })));
    if (verdict.finishes) await autoAdvance(delivery, issueId, 'merged', url);
    else await logMergedPartial(delivery, issueId, url, verdict.open);
  };

  // 1. URL match: a code link somebody already attached to a ticket.
  if (url && subject) {
    const rows = await q<{ issue_id: string; key: string }>(
      `update squareup.code_links cl set state = $2, title = coalesce($3, cl.title)
         from squareup.issues i
        where cl.url = $1 and i.id = cl.issue_id
       returning cl.issue_id, i.key`,
      [url, subject.state, subject.title]);
    for (const r of rows) {
      applied.push(r.issue_id);
      claimants.push({ issueId: r.issue_id, key: r.key });
      await recordPrState(delivery, r.issue_id);
      if (subject.state === 'merged' && !isClosing(r.issue_id, r.key)) {
        await logLinkedNotClosed(delivery, r.issue_id, url);
      } else if (subject.state === 'merged') {
        await finish(r.issue_id);
      } else {
        await autoAdvance(delivery, r.issue_id, subject.state, url);
      }
    }
  }

  // 2. Key match, split by whether the change CLAIMS the ticket or just names it.
  //
  // This used to link, and on merge close, every key appearing anywhere in the
  // text. A PR saying "this does not cover the SQ-237 shape" would close SQ-237.
  // Mentions still record an event, because knowing a change referenced a
  // ticket is useful; they no longer create a link or move anything.
  for (const { key, implemented, closes } of mentions) {
    const target = await q1<{ id: string; project_id: string }>(
      `select id, project_id from squareup.issues where upper(key) = upper($1)`, [key]);
    if (!target || applied.includes(target.id)) continue;

    if (!implemented) {
      // Named in passing. Record it and move on: no link, no transition.
      await logEvent({
        issue_id: target.id, project_id: target.project_id, kind: 'vcs.mentioned',
        field: delivery.event, to_value: url,
        payload: { repo: delivery.repoFullName, provider: delivery.provider, mention_only: true },
      });
      continue;
    }

    if (url && subject) {
      await linkCode(delivery, target.id, url, isPr ? 'pr' : 'issue', subject.number, subject.title, subject.state);
      if (isPr) claimants.push({ issueId: target.id, key });
    }
    applied.push(target.id);
    await logEvent({
      issue_id: target.id, project_id: target.project_id, kind: 'vcs.mentioned',
      field: delivery.event, to_value: url,
      payload: { repo: delivery.repoFullName, provider: delivery.provider },
    });
      // Merged is necessary but not sufficient: only a real closing keyword
    // finishes the ticket (SQ-950). A claim without one links and transitions
    // and stays open, which is what `part of SQ-14` has always meant.
    if (subject?.state === 'merged' && closes) await finish(target.id);
    else if (subject?.state === 'merged') await logLinkedNotClosed(delivery, target.id, url);
  }

  // 3. Transitive match (SQ-371): a PR that names no SquareUP key but does name
  // a forge issue, which is what the work repos actually write. Walk
  // PR -> "part of #3346" -> the ticket that mirrors caver-go#3346, and write
  // the code link so every later event on this PR takes the fast path above.
  //
  // Same mention-vs-claim split as the key match above (#82), applied to the
  // GitHub reference instead of the SquareUP key (SQ-875): resolving a mirror
  // says which ticket a number stands for, it says nothing about whether THIS
  // PR is implementing it or merely citing it for context, so `implemented`
  // gates the link and the close. A PR that says "this does not cover the
  // #3346 shape" must not close the ticket that mirrors #3346.
  if (isPr && subject && url) {
    const refs = transitiveRefs(
      [subject.title, subject.body].filter(Boolean).join('\n'),
      subject.branch ?? '', delivery.repoFullName, delivery.origin);
    for (const t of await capped(refs, applied)) {
      if (!t.implemented) {
        await logEvent({
          issue_id: t.issue_id, project_id: t.project_id, kind: 'vcs.mentioned',
          field: delivery.event, to_value: url,
          payload: {
            repo: delivery.repoFullName, provider: delivery.provider,
            transitive: true, mention_only: true, via: t.via, how: t.how,
          },
        });
        continue;
      }
      applied.push(t.issue_id);
      await linkCode(delivery, t.issue_id, url, 'pr', subject.number, subject.title, subject.state);
      claimants.push({ issueId: t.issue_id, key: '' });
      await logEvent({
        issue_id: t.issue_id, project_id: t.project_id, kind: 'issue.code_linked',
        field: delivery.event, to_value: url,
        payload: { repo: delivery.repoFullName, provider: delivery.provider, transitive: true, via: t.via, how: t.how },
      });
      if (subject.state === 'merged' && t.closes) await finish(t.issue_id);
      else if (subject.state === 'merged') await logLinkedNotClosed(delivery, t.issue_id, url);
    }
  }

  if (isPr && subject && subject.state === 'open') await claimForAttribution(delivery, subject, claimants);
  return applied;
}

/**
 * A pull request that names a ticket is proof of work on it, so the ticket is
 * claimed for the agent the pull request's own text attributes (SQ-1429, #74):
 * a `[handle]` prefix on the body, else a Co-authored-by trailer on the push's
 * head commit. `sender.login` is the shared fleet identity and names nobody.
 *
 * Only while the pull request is open: a merge or a close is the end of the
 * work, not a reason to hand somebody a lane. An unclaimed ticket is claimed
 * with a lease and `claim.inferred` says so with the source; a ticket another
 * actor holds is NOT taken, `claim.conflict` records that two agents are on
 * it; a claim the sprint or blocked gates refuse is `claim.inferred_refused`.
 * A handle that resolves to no agent actor, or no attribution at all, records
 * nothing: the "worked but unclaimed" panel is the net under that case.
 */
async function claimForAttribution(
  delivery: NormalizedDelivery, subject: NonNullable<NormalizedDelivery['subject']>,
  claimants: { issueId: string; key: string }[],
) {
  if (!claimants.length) return;
  const who = attributionOf({ body: subject.body, commitMessage: delivery.commitMessage });
  if (!who) return;
  const actor = await q1<{ id: string; handle: string }>(
    `select id, handle from squareup.actors where lower(handle) = lower($1) and kind = 'agent'`, [who.handle]);
  if (!actor) return;
  const seen = new Set<string>();
  for (const c of claimants) {
    if (seen.has(c.issueId)) continue;
    seen.add(c.issueId);
    const cur = await q1<{ key: string; project_id: string; claim_actor_id: string | null; holder: string | null }>(
      `select i.key, i.project_id, i.claim_actor_id, a.handle as holder
         from squareup.issues i left join squareup.actors a on a.id = i.claim_actor_id
        where i.id = $1`, [c.issueId]);
    if (!cur) continue;
    const base = { issue_id: c.issueId, project_id: cur.project_id, actor_id: actor.id, field: delivery.event, to_value: subject.url };
    if (cur.claim_actor_id && cur.claim_actor_id !== actor.id) {
      await logEvent({ ...base, kind: 'claim.conflict', payload: { handle: actor.handle, holder: cur.holder, source: who.source } }).catch(() => {});
      continue;
    }
    if (cur.claim_actor_id === actor.id) continue;
    try {
      const res = await claimIssue(cur.key, actor.id, 180);
      if (res.ok) {
        await logEvent({ ...base, kind: 'claim.inferred', payload: { handle: actor.handle, source: who.source, via: res.via, lease_minutes: res.lease_minutes } }).catch(() => {});
      } else {
        await logEvent({ ...base, kind: 'claim.conflict', payload: { handle: actor.handle, holder: res.holder?.handle ?? null, source: who.source } }).catch(() => {});
      }
    } catch (e) {
      const reason = e instanceof HttpError ? `${e.code}: ${e.message}` : String(e).slice(0, 160);
      await logEvent({ ...base, kind: 'claim.inferred_refused', payload: { handle: actor.handle, source: who.source, reason } }).catch(() => {});
    }
  }
}

/** Attach or refresh a code link, carrying the provider that sent it. */
async function linkCode(
  delivery: NormalizedDelivery, issueId: string, url: string,
  kind: 'pr' | 'issue', number: number | null, title: string | null, state: string,
) {
  await q(
    `insert into squareup.code_links (issue_id, url, kind, provider, external_ref, title, state)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (issue_id, url) do update set state = excluded.state, title = coalesce(excluded.title, squareup.code_links.title)`,
    [issueId, url, kind, delivery.provider, `${delivery.repoFullName}#${number ?? ''}`, title, state]);
}

/**
 * References worth walking, from a PR's text and its branch name.
 *
 * Merged by `ref` rather than concatenated: a branch always carries
 * `implemented: true` (refFromBranch), and if the text also named the same
 * number as a bare mention, dropping the branch's copy in favour of the
 * text's would silently downgrade a claim to a mention.
 */
function transitiveRefs(text: string, branch: string, repoFullName: string, origin: string): VcsRef[] {
  if (!repoFullName) return [];
  const byText = extractRefs(text, repoFullName, origin);
  const byBranch = refFromBranch(branch, repoFullName, origin);
  const merged = new Map(byText.map((r) => [r.ref, r]));
  for (const r of byBranch) {
    const existing = merged.get(r.ref);
    if (existing) existing.implemented = existing.implemented || r.implemented;
    else merged.set(r.ref, r);
  }
  return [...merged.values()];
}

/**
 * Resolve references to tickets, minus any already handled, capped so one PR
 * that mentions a dozen issues cannot drag a dozen tickets through the gates.
 * A cap that silently truncates reads as "covered everything", so say so.
 */
async function capped(refs: VcsRef[], already: string[]) {
  const found = (await resolveTickets(refs)).filter((t) => !already.includes(t.issue_id));
  if (found.length > MAX_TRANSITIVE_TICKETS) {
    logger.warn('webhook.transitive_capped',
      `${found.length} tickets resolved transitively, linking the first ${MAX_TRANSITIVE_TICKETS}`,
      { resolved: found.length, cap: MAX_TRANSITIVE_TICKETS });
  }
  return found.slice(0, MAX_TRANSITIVE_TICKETS);
}

/**
 * Record the forge's mergeability for a pull request, when it has told us (#110).
 *
 * Written as an event rather than a column so this needs no migration, the same
 * shape `vcs.check` already uses. GitHub computes mergeability asynchronously,
 * so it is frequently unknown on delivery and simply is not recorded then; the
 * adapter reports Forgejo's omission of the field the same way. That is why the
 * reader treats unknown as unknown rather than as mergeable: a conflicting pull
 * request is a different problem from a sitting one, and guessing which would
 * send the wrong person to it.
 */
async function recordPrState(delivery: NormalizedDelivery, issueId: string) {
  const subject = delivery.subject;
  if (subject?.kind !== 'pr' || subject.mergeable === null) return;
  const target = await q1<{ project_id: string }>(
    `select project_id from squareup.issues where id = $1`, [issueId]);
  if (!target) return;
  await logEvent({
    issue_id: issueId, project_id: target.project_id, kind: 'vcs.pr_state',
    field: 'mergeable', to_value: subject.url,
    payload: {
      mergeable: subject.mergeable, mergeable_state: subject.mergeableState,
      url: subject.url, provider: delivery.provider,
    },
  });
}

/**
 * A merge that linked a ticket but carried no closing keyword.
 *
 * Recorded rather than passed over in silence: before SQ-950 this path closed
 * the ticket, so anyone reading a timeline needs to see that the webhook saw
 * the merge and deliberately left the ticket open, not that it missed it.
 */
async function logLinkedNotClosed(delivery: NormalizedDelivery, issueId: string, url: string | null) {
  const target = await q1<{ project_id: string }>(
    `select project_id from squareup.issues where id = $1`, [issueId]);
  if (!target) return;
  await logEvent({
    issue_id: issueId, project_id: target.project_id, kind: 'vcs.merged_not_closing',
    field: delivery.event, to_value: url,
    payload: {
      repo: delivery.repoFullName, provider: delivery.provider,
      reason: 'merged without a closing keyword, so the ticket stays open',
    },
  }).catch(() => {});
}

/**
 * A merge that closed one of the ticket's issues but left another open
 * (SQ-1505). Recorded with the issues still open, so the timeline says the
 * webhook saw a closing merge and deliberately did not finish the ticket.
 */
async function logMergedPartial(delivery: NormalizedDelivery, issueId: string, url: string | null, open: string[]) {
  const target = await q1<{ project_id: string }>(
    `select project_id from squareup.issues where id = $1`, [issueId]);
  if (!target) return;
  await logEvent({
    issue_id: issueId, project_id: target.project_id, kind: 'vcs.merged_partial',
    field: delivery.event, to_value: url,
    payload: {
      repo: delivery.repoFullName, provider: delivery.provider, still_open: open,
      reason: 'merged with a closing keyword, but the ticket tracks an issue this merge does not close, so it stays open',
    },
  }).catch(() => {});
}

/**
 * A merged PR moves the ticket into the project's first `done` status.
 *
 * Except a case (SQ-1555): closing a Caver-linked issue is close_case, and a
 * merge whose text says `fixes <case key>` is any PR author closing it with no
 * human in it. The forge is not a human, so closeCaseRefusal refuses it the
 * same way updateIssue refuses an agent; the merge is recorded and the case
 * stays open for a human or an approved close_case.
 */
async function autoAdvance(delivery: NormalizedDelivery, issueId: string, state: string, url: string | null) {
  if (state !== 'merged') return;
  const current = await q1<{ project_id: string; category: string; key: string; external_ref: string | null }>(
    `select i.project_id, s.category, i.key, i.external_ref from squareup.issues i
       join squareup.statuses s on s.id = i.status_id where i.id = $1`, [issueId]);
  if (!current || current.category === 'done') return;
  // A merge into a non-default branch (a stacked PR) has not landed (#373):
  // record it and leave the status alone. The carry to the default branch is
  // the merge that finishes the ticket.
  if (mergedOffDefault(delivery.subject)) {
    await logEvent({
      issue_id: issueId, project_id: current.project_id, kind: 'vcs.merged_off_default',
      field: delivery.event, to_value: url,
      payload: {
        repo: delivery.repoFullName, provider: delivery.provider,
        base: delivery.subject?.baseBranch ?? null, default_branch: delivery.subject?.defaultBranch ?? null,
        reason: 'merged into a branch that is not the default branch, so the change has not landed and the ticket stays open',
      },
    }).catch(() => {});
    return;
  }
  const refused = closeCaseRefusal({
    actorKind: `${delivery.provider}-webhook`,
    isCase: caverDetectionOf(current.external_ref) !== null,
    fromCategory: current.category,
    toCategory: 'done',
    issueKey: current.key,
  });
  if (refused) {
    await logEvent({
      issue_id: issueId, project_id: current.project_id, kind: 'vcs.merged_case_needs_approval',
      field: delivery.event, to_value: url,
      payload: {
        repo: delivery.repoFullName, provider: delivery.provider, code: refused.code,
        reason: 'merged with a closing keyword, but this is a case and closing it needs an approved close_case, so it stays open',
      },
    }).catch(() => {});
    return;
  }
  const done = await q1<{ id: string; name: string }>(
    `select id, name from squareup.statuses where project_id = $1 and category = 'done' order by position limit 1`,
    [current.project_id]);
  if (!done) return;
  await q(
    `update squareup.issues set status_id = $2, resolved_at = now(),
            claim_actor_id = null, claim_at = null, claim_expires_at = null where id = $1`,
    [issueId, done.id]);
  // Credit the close (#450). The event used to carry no actor, so the Team
  // page's Closed column skipped every webhook close. Name the actor the PR is
  // from when there is one; with none the event stays actorless, and the Team
  // page counts it as a code host close instead.
  const credited = await creditedActor(delivery);
  await logEvent({
    issue_id: issueId, project_id: current.project_id, actor_id: credited?.id ?? null, kind: 'issue.transitioned',
    field: 'status', to_value: done.name,
    payload: { by: `${delivery.provider}-webhook`, url, ...(credited ? { credited_to: credited.handle, credited_via: credited.via } : {}) },
  });
}

/** The actor a merge's close is credited to, or null when the PR names nobody known. */
async function creditedActor(delivery: NormalizedDelivery): Promise<{ id: string; handle: string; via: string } | null> {
  const subject = delivery.subject;
  if (!subject) return null;
  for (const c of closeCreditCandidates({ body: subject.body, commitMessage: delivery.commitMessage, author: subject.author })) {
    const actor = await q1<{ id: string; handle: string }>(
      `select id, handle from squareup.actors
        where lower(handle) = lower($1) and active ${c.agentOnly ? `and kind = 'agent'` : ''}`, [c.handle]);
    if (actor) return { ...actor, via: c.via };
  }
  return null;
}

type LinkedIssue = {
  issue_id: string; project_id: string;
  status_name: string; category: string; url: string;
};

/** Tickets whose OPEN linked PR is one of these numbers in this repo. */
async function linkedOpenIssues(
  adapter: WebhookAdapter, delivery: NormalizedDelivery, prNumbers: number[],
): Promise<LinkedIssue[]> {
  const repo = delivery.repoFullName;
  if (!repo || !prNumbers.length) return [];
  const urls = prNumbers.map((n) => prUrl(adapter, delivery.origin, repo, n)).filter(Boolean);
  const refs = prNumbers.map((n) => `${repo}#${n}`);
  // A merged or closed PR must not drag its ticket back into a Waiting stage,
  // so only OPEN links count. The linked ticket may itself be done already;
  // that is filtered at the transition, not here, so the caller can log why.
  return q<LinkedIssue>(
    `select cl.issue_id, i.project_id, s.name as status_name, s.category, cl.url
       from squareup.code_links cl
       join squareup.issues i on i.id = cl.issue_id
       join squareup.statuses s on s.id = i.status_id
      where cl.kind = 'pr'
        and coalesce(cl.state, 'open') not in ('merged', 'closed')
        and (cl.url = any($1::text[]) or cl.external_ref = any($2::text[]))`,
    [urls, refs]);
}

/** The stage-transition view of tickets resolved transitively, by id. */
async function asLinkedIssues(issueIds: string[], url: string): Promise<LinkedIssue[]> {
  if (!issueIds.length) return [];
  return q<LinkedIssue>(
    `select i.id as issue_id, i.project_id, s.name as status_name, s.category, $2::text as url
       from squareup.issues i join squareup.statuses s on s.id = i.status_id
      where i.id = any($1::uuid[])`,
    [issueIds, url]);
}

/**
 * A CI event: record every check result against the linked ticket, then
 * recompute which gate it is waiting on from the whole set at this commit.
 *
 * A named check carries the per-gate name (the granularity that separates
 * "waiting on QA" from "waiting on security"). A suite-level event has no
 * per-gate name, so it only triggers a recompute, which is what catches the
 * all-green -> Merge moment after the last check reports. GitHub calls those
 * two `check_run` and `check_suite`; Forgejo calls them `workflow_job` and
 * `workflow_run`, and posts external CI as `status`. The adapter decides which
 * is which, so the shape below is all this reads.
 */
async function handleChecks(adapter: WebhookAdapter, delivery: NormalizedDelivery): Promise<string[]> {
  const check = delivery.check!;
  if (!delivery.repoFullName) return [];

  let linked = await linkedOpenIssues(adapter, delivery, check.prNumbers);
  if (!linked.length) {
    // No code link yet. A check payload names the PR by number only, with no
    // title or body to walk, and a commit status names no PR at all, but the
    // branch carries the issue number by convention (fix/3313-...), which is
    // enough for a PR that was already open when transitive linkage shipped.
    // Once its pull_request event fires the link is written and this fallback
    // stops being needed.
    const refs = refFromBranch(check.branch, delivery.repoFullName, delivery.origin);
    const resolved = (await resolveTickets(refs)).slice(0, MAX_TRANSITIVE_TICKETS);
    if (resolved.length) {
      const first = check.prNumbers[0];
      linked = await asLinkedIssues(
        resolved.map((t) => t.issue_id),
        first === undefined ? '' : prUrl(adapter, delivery.origin, delivery.repoFullName, first));
    }
  }
  if (!linked.length) return [];

  const seen = new Set<string>();
  for (const li of linked) {
    if (seen.has(li.issue_id)) continue;
    seen.add(li.issue_id);

    if (check.name) {
      await logEvent({
        issue_id: li.issue_id, project_id: li.project_id, kind: 'vcs.check',
        field: check.name, to_value: check.conclusion,
        payload: {
          sha: check.sha, status: check.status, conclusion: check.conclusion,
          url: li.url, provider: delivery.provider,
        },
      });
    }

    await applyGateOutcome(delivery, li, check.sha);
  }
  return [...seen];
}

/**
 * What a gate decision may run its queries on: either the module-level pool or
 * the client inside a `tx()`. Structural, so passing `tx`'s helper needs no
 * adapter, and named so a future edit that reaches for the bare `q` in here is
 * visibly reaching outside the lock (SQ-951).
 */
type GateExec = { q: typeof q; q1: typeof q1 };

/**
 * The latest result per check at this commit.
 *
 * Takes the executor rather than reaching for the module-level `q`, because
 * the whole point of SQ-951 is that this read happens INSIDE the transaction
 * that holds the issue row. Read outside it and the decision is made from a
 * snapshot that another delivery has already invalidated.
 */
async function checksAt(exec: GateExec, issueId: string, sha: string): Promise<GateCheck[]> {
  if (!sha) return [];
  return exec.q<GateCheck>(
    `select distinct on (field) field as name, to_value as conclusion,
            payload->>'status' as status
       from squareup.events
      where issue_id = $1 and kind = 'vcs.check' and payload->>'sha' = $2
      order by field, created_at desc`,
    [issueId, sha]);
}

/**
 * Apply what the checks say about a ticket. `wait` puts it in a stage, `clear`
 * takes it out of one because a check failed and the author owes the next move.
 * See src/lib/gate-stage.ts for why those are different answers (#105).
 */
async function applyGateOutcome(delivery: NormalizedDelivery, li: LinkedIssue, sha: string) {
  await tx(async (c) => {
    // SQ-951. Everything below is decided from state read INSIDE this lock,
    // never from the `li` snapshot the caller carried in.
    //
    // Handling a check delivery is a read-decide-write, and GitHub delivers
    // `check_run` per job plus `check_suite` routinely within the same second.
    // Two deliveries for the same PR used to interleave: one saw a failing
    // security scan and moved the ticket to Waiting: Security, the other had
    // computed `success` from a read taken before that event committed, and
    // compared it against a `status_name` snapshot that still said In Progress,
    // so its write landed second and moved the ticket back. The failing check
    // stayed recorded as a `vcs.check` row while the board said unblocked, and
    // on this fleet a security finding freezes every lane.
    //
    // `for update of i` locks the ISSUE row only. Locking the join's `statuses`
    // row as well would serialise every webhook for the project against a
    // shared lookup table, which is a throughput regression rather than a fix.
    const cur = await c.q1<{ status_name: string; category: string }>(
      `select s.name as status_name, s.category
         from squareup.issues i join squareup.statuses s on s.id = i.status_id
        where i.id = $1
          for update of i`,
      [li.issue_id]);
    // The ticket was deleted between the link query and here.
    if (!cur) return;
    if (cur.category === 'done') return;

    // Re-derived under the lock, so it sees every check event committed by a
    // delivery that got here first. Whichever request takes the lock LAST sees
    // the complete set, and `gateOutcome` is a pure function over that set in
    // which a failure wins, so the final state is correct whatever the arrival
    // order was.
    const outcome = gateOutcome(await checksAt(c, li.issue_id, sha));
    if (outcome.kind === 'none') return;

    if (outcome.kind === 'clear') {
      // Only ever move a ticket OUT of a Waiting stage. If it is somewhere
      // else, a person or an agent has already moved it on, and a redelivered
      // webhook for the same failed commit must not drag it back. This is also
      // what makes the failed case idempotent: after the first move the ticket
      // is no longer in a Waiting stage, so a repeat delivery is a no-op.
      //
      // Compared against `cur`, not `li`: the guard is only idempotent if it
      // reads the status the row has NOW.
      if (!isWaitingStage(cur.status_name)) return;
      await moveTicket(c, delivery, li, cur.status_name, STAGE_WORKING, sha, {
        gate: outcome.gate, check: outcome.check, conclusion: outcome.conclusion,
        why: `${outcome.check} reported ${outcome.conclusion || 'no result'}, so the next move is the author's`,
      });
      return;
    }

    if (cur.status_name === outcome.stage) return;
    await moveTicket(c, delivery, li, cur.status_name, outcome.stage, sha,
      { gate: outcome.stage, why: outcome.because });
  });
}

/** Move a ticket to a status by name, recording why. */
async function moveTicket(
  exec: GateExec, delivery: NormalizedDelivery, li: LinkedIssue,
  fromStatus: string, stageName: string, sha: string, why: Record<string, unknown>,
) {
  const target = await exec.q1<{ id: string }>(
    `select id from squareup.statuses where project_id = $1 and lower(name) = lower($2)`,
    [li.project_id, stageName]);
  if (!target) {
    // The project has not been given the Waiting stages yet (backfill pending),
    // or has no status by this name at all.
    logger.warn('webhook.stage_missing',
      `project ${li.project_id} has no status "${stageName}", leaving ticket in place`,
      { project_id: li.project_id, stage: stageName });
    return;
  }
  await exec.q(
    `update squareup.issues set status_id = $2, updated_at = now() where id = $1`,
    [li.issue_id, target.id]);
  // On the transaction too, so the row and the record of why it moved commit
  // together. A transition event for a move that rolled back would be a lie.
  // `from_value` is the status read under the lock, not the caller's snapshot.
  await logEvent({
    issue_id: li.issue_id, project_id: li.project_id, kind: 'issue.transitioned',
    field: 'status', from_value: fromStatus, to_value: stageName,
    payload: { by: `${delivery.provider}-webhook`, url: li.url, sha, ...why },
  }, exec);
}
