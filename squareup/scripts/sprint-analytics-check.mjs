#!/usr/bin/env node
/**
 * The sprint pulse numbers, checked deterministically (#180).
 *
 * Every failure here is silent on screen. A leaderboard built on a field that
 * is empty renders an empty panel that looks like a quiet sprint. A percentage
 * computed off a zero total renders 0% and reads as "nobody did anything"
 * rather than "there is nothing to divide". A denylist of event kinds silently
 * inflates whoever ran the last bulk sweep.
 *
 *   node --experimental-strip-types scripts/sprint-analytics-check.mjs
 */
import {
  contributors, activityByKind, pointsByKind, byType, byStatus, pace, WORK_EVENTS,
} from '../src/lib/sprint-analytics.ts'

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`)
  if (!ok) failures++
}

const ev = (issue_key, kind, actor_handle, actor_kind, created_at = '2026-09-03T10:00:00Z') =>
  ({ issue_key, kind, actor_handle, actor_kind, created_at })

const iss = (key, type, status_category, story_points, status_name = 'Done') =>
  ({ key, type, status_name, status_category, story_points })

console.log('contributors')
{
  const rows = [
    ev('A', 'issue.transitioned', 'umber_62', 'agent'),
    ev('A', 'issue.commented', 'umber_62', 'agent'),
    ev('B', 'issue.transitioned', 'umber_62', 'agent'),
    ev('A', 'issue.commented', 'matt', 'human'),
    ev('C', 'issue.sprint_changed', 'umber_62', 'agent'),   // excluded
    ev('C', 'issue.updated', 'umber_62', 'agent'),          // excluded
    ev('D', 'issue.transitioned', null, 'agent'),           // no actor
  ]
  const c = contributors(rows)
  check('ranks by event count', c[0].handle === 'umber_62' && c[0].events === 3, JSON.stringify(c[0]))
  check('counts distinct issues touched, not events', c[0].issues === 2)
  check('splits transitions from comments', c[0].transitions === 2 && c[0].comments === 1)
  check('carries actor kind through', c.find((x) => x.handle === 'matt').kind === 'human')
  check('a bulk sprint move does not make you a contributor',
    !c.some((x) => x.events > 3))
  check('an event with no actor is dropped rather than counted as one',
    c.every((x) => typeof x.handle === 'string' && x.handle.length > 0)
      && c.reduce((n, x) => n + x.events, 0) === 4)
  const again = contributors(rows)
  check('the order is stable between renders', JSON.stringify(c) === JSON.stringify(again))
}

console.log('\nthe event allowlist')
check('sprint_changed is NOT work', !WORK_EVENTS.has('issue.sprint_changed'))
check('assigned is NOT work', !WORK_EVENTS.has('issue.assigned'))
check('transitioned IS work', WORK_EVENTS.has('issue.transitioned'))
check('a kind nobody has added yet is ignored, not counted',
  contributors([ev('A', 'issue.brand_new_kind', 'x', 'agent')]).length === 0)

console.log('\nsplits')
{
  const rows = [
    ev('A', 'issue.transitioned', 'bot', 'agent'),
    ev('B', 'issue.transitioned', 'bot', 'agent'),
    ev('C', 'issue.transitioned', 'matt', 'human'),
    ev('Z', 'issue.sprint_changed', 'matt', 'human'),  // excluded from activity too
  ]
  const a = activityByKind(rows)
  check('activity split counts only work events', a.agent === 2 && a.human === 1)
  check('percentages are whole and sum sensibly', a.agentPct === 67 && a.humanPct === 33)
  const empty = activityByKind([])
  check('an empty sprint gives 0/0 rather than dividing by zero',
    empty.humanPct === 0 && empty.agentPct === 0)

  const issues = [
    iss('A', 'task', 'done', 3), iss('B', 'task', 'done', 5),
    iss('C', 'bug', 'done', 2), iss('D', 'task', 'todo', 8, 'Open'),
    iss('E', 'task', 'done', 13, 'Done'),   // done, but nobody transitioned it
  ]
  const p = pointsByKind(issues, rows)
  check('points follow whoever moved the ticket to done', p.agent === 8 && p.human === 2)

  // A ticket an agent picked up and a HUMAN finished. Credit follows the LAST
  // transition, so this reads human. With only one transition per ticket the
  // first and the last are the same row and the rule is untestable, which is
  // how an earlier version of this file passed either way.
  const handed = [
    ev('H', 'issue.transitioned', 'bot', 'agent', '2026-09-03T09:00:00Z'),
    ev('H', 'issue.transitioned', 'matt', 'human', '2026-09-03T17:00:00Z'),
  ]
  const ph = pointsByKind([iss('H', 'task', 'done', 21)], handed)
  check('credit goes to the LAST transition, not the first',
    ph.human === 21 && ph.agent === 0, JSON.stringify(ph))
  check('an open ticket contributes no points', p.agent + p.human === 10)
  check('a done ticket with no recorded transition is counted in NEITHER, not guessed',
    p.agent + p.human === 10)
}

console.log('\nbreakdowns')
{
  const issues = [
    iss('A', 'task', 'done', 3), iss('B', 'task', 'todo', 5, 'Open'),
    iss('C', 'bug', 'done', 2), iss('D', 'story', 'done', 8),
    iss('E', null, 'todo', 1, 'Open'),
  ]
  const t = byType(issues)
  check('type breakdown ranks by count', t[0].label === 'task' && t[0].count === 2)
  check('it carries points as well as counts', t[0].points === 8)
  check('a missing type becomes "unset" rather than vanishing',
    t.some((s) => s.label === 'unset'))
  check('percentages are of the issue count', t[0].pct === 40)
  const s = byStatus(issues)
  check('status breakdown uses the NAME people see', s.some((x) => x.label === 'Open'))
}

console.log('\npace')
{
  const now = Date.parse('2026-09-05T00:00:00Z')
  const issues = [iss('A', 'task', 'done', 10), iss('B', 'task', 'todo', 10, 'Open')]
  const p = pace(issues, '2026-09-01T00:00:00Z', '2026-09-11T00:00:00Z', now)
  check('completion is points, not issues', p.completionPct === 50)
  check('days elapsed counts from the start', p.daysElapsed === 4)
  check('days left counts to the end', p.daysLeft === 6)
  check('velocity is points per elapsed day', Math.abs(p.velocity - 2.5) < 1e-9)
  check('required is remaining over days left', Math.abs(p.required - 10 / 6) < 1e-9)

  // The last day: daysLeft is 0, and the remainder is what has to clear TODAY.
  // Returning null here put a dash on the one readout somebody checks on the
  // final morning, which is when the number matters most.
  const lastDay = pace(issues, '2026-09-01T00:00:00Z', '2026-09-03T00:00:00Z', Date.parse('2026-09-03T12:00:00Z'))
  check('on the last day, needed is the whole remainder rather than a dash',
    lastDay.daysLeft === 0 && lastDay.required === 10, JSON.stringify(lastDay))

  const noEnd = pace(issues, '2026-09-01T00:00:00Z', null, now)
  check('no end date gives NULL days left, not zero', noEnd.daysLeft === null)
  check('no end date gives NULL required, not a deadline nobody set', noEnd.required === null)
  const noStart = pace(issues, null, null, now)
  check('no start date gives NULL elapsed and NULL velocity',
    noStart.daysElapsed === null && noStart.velocity === null)
  check('an empty sprint is 0% rather than NaN', pace([], null, null, now).completionPct === 0)
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
