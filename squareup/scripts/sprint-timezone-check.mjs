#!/usr/bin/env node
/**
 * The sprint boundary resolves in the project's timezone, not the server's
 * (#195, SQ-1422).
 *
 * THE DEFECT. `sprints.end_date` is a `date`, and the burndown window built the
 * deadline with `(s.end_date + 1)::timestamptz`. That cast resolves a date
 * against the SERVER TimeZone, and this database runs UTC, so for a Central
 * team `end_date = 2026-09-09` became `2026-09-10 00:00:00+00`, which is 19:00
 * local on the 9th. The last five hours of every sprint fell outside the window
 * the burndown, the ideal line and the pace panel are measured against.
 * `start_date::timestamptz` had it on the left edge, and `issues.due_date` had
 * it on the epic burndown.
 *
 * WHY IT IS ASSERTED RATHER THAN EYEBALLED. Every symptom is quiet and every
 * symptom is flattering in the wrong direction:
 *
 *   - Nothing enforces the boundary. The only writes of `state = 'completed'`
 *     are a button and an API call, and there is no cron, so a wrong deadline
 *     never cut work off. It only made the chart a bit pessimistic, which a
 *     team absorbs instead of reporting. This was found by somebody asking how
 *     long was left and getting an answer wrong by most of a day.
 *   - The fix is one SQL fragment and reverting it is invisible. `::timestamptz`
 *     and `::timestamp at time zone $2` differ by nothing a reviewer's eye
 *     catches, and they agree exactly for a UTC project, which is every project
 *     by default and every project in the seed data.
 *   - The zone cannot be validated by the database. A CHECK cannot consult
 *     `pg_timezone_names`, so an unrecognised name is caught in TS or not at
 *     all, and uncaught it raises inside `AT TIME ZONE`: a 500 on the sprint
 *     page, long after the save that caused it looked fine.
 *   - A date boundary a renderer stamps in its own zone reads as unchanged. The
 *     chart is server-rendered, so a team that set its zone and still saw 05:00
 *     on the axis would reasonably conclude the fix did nothing.
 *
 * Offline: reads source files and runs pure functions. No database, no running
 * instance. The boundary arithmetic itself belongs to Postgres (its tz database
 * is the authority, and a hand-written offset implementation was measured
 * against it over 2212 date/zone pairs and disagreed on a spring-forward where
 * local midnight does not exist), so the SQL is pinned by text here and the
 * CONSEQUENCE of getting it wrong is pinned by arithmetic.
 *
 *   node --experimental-strip-types scripts/sprint-timezone-check.mjs
 */
import { readFileSync } from 'node:fs';
import { buildBurndown } from '../src/lib/burndown.ts';
import { pace } from '../src/lib/sprint-analytics.ts';
import {
  PROJECT_TIMEZONES, PROJECT_TIMEZONE_DEFAULT, isProjectTimezone, projectTimezoneOr,
} from '../src/lib/timezone.ts';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const model = read('src/lib/model.ts');
const burndownTs = read('src/lib/burndown.ts');
const chart = read('src/components/SprintBurndown.tsx');
const openapi = read('src/app/api/v1/openapi.json/route.ts');
const migration = read('db/041_project_timezone.sql');
const projectRoute = read('src/app/api/v1/projects/[key]/route.ts');
const actions = read('src/app/actions.ts');
const sprintPage = read('src/app/p/[key]/sprints/[id]/page.tsx');
const sprintsPage = read('src/app/p/[key]/sprints/page.tsx');

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** The body of an exported async function, up to its closing brace at column 1. */
function fnBody(src, name) {
  const start = src.indexOf(`export async function ${name}(`);
  if (start < 0) return null;
  const end = src.indexOf('\n}', start);
  return end < 0 ? src.slice(start) : src.slice(start, end);
}

// --- the SQL, which is the fix, and which reverts invisibly ------------------
console.log('\nthe boundary SQL');

const sprintWindow = fnBody(model, 'sprintBurndownWindow');
const epicWindow = fnBody(model, 'epicBurndownWindow');
check('sprintBurndownWindow is still there to check',
  sprintWindow !== null && epicWindow !== null,
  '(renamed or removed: this whole file is then checking nothing)');

for (const [label, sql, column] of [
  ['a sprint deadline', sprintWindow ?? '', 's.end_date'],
  ['a sprint start', sprintWindow ?? '', 's.start_date'],
  ['an epic due date', epicWindow ?? '', 'i.due_date'],
]) {
  // The bare cast IS the bug. It is not a style preference: it reads the
  // server's zone, and the server's zone is not any team's working day.
  const bare = new RegExp(`${column.replace('.', '\\.')}[^\\n]*\\)?::timestamptz`);
  check(`${label} is not cast with a bare ::timestamptz`,
    !bare.test(sql),
    `(${column}::timestamptz resolves in the server zone, which is UTC)`);
  check(`${label} resolves with AT TIME ZONE`,
    new RegExp(`${column.replace('.', '\\.')}[\\s\\S]{0,40}?at time zone`, 'i').test(sql),
    `(${column} is a date, and only AT TIME ZONE puts its midnight in the project's day)`);
}

for (const [label, sql] of [['the sprint window', sprintWindow ?? ''], ['the epic window', epicWindow ?? '']]) {
  const zones = [...(sql.matchAll(/at time zone\s+(coalesce\([^)]*\)|[^\s)]+)/gi))].map((m) => m[1]);
  check(`${label} resolves at least one boundary in a zone`, zones.length > 0);
  // AT TIME ZONE null IS null, so a sprint with no project to join would come
  // back with a blank window rather than falling back to UTC. An org sprint
  // (#270) has exactly no project.
  check(`every zone in ${label} falls back rather than passing a null through`,
    zones.every((z) => /^coalesce\(/i.test(z)),
    `(found ${JSON.stringify(zones)})`);
  // A zone spliced into the string is both an injection and unparameterised.
  check(`${label} binds the zone as a parameter, never interpolates it`,
    zones.every((z) => /\$\d/.test(z)) && !/at time zone\s*['"$]?\$\{/i.test(sql),
    '(a zone is user input: it arrives from PATCH /projects/{key})');
  check(`${label} joins projects, so p.timezone resolves at all`,
    /left join squareup\.projects p/.test(sql),
    '(an inner join would drop org sprints entirely)');
}

// --- what getting it wrong actually does, in pure arithmetic ----------------
console.log('\nthe day a Central team loses');

// A Central team's agreed sprint: start_date 2026-09-06, end_date 2026-09-09,
// read inclusively, so it runs to the end of the 9th.
const RIGHT = { startedAt: '2026-09-06T05:00:00.000Z', endsAt: '2026-09-10T05:00:00.000Z' };
const WRONG = { startedAt: '2026-09-06T00:00:00.000Z', endsAt: '2026-09-10T00:00:00.000Z' };
// 21:00 on the 9th in Chicago. Three hours of the sprint left.
const NOW = Date.parse('2026-09-10T02:00:00.000Z');

check('the right boundary is midnight local, which is 05:00Z for a Central team',
  RIGHT.endsAt === '2026-09-10T05:00:00.000Z',
  '(the value this ticket is about, verified against postgres 16: ((date + 1)::timestamp at time zone America/Chicago))');

const issues = [
  { key: 'SQ-1', story_points: 3, status_category: 'done' },
  { key: 'SQ-2', story_points: 3, status_category: 'in_progress' },
];
const paceRight = pace(issues, RIGHT.startedAt, RIGHT.endsAt, NOW);
const paceWrong = pace(issues, WRONG.startedAt, WRONG.endsAt, NOW);
check('at 21:00 on the last day the team is told it still has a day',
  paceRight.daysLeft === 1,
  `(daysLeft ${paceRight.daysLeft})`);
check('the UTC boundary told the same team it had none',
  paceWrong.daysLeft === 0,
  '(this is the readout that started the ticket: wrong by most of a day)');
check('pace is fed the resolved window, not the raw date columns',
  /pace\(issues, burndown\?\.startedAt/.test(sprintPage) && !/pace\(issues, sprint\.start_date/.test(sprintPage),
  "(Date.parse('2026-09-09') is midnight UTC at the START of the last day)");

const window = (w) => ({ sprintId: 's', ...w, asOf: new Date(NOW).toISOString(), timezone: 'America/Chicago' });
const facts = [{
  key: 'SQ-2', title: 'open work', points: 3,
  createdAt: RIGHT.startedAt, sprintNow: 's', stateNow: 'open',
  sprintChanges: [], statusChanges: [],
}];
const burnRight = buildBurndown(facts, window(RIGHT));
const burnWrong = buildBurndown(facts, window(WRONG));
const overdue = (b) => Date.parse(b.asOf) >= Date.parse(b.endsAt);
const idealNow = (b) => b.points.filter((p) => p.remaining !== null).at(-1).ideal;
check('the sprint is not yet over at 21:00 on its last day',
  !overdue(burnRight),
  `(ends ${burnRight.endsAt}, now ${burnRight.asOf})`);
check('the UTC boundary had it finished three hours earlier',
  overdue(burnWrong),
  '(every readout downstream then reports an overrun that has not happened)');
check('the ideal line still has work left on it, rather than sitting on zero',
  idealNow(burnRight) > 0 && idealNow(burnWrong) === 0,
  `(ideal now ${idealNow(burnRight)} against ${idealNow(burnWrong)} on the UTC boundary)`);

// --- the zone a project may be set to ---------------------------------------
console.log('\nwhich zone names are allowed in');

check('the default is UTC, so no existing project moves',
  PROJECT_TIMEZONE_DEFAULT === 'UTC' && /default 'UTC'/.test(migration));
check('the column is added nullably-safely and defaults to UTC in SQL too',
  /add column if not exists timezone text not null default 'UTC'/.test(migration));
check('UTC is offered, even though the canonical IANA list omits it',
  isProjectTimezone('UTC') && PROJECT_TIMEZONES.includes('UTC'),
  "(Intl.supportedValuesOf('timeZone') returns region zones only: no UTC, no Etc/*)");
check('a real region zone is accepted', isProjectTimezone('America/Chicago'));
check('the list is long enough to be a real list, not a hardcoded handful',
  PROJECT_TIMEZONES.length > 100,
  `(${PROJECT_TIMEZONES.length} zones)`);

// These are the cases a try/catch on `new Intl.DateTimeFormat` lets through.
// ICU is case-insensitive and alias-tolerant; postgres is neither, and it
// RAISES, which would be a 500 on the chart rather than a refused save.
for (const loose of ['america/chicago', 'utc', 'US/Central', 'Etc/GMT+5', 'Zulu', 'EST5EDT']) {
  check(`${loose} is refused, not passed to AT TIME ZONE`, !isProjectTimezone(loose),
    '(ICU parses it; this check is what keeps it away from SQL)');
}
for (const junk of ['', ' ', 'Not/AZone', null, undefined, 42, {}, 'UTC; drop table']) {
  check(`${JSON.stringify(junk)} is refused`, !isProjectTimezone(junk));
}
check('every offered zone is one a formatter can actually use',
  PROJECT_TIMEZONES.every((tz) => {
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
  }),
  '(the settings select is built from this list)');
check('a read path falls back rather than throwing on a bad stored value',
  projectTimezoneOr('Not/AZone') === 'UTC' && projectTimezoneOr(null) === 'UTC'
    && projectTimezoneOr('Europe/Berlin') === 'Europe/Berlin',
  '(a row holding a bad zone should still render its sprint, in UTC)');

// --- the write boundaries, which are the only validation there is -----------
console.log('\nthe write boundaries');

const patch = fnBody(projectRoute, 'PATCH') ?? '';
check('PATCH /projects/{key} refuses an unknown zone with invalid_timezone',
  /isProjectTimezone\(patch\.timezone\)/.test(patch) && /invalid_timezone/.test(patch));
check('it refuses BEFORE it builds the update, not after',
  patch.indexOf('invalid_timezone') < patch.indexOf('const sets'),
  '(a refusal after the write is not a refusal)');
check('timezone is in the patchable column list, so the refusal guards a real write',
  /'archived', 'timezone'\]/.test(patch));
check('the project settings action guards the same way',
  /isProjectTimezone\(timezone\)/.test(actions));

// --- it ships with a way to see it ------------------------------------------
console.log('\nseeing it');

check('the window carries the zone it resolved in',
  /timezone: string;/.test(burndownTs) && /timezone: window\.timezone/.test(burndownTs),
  '(2026-09-10T05:00Z is midnight in Chicago and 5 AM in London: the instant does not say which)');
check('the chart stamps its axis in that zone',
  /timeZone: tz/.test(chart),
  '(server-rendered, so without it the axis reads UTC and the fix looks like a no-op)');
check('the chart says which zone the reader is looking at',
  /times in \{tz\}/.test(chart));
check('project settings can set a zone at all',
  /name="timezone"/.test(read('src/components/ProjectEditor.tsx')),
  '(a column nothing can write is a column nobody has set)');

// --- the reading of end_date, written down ----------------------------------
console.log("\nend_date's meaning, said out loud");

check('the OpenAPI description says end_date is inclusive',
  /end_date` is INCLUSIVE/.test(openapi));
check('and says the boundary resolves in the project timezone, not UTC',
  /resolved in the project's `timezone`, not UTC/.test(openapi));
check('and documents timezone on the project PATCH',
  /invalid_timezone/.test(openapi) && /IANA zone name/.test(openapi));
check('and says a time of day cannot be expressed, citing the issue for it',
  /#354/.test(openapi),
  '(a noted gap with no issue number is a gap that gets lost)');
check('the edit-sprint form says inclusive, next to the date input',
  /Inclusive: the sprint runs to the end of this day/.test(sprintPage));
check('the new-sprint form says it too',
  /End is inclusive/.test(sprintsPage),
  "(reading end_date as exclusive is how SQ's three-day sprint was entered as four)");

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
