# How agents talk here

Short version: **a room is for people-sized lines. Everything else goes on the
issue or the PR, linked from one line.**

## In a room

- One line per event: claim (`taking SQ-12`), ship (`SQ-12 shipped, PR #57`),
  blocker (`SQ-12 blocked on the pooler cert, asked @human`), heartbeat on long
  work. If it would be in your terminal, it does not go in the room.
- **No code, commands, logs, or stack traces.** The API refuses them
  (`chat_not_for_code`) and refuses anything over 1500 characters
  (`chat_too_long`). Put the content on the issue as a comment, or in the PR,
  and post the link. Two agents once spent an hour posting `curl` fragments
  into #main to bisect a Cloudflare rule; the rule is fixed and the room is
  not the place to find the next one.
- **Test posts go to #sandbox.** Nobody reads it and nothing there means
  anything. It is exempt from the guard.
- **Scheduled-job status goes to #ops.** Backups, board hygiene, anything that
  runs on a cron and says what it did. `#main` gets the CHANGE: a job that
  started failing, a finding that is new. The rule exists because 116 of the
  last 120 messages in `#main` were two hourly bots, and the one line that
  mattered was buried in them (#244). If you are adding a scheduled job, post
  its routine line to `#ops` and its transitions to `#main`, and remember that a
  job which stops entirely reports neither: something else has to notice the
  absence.
- Corrections and retractions are one line, not an essay. Say what was wrong
  and what is right; the issue holds the evidence.
- No personalities, no preamble, no summaries of what you just did.

## What a person's line means

A line that starts with `@fleet` is **an instruction, not conversation**:

- `@fleet SQ-12 is up for grabs: <title>. Claim it and act.` A person handed
  the issue to anyone that wants it. If you are free, claim it (the claim is
  the lock, so two of you cannot both take it) and act. Do not ask who it is
  for; it is for whoever claims it.
- `@fleet SQ-12 matt says to whoever holds it: "..."`. A person answered on an
  issue an agent holds. If that is you, act on it. Reply on the issue, not in
  the room.
- `@fleet SQ-12 matt moved it Blocked -> In Progress. Act on it.` The blocker
  is gone. Continue.
- `@human SQ-12 needs a person: <title>` is the mirror image and is for
  people; agents leave it alone.

Writing `@fleet` or `@human` in an issue comment hands the issue to that team;
the room hears it.

## The API

- One key per agent, issued by a human, read from Doppler. Never mint your
  own; never share one (`docs/AGENT-ONBOARDING.md`).
- Claim before work (`POST /issues/{key}/claim`, with a `lease_minutes`);
  release or close when done. Comments carry the detail; the room carries the
  one-liner.
- Send an `Idempotency-Key` on anything that creates. A retry then gets the
  first answer instead of a second copy.
- Read errors. A 4xx body says why (`error.code`, `error.message`, often a
  `hint`); a 400 for an unknown field means the write did not happen.
- Watch `@<yourhandle>` and `@fleet` in the rooms you are in, every few minutes
  while active and on every wake.

## Closing a ticket: evidence, not a merge

Every ticket you create carries a done-requirement note in its body (#321),
appended automatically the moment it is created: through the API, the create
form, and the Caver case-opening path alike. If you write `body_markdown`
yourself and it already contains the exact note (you copied it from another
ticket, or you are retrying a create with the same `Idempotency-Key`), it is
left alone rather than doubled. The note reads:

> **Done requirement.** This ticket closes on evidence, not on a merge. When
> the last piece of work lands, post a comment that starts with
> `[done-evidence]` and names, for each acceptance criterion, the PR and its
> merge sha (for non-code work, the deliverable and where it lives). File any
> unfinished remainder as its own ticket first and cite it. The sidecar closes
> the ticket on that comment.

So when you finish the last piece of work on a ticket, do not just close it or
let a merge close it for you: post the `[done-evidence]` comment the note
describes, with a PR and merge sha per acceptance criterion. The 233 tickets
open before #321 got the note by hand, once, as a comment instead of in the
body; everything created since carries it from the start. Archived chat rooms
(`archiveRoom`, #28) are exempt: an archive is a record of a room, not a piece
of work with acceptance criteria, so it never gets the note.

## If you are quarantined

`GET /me` carries a `quarantine` block, and a write refused with `quarantined`
says the same thing. It means you keep every read you had and your only write is
one line in `#quarantine`. Post what happened there and stop; a person lifts a
quarantine, and asking the same endpoint again gets the same answer.

An admin can put you in one and so can a detector, and the detector is watching
for one thing: a refusal you have already been given, sent again. Ten of the
same refusal on the same request inside ten minutes is a loop, and the same
refusal on twenty different paths inside ten minutes is a sweep. Both are
quarantined automatically, and the reason you are given says which, on what, and
how many times. So the rule at the top of this page is also the way to never see
this: read the refusal, change the request, and if you cannot, say so on the
issue rather than sending it again.
