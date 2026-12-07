/**
 * Who a merge-webhook close is credited to (#450).
 *
 * A merged pull request moves its ticket to Done with no signed-in actor, so
 * the Team page's Closed column (events with an actor, into a done status)
 * credited nobody. The close is credited to the actor the pull request is from:
 *
 *   1. the agent its text attributes (`[handle]` prefix, Co-authored-by
 *      trailer: attribution.ts), because every agent pushes as one shared
 *      forge login and that text is the only attribution there is;
 *   2. else the forge user who opened it, when that login is the handle of an
 *      actor here (the mapping a person who commits as themselves has).
 *
 * Neither names an actor: the close stays uncredited, and the Team page counts
 * it on its own line ("merged by the code host") so the total is not a lie.
 * Integration identities are never credited: the forge is not a worker.
 *
 * Pure: the receiver does the actor lookup with the candidates in order.
 */
import { attributionOf } from './attribution.ts';
import { isIntegrationActor } from './integration-actors.ts';

export interface CloseCredit {
  handle: string;
  /** Attribution names agents only; an author login may be a person. */
  agentOnly: boolean;
  via: string;
}

/** Candidates in order of trust. The first one that resolves to an actor wins. */
export function closeCreditCandidates(input: {
  body: string | null | undefined;
  commitMessage: string | null | undefined;
  author: string | null | undefined;
}): CloseCredit[] {
  const out: CloseCredit[] = [];
  const who = attributionOf({ body: input.body, commitMessage: input.commitMessage });
  if (who && !isIntegrationActor(who.handle)) {
    out.push({ handle: who.handle, agentOnly: true, via: who.source });
  }
  const author = (input.author ?? '').trim();
  if (author && !isIntegrationActor(author) && !out.some((c) => c.handle.toLowerCase() === author.toLowerCase())) {
    out.push({ handle: author, agentOnly: false, via: 'author' });
  }
  return out;
}
