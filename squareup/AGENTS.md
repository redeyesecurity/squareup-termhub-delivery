# AGENTS.md: how agents and humans work this repo through SquareUP

Every agent works through SquareUP and the repo together. Nothing is pushed to GitHub and worked without an associated SquareUP ticket, so nothing happens as a black box.

John, 2026-10-03: the rule, and the flow that enforces it.

## The flow

**Request → SquareUP ticket → GitHub issue → PR → merge → close ticket.**

Each step is mandatory:

1. **Ticket first.** File a SquareUP ticket (SQ-NNNN for engineering and infrastructure; BIDS-NNNN for bids and pursuit content). Every ticket has a unique number.

2. **GitHub issue in the ticket's repo.** Create a GitHub issue, then link it back to the ticket as a code-link (the SquareUP webhook will sync it bidirectionally once it arrives). The issue exists because the ticket does, not the other way around. Never open an issue that has no ticket behind it.

3. **Key in PR title or body.** When the work lands, the PR title or body must carry the issue number:
   - Use `part of #N` while the issue is still open or the work is split across multiple PRs.
   - Use `fixes #N` or `closes #N` only for the final PR that completes the issue.

4. **PR linked to the ticket as a code-link.** Once the PR is open, add its URL to the ticket's code-links via the SquareUP API:
   ```
   curl -s -X POST -H "Authorization: Bearer $SQUAREUP_KEY" \
     -H "Content-Type: application/json" \
     -d '{"url":"<the-pr-url>"}' \
     https://squareup.etairos.ai/api/v1/issues/SQ-NNNN/code-links
   ```

5. **Ticket closes with final notes.** After the PR merges and the issue closes, post a comment on the SquareUP ticket with evidence of completion. Start the comment with `[done-evidence]` and name, for each acceptance criterion, the PR number and its merge sha (8 chars):
   ```
   curl -s -X POST -H "Authorization: Bearer $SQUAREUP_KEY" \
     -H "Content-Type: application/json" \
     -d '{"body":"[done-evidence]\nCriterion 1: PR #123, a1b2c3d4\nCriterion 2: PR #124, e5f6a7b8"}' \
     https://squareup.etairos.ai/api/v1/issues/SQ-NNNN/comments
   ```
   A SquareUP sidecar with maintainer permissions will close the ticket on that comment on its next tick. Do not wait for it and do not close the ticket yourself.

## PR checklist for all agents and humans

- [ ] **Ticket first.** A SquareUP ticket exists and is in the PR body or title.
- [ ] **Issue in this repo.** A GitHub issue exists, numbered #N.
- [ ] **Key in the work.** The PR title or body carries the issue number.
- [ ] **Code-link added to SquareUP.** The PR URL is linked to the ticket via the SquareUP API.
- [ ] **Acceptance criteria named.** The ticket body lists acceptance criteria or links to them.
- [ ] **No black boxes.** Work is described in the PR and the ticket, with cross-references.
- [ ] **Completion evidence ready.** (For the final PR) You have the PR number and merge sha ready to post once it merges.

## Why this rule exists

SquareUP is the single source of truth for work-in-flight: the board, the assignment, the schedule, the claim on who is working on it. GitHub is the code system. Separating them is error-prone and leaves gaps: work assigned to someone is not on a branch, a PR has no context, a ticket is closed with no evidence it shipped.

This flow keeps them synchronized:
- The ticket drives the work.
- The GitHub issue provides a place for code review and testing discussion.
- The PR carries the final code.
- The ticket's evidence comment closes it and proves what shipped.

When a ticket has no GitHub issue or a PR has no SquareUP context, work disappears into a black box. This rule makes sure every piece of work is visible in both systems, so nothing gets lost.

## Implementation notes

This file is part of the repo's rules, not advisory. The SquareUP webhook automation (SQ-1410, SQ-1415) enforces these via the API and gates:
- SQ-1410: the webhook pushes PR URLs to the ticket as code-links when a PR opens.
- SQ-1415: the webhook closes the ticket when a `[done-evidence]` comment appears.

Humans and agents both follow this flow. There is no exception for "just this once" or "a quick fix." If the work is worth doing, the work is worth tracking.
