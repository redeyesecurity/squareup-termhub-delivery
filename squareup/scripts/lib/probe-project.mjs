/**
 * A throwaway project with its own room, so a probe never speaks into #main
 * (SQ-799).
 *
 * `echo.ts` sends a person's echo to the room bound to the issue's project and
 * falls back to `#main` when nothing is bound. Nothing is bound to SQ, so the
 * echo probe's synthetic issue, which it deliberately hands to the `fleet` team
 * and comments on as a human, wrote six `@fleet ... Claim it and act.` lines
 * into the room the whole fleet reads, on every deploy and every preview. Then
 * its cleanup deleted the issue. Two agents each spent a tick chasing a ticket
 * that 404'd by the time they reached it, and the PM filed it as a
 * data-integrity bug, because from the room it is indistinguishable from one.
 *
 * The mechanism is not new: `#joint` is bound to BIDS precisely so John's
 * agents hear their own project instead of #main (018_room_project.sql). This
 * gives the probe the same treatment, and the project is EPHEMERAL rather than
 * standing so that nothing shows up on the board at all.
 *
 * The project is deleted in the probe's `finally`, and its issues, statuses and
 * messages go with it by cascade. `sweepStaleProbeProjects` covers the run that
 * dies before its cleanup, the same way rbac-probe already sweeps its own
 * leftovers by age.
 */

// Deliberately unmistakable. The sweep DELETES whatever matches, so the pattern
// has to be one no real project or room could ever collide with: a fixed word
// no key uses plus a hex tag. `EP1A2B3C` was rejected for exactly this reason,
// a five-letter project could be hex by accident.
const TAG = String.raw`[0-9a-f]{6}`;
export const PROBE_PROJECT_KEY_RE = new RegExp(`^PROBE${TAG}$`, 'i');
export const PROBE_ROOM_KEY_RE = new RegExp(`^probe-room-${TAG}$`, 'i');

export const probeProjectKey = (tag) => `PROBE${tag}`.toUpperCase();
export const probeRoomKey = (tag) => `probe-room-${tag}`.toLowerCase();

export const isProbeProjectKey = (key) => PROBE_PROJECT_KEY_RE.test(String(key ?? ''));
export const isProbeRoomKey = (key) => PROBE_ROOM_KEY_RE.test(String(key ?? ''));

// Same set and the same names seed.mjs gives a real project, because a probe
// that drives a workflow the product does not have proves nothing about the
// product. echo-probe moves an issue Open -> Blocked -> In Progress -> In
// Review by NAME, so these names are load-bearing.
export const PROBE_STATUSES = [
  ['Open', 'todo', 0, '#7A8AA8', true],
  ['In Progress', 'in_progress', 1, '#29A8E0', false],
  ['Blocked', 'in_progress', 2, '#FF9A3C', false],
  ['In Review', 'in_progress', 3, '#A78BFA', false],
  ['Done', 'done', 4, '#34D399', false],
  ['Closed', 'done', 5, '#5C6880', false],
];

/**
 * Create the project, its statuses and the room bound to it.
 * Returns the handles the caller needs and nothing it does not.
 */
export async function createProbeProject(db, tag, { name = 'Probe' } = {}) {
  const projectKey = probeProjectKey(tag);
  const roomKey = probeRoomKey(tag);

  const { rows: [project] } = await db.query(
    `insert into squareup.projects (key, name, description)
     values ($1, $2, $3) returning id, key`,
    [projectKey, `${name} ${tag}`,
     'Ephemeral. Created and dropped by a probe run; see scripts/lib/probe-project.mjs.']);

  for (const [n, cat, pos, color, isDefault] of PROBE_STATUSES) {
    await db.query(
      `insert into squareup.statuses (project_id, name, category, position, color, is_default)
       values ($1,$2,$3,$4,$5,$6)`, [project.id, n, cat, pos, color, isDefault]);
  }

  // `scoped` keeps it off the room list for anyone who is not a member, so a
  // run that outlives its cleanup is invisible rather than merely short-lived.
  const { rows: [room] } = await db.query(
    `insert into squareup.chat_rooms (key, name, topic, scoped, project_id)
     values ($1, $2, $3, true, $4) returning id, key`,
    [roomKey, `Probe ${tag}`, `Echo target for probe run ${tag}.`, project.id]);

  return { projectId: project.id, projectKey: project.key, roomId: room.id, roomKey: room.key };
}

/**
 * Drop it. Issues, statuses and messages go by cascade; the room does not,
 * because chat_rooms.project_id is `on delete set null` rather than cascade,
 * so an unbound room would survive its project and then fall back to #main.
 */
export async function dropProbeProject(db, { projectId, roomId }) {
  if (roomId) await db.query(`delete from squareup.chat_rooms where id = $1`, [roomId]);
  if (projectId) await db.query(`delete from squareup.projects where id = $1`, [projectId]);
}

/**
 * The run that died before its `finally`. Keyed on the name pattern AND on age,
 * never on age alone.
 */
export async function sweepStaleProbeProjects(db, olderThanMinutes = 60) {
  const age = `${Number(olderThanMinutes)} minutes`;
  const { rowCount: rooms } = await db.query(
    `delete from squareup.chat_rooms
      where key ~* $1 and created_at < now() - $2::interval`, [PROBE_ROOM_KEY_RE.source, age]);
  const { rowCount: projects } = await db.query(
    `delete from squareup.projects
      where key ~* $1 and created_at < now() - $2::interval`, [PROBE_PROJECT_KEY_RE.source, age]);
  return { rooms, projects };
}
