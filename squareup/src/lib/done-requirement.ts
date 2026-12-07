// Pure, no imports (scripts/done-requirement-check.mjs runs this standalone,
// and a dependency here is a dependency the check would have to fake).
//
// #321. Matt, in session: "the done evidence requirement should just be a
// comment added to every open ticket please and then future tickets when
// making them should have them as a note needed." The comment half is done by
// hand, once, on all 233 open tickets at the time. This is the future half: a
// new ticket carries the requirement as a note in its own body, from the
// moment it is created, so nobody has to go add it later.
//
// The marker is what makes this idempotent across a retry (same
// Idempotency-Key, same body) or a copy (someone pastes an existing ticket's
// body into a new one): a body that already carries the exact note is left
// alone rather than growing a second copy. Case-sensitive and checked as a
// plain substring, not a regex, because the note's own text never changes
// shape once it has landed in a body.
export const DONE_REQUIREMENT_MARKER = '**Done requirement.**';

export const DONE_REQUIREMENT_NOTE =
  '**Done requirement.** This ticket closes on evidence, not on a merge. When ' +
  'the last piece of work lands, post a comment that starts with ' +
  '`[done-evidence]` and names, for each acceptance criterion, the PR and its ' +
  'merge sha (for non-code work, the deliverable and where it lives). File any ' +
  'unfinished remainder as its own ticket first and cite it. The sidecar ' +
  'closes the ticket on that comment.';

/**
 * Append the done-requirement note to a new issue's body, separated by a
 * blank line, unless the body already carries it.
 *
 * `body` is whatever the caller already normalised to a string (createIssue
 * passes `input.body_markdown ?? ''`); this never sees `null`/`undefined`
 * itself, so there is nothing else to default here.
 */
export function withDoneRequirement(body: string): string {
  if (body.includes(DONE_REQUIREMENT_MARKER)) return body;
  const trimmed = body.replace(/\s+$/, '');
  return trimmed === '' ? DONE_REQUIREMENT_NOTE : `${trimmed}\n\n${DONE_REQUIREMENT_NOTE}`;
}

/**
 * True when a comment's FIRST token is `[done-evidence]` (AGENTS.md: "start the
 * comment with"). Leading whitespace is tolerated, nothing else is: a comment
 * that merely quotes the marker further in (a reply, a how-to, this note) is
 * not evidence and must not move a ticket. Case-sensitive, like the note.
 */
export function startsWithDoneEvidence(body: string): boolean {
  return body.trimStart().startsWith('[done-evidence]');
}
