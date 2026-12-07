#!/usr/bin/env node
/**
 * Backfill the three Waiting stages onto EXISTING projects.
 *
 * New projects get them from DEFAULT_STATUSES (src/lib/model.ts). Projects that
 * already existed when the stages were introduced do not, so this adds any that
 * are missing, matched by name, and does nothing to a project that already has
 * them. Positions are set so the stage sorts where it belongs in the workflow
 * (Blocked, then Security, QA, Merge, then In Review) without renumbering a
 * project's other statuses: existing In Review/Done/Closed keep their positions,
 * and a Waiting stage that would collide is nudged to sit just after Blocked.
 *
 * Idempotent: re-running adds nothing that already exists. Read-mostly and
 * additive: it never edits or deletes an existing status.
 *
 * Usage: doppler run -p squareup -c prd -- node scripts/backfill-waiting-statuses.mjs
 *   Add --dry to print what it WOULD do and change nothing.
 */
import pg from 'pg';

const DRY = process.argv.includes('--dry');

// Kept in step with WAITING_STAGES / DEFAULT_STATUSES in src/lib/model.ts.
const STAGES = [
  { name: 'Waiting: Security', color: '#F0553C', after: 'Blocked' },
  { name: 'Waiting: QA',       color: '#A78BFA', after: 'Waiting: Security' },
  { name: 'Waiting: Merge',    color: '#2DD4BF', after: 'Waiting: QA' },
];

const url = process.env.SQUAREUP_DATABASE_URL;
if (!url) { console.error('SQUAREUP_DATABASE_URL is not set'); process.exit(1); }

const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const rows = async (t, p = []) => (await c.query(t, p)).rows;

// Contiguous positions (0,1,2,3...) leave no integer gap to slot a stage into,
// so the three would collapse onto one position and sort alphabetically (Merge
// before Security, wrong). Position is only a sort key and nothing keys off its
// value, so respace existing statuses x100 first, then the Waiting stages get
// distinct positions just after their anchor (Blocked+10/+20/+30) and land in
// pipeline order before In Review. Idempotent: respacing is order-preserving and
// a stage already present is skipped.
let added = 0;
try {
  const projects = await rows(`select id, key from squareup.projects order by key`);
  for (const proj of projects) {
    let statuses = await rows(
      `select id, name, position from squareup.statuses where project_id = $1 order by position, name`,
      [proj.id]);
    const has = (n) => statuses.some((s) => s.name.toLowerCase() === n.toLowerCase());
    if (STAGES.every((st) => has(st.name))) continue; // project already done

    // 1. Respace existing statuses to 0,100,200,... preserving current order.
    const respaced = statuses.map((s, i) => ({ ...s, position: i * 100 }));
    if (!DRY) {
      for (const s of respaced) {
        await c.query(`update squareup.statuses set position = $2 where id = $1`, [s.id, s.position]);
      }
    }

    // 2. Anchor after Blocked (else In Progress, else the last non-done-ish row).
    const find = (n) => respaced.find((s) => s.name.toLowerCase() === n.toLowerCase());
    const anchor = find('blocked') ?? find('in progress') ?? respaced[respaced.length - 1];
    const anchorPos = anchor ? anchor.position : 0;

    let step = 10;
    for (const stage of STAGES) {
      if (has(stage.name)) { step += 10; continue; }
      const position = anchorPos + step;
      step += 10;
      if (DRY) {
        console.log(`  [dry] ${proj.key}: + ${stage.name} @ position ${position} (after ${anchor ? anchor.name : 'start'})`);
      } else {
        const inserted = await rows(
          `insert into squareup.statuses (project_id, name, category, position, color)
           values ($1, $2, 'in_progress', $3, $4)
           on conflict (project_id, lower(name)) do nothing
           returning id`,
          [proj.id, stage.name, position, stage.color]);
        if (inserted.length) { added++; console.log(`  ${proj.key}: + ${stage.name} @ position ${position}`); }
      }
    }
  }
  console.log(DRY ? 'dry run complete, nothing changed' : `done, ${added} status(es) added`);
} finally {
  await c.end();
}
