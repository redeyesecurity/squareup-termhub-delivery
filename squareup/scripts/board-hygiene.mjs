#!/usr/bin/env node
/**
 * Say out loud when the board has stopped moving for a reason nobody can see (#110).
 *
 * On 2026-08-28 four pull requests sat green, mergeable and unmerged for hours,
 * two of them since the previous day, while their tickets read "In Review" and
 * the sprint reported 42 percent. Nothing was broken and nobody was blocked.
 * The board simply had no way to say "these are finished, somebody press the
 * button", because a ticket under review and a ticket nobody has looked at
 * since yesterday render identically.
 *
 * Perspective now shows both conditions, which fixes the board. This fixes the
 * NOTICING: a page only helps somebody already looking at it, and for three
 * hours nobody was. One line in #main is the push that was missing.
 *
 * REPORT ONLY BY DEFAULT, and that is a deliberate line rather than caution.
 *   - It never merges. Whether a change should land is the judgement the review
 *     status exists to hold open. The failure was that nobody was told.
 *   - It does not close left-behind tickets on a schedule either. The webhook
 *     already closes a ticket on the merge EVENT, which is tied to that one pull
 *     request landing at that moment. Sweeping historical links is a different
 *     risk: some were attached by the old linker that linked every key a PR
 *     merely MENTIONED, the defect #82 fixed. SQ-232 carries merged links to
 *     #78 and #82, neither of which implements it, and closing it off either
 *     would be wrong. `--apply` performs the reconcile deliberately, for a
 *     person who has read the list.
 *
 *   doppler run -p squareup -c prd -- node scripts/board-hygiene.mjs [--apply] [--quiet]
 */
import pg from 'pg';
import { prVerdict } from '../src/lib/board-hygiene.ts';
import { RETRO_WINDOW_DAYS, retroGapVerdict } from '../src/lib/sprint-retro.ts';
import { check as backupFreshness } from './lib/backup-freshness.mjs';
import { lastLine, MAIN_ROOM, OPS_ROOM, report as post } from './lib/report.mjs';

const args = new Set(process.argv.slice(2));
const APPLY = args.has('--apply');
const QUIET = args.has('--quiet');
const REPORTER_KEY = 'SQUAREUP_KEY_SQUAREUP_COPPER_15';

const url = process.env.SQUAREUP_DATABASE_URL;
if (!url) { console.error('SQUAREUP_DATABASE_URL is not set'); process.exit(1); }

const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();

/**
 * The same facts the Perspective panel gathers. Kept as one query so the report
 * and the page cannot disagree about what is sitting, and the DECISION is
 * prVerdict either way.
 */
const { rows } = await c.query(`
  select i.key, i.title, s.name as status_name,
         coalesce(cl.state, 'unknown') as link,
         (s.category = 'done') as ticket_done,
         (select (e.payload->>'mergeable')::boolean
            from squareup.events e
           where e.issue_id = i.id and e.kind = 'vcs.pr_state'
             and e.to_value = cl.url and e.payload ? 'mergeable'
           order by e.created_at desc limit 1) as mergeable,
         coalesce((
           select case
                    when bool_or(x.conclusion is null) then 'pending'
                    when bool_or(lower(x.conclusion) not in ('success','neutral','skipped')) then 'failing'
                    else 'passing'
                  end
             from (
               select distinct on (e.field) e.field, e.to_value as conclusion
                 from squareup.events e
                where e.issue_id = i.id and e.kind = 'vcs.check'
                  and e.payload->>'sha' = (
                    select e2.payload->>'sha' from squareup.events e2
                     where e2.issue_id = i.id and e2.kind = 'vcs.check'
                     order by e2.created_at desc limit 1)
                order by e.field, e.created_at desc
             ) x
         ), 'unknown') as checks,
         extract(epoch from (now() - greatest(
           i.updated_at,
           coalesce((select max(e.created_at) from squareup.events e where e.issue_id = i.id), i.updated_at)
         ))) / 3600 as hours_idle,
         exists (
           select 1 from squareup.code_links o
            where o.issue_id = i.id and o.kind = 'pr' and o.id <> cl.id
              and coalesce(o.state, 'unknown') = 'open') as has_other_open_pr,
         cl.url, i.id as issue_id, i.project_id
    from squareup.code_links cl
    join squareup.issues i on i.id = cl.issue_id
    join squareup.statuses s on s.id = i.status_id
   where cl.kind = 'pr'
   order by i.key`);

const found = { merge_ready: [], merged_not_done: [], conflicting: [] };
const seen = new Set();
for (const r of rows) {
  const v = prVerdict({
    link: r.link, ticketDone: r.ticket_done, mergeable: r.mergeable,
    checks: r.checks, hoursIdle: Number(r.hours_idle) || 0,
    hasOtherOpenPr: r.has_other_open_pr,
  });
  if (v.kind === 'none') continue;
  const dedupe = `${r.key}:${v.kind}`;
  if (seen.has(dedupe)) continue;
  seen.add(dedupe);
  found[v.kind].push({ ...r, detail: v.detail });
}

for (const [kind, list] of Object.entries(found)) {
  if (!list.length) continue;
  console.log(`${kind}: ${list.length}`);
  for (const r of list) console.log(`  ${r.key}  ${r.detail}  ${r.url}`);
}

/**
 * Sprints closed without a retro (#124).
 *
 * A nudge and never a gate. Blocking sprint completion until somebody writes a
 * retro gets the sprint closed at 11pm with the word "n/a" in the box, which
 * destroys the record rather than creating one. Saying it out loud once an hour
 * is the push that was missing, exactly as it was for the four pull requests
 * that sat green and unmerged.
 *
 * The window is bounded in SQL as well as in the verdict so the query stays
 * small; the DECISION, including the grace period and the empty-sprint case, is
 * retroGapVerdict, which has no imports and is asserted in
 * scripts/sprint-retro-check.mjs.
 */
const sprintRows = (await c.query(`
  select sp.name as sprint, p.key as project,
         extract(epoch from (now() - sp.completed_at)) / 3600 as hours_since,
         (sp.retro is not null and btrim(sp.retro) <> '') as written,
         coalesce((sp.retro_stats->'total'->>'items')::int,
                  (select count(*) from squareup.issues i where i.sprint_id = sp.id)) as items
    from squareup.sprints sp
    join squareup.projects p on p.id = sp.project_id
   where sp.state = 'completed'
     and sp.completed_at is not null
     and sp.completed_at > now() - ($1::int * interval '1 day')
   order by sp.completed_at desc`, [RETRO_WINDOW_DAYS])).rows;

const retroGaps = [];
for (const r of sprintRows) {
  const v = retroGapVerdict({
    sprint: r.sprint, project: r.project,
    hoursSinceCompleted: Number(r.hours_since) || 0,
    written: r.written, items: Number(r.items) || 0,
  });
  if (v.kind !== 'none') retroGaps.push({ ...r, detail: v.detail });
}
if (retroGaps.length) {
  console.log(`retro_missing: ${retroGaps.length}`);
  for (const r of retroGaps) console.log(`  ${r.project} ${r.sprint}  ${r.detail}`);
}

let closed = 0;
if (APPLY && found.merged_not_done.length) {
  for (const r of found.merged_not_done) {
    const done = await c.query(
      `select id, name from squareup.statuses where project_id = $1 and category = 'done' order by position limit 1`,
      [r.project_id]);
    if (!done.rows.length) continue;
    await c.query('begin');
    await c.query(
      `update squareup.issues set status_id = $2, resolved_at = coalesce(resolved_at, now()),
              claim_actor_id = null, claim_at = null, claim_expires_at = null
        where id = $1`, [r.issue_id, done.rows[0].id]);
    await c.query(
      `insert into squareup.events (issue_id, project_id, kind, field, to_value, payload)
       values ($1,$2,'issue.transitioned','status',$3,
               jsonb_build_object('by','board-hygiene','why','linked PR merged, ticket never closed','url',$4::text))`,
      [r.issue_id, r.project_id, done.rows[0].name, r.url]);
    await c.query('commit');
    closed++;
    console.log(`  closed ${r.key}`);
  }
}

const total = found.merge_ready.length + found.merged_not_done.length + found.conflicting.length + retroGaps.length;
if (total && !QUIET) {
  const bits = [];
  if (found.merge_ready.length) bits.push(`${found.merge_ready.length} ready to merge (${found.merge_ready.map((r) => r.key).slice(0, 5).join(', ')})`);
  if (found.merged_not_done.length) bits.push(`${found.merged_not_done.length} merged but still open (${found.merged_not_done.map((r) => r.key).slice(0, 5).join(', ')})`);
  if (found.conflicting.length) bits.push(`${found.conflicting.length} needing a rebase`);
  if (retroGaps.length) bits.push(`${retroGaps.length} closed with no retro (${retroGaps.map((r) => `${r.project} ${r.sprint}`).slice(0, 3).join(', ')})`);
  const text = `board hygiene: ${bits.join('; ')}. Details on /perspective.${closed ? ` Closed ${closed}.` : ''}`;
  const key = process.env[REPORTER_KEY];
  if (!key) console.error(`[board-hygiene] ${REPORTER_KEY} not set, not posting`);
  else {
    // Every run to #ops: that room is the record, and the hourly line is what
    // makes the trend readable by a person who goes looking.
    await post(key, OPS_ROOM, text);

    // #main only when the FINDING CHANGED (#244). The same list went out every
    // hour for two days, and 116 of the last 120 messages in #main were this
    // line and the backup one. A report repeated until it is wallpaper is a
    // report that has stopped working.
    //
    // Compared on everything before "Details on", so a changed count or a
    // changed key is a change, and the "Closed N" tail is not: that tail differs
    // between an --apply run and a report run over the identical board.
    const shape = (line) => String(line).split('. Details on')[0];
    const prev = await lastLine(key, OPS_ROOM, 'board hygiene:');
    if (prev === null || shape(prev) !== shape(text)) {
      await post(key, MAIN_ROOM, `${text} (hourly detail is in #ops)`);
    }
  }
  console.log(`\n${text}`);
} else if (!total) {
  console.log('\nnothing sitting: no merge-ready, left-behind or conflicting pull requests, and every recent sprint has its retro');
}

// THE HALF THAT MAKES MOVING THE ROUTINE LINES SAFE (#244).
//
// A job that stops running produces no change, so "post only on change" would
// let a dead backup say nothing forever. Somebody else has to notice the
// absence, and this job is somebody else: it runs hourly, on its own workflow,
// and it reads the age of the newest artefact in the bucket rather than
// believing a chat line.
//
// It goes to #main, always, because it only speaks when something is wrong, and
// it is exactly the line the ops room was making invisible.
{
  const key = process.env[REPORTER_KEY];
  const line = await backupFreshness();
  if (line) {
    console.error(`\n${line}`);
    if (key) await post(key, MAIN_ROOM, line);
  } else {
    console.log('backup freshness: an hourly artefact exists within the window');
  }
}

await c.end();
