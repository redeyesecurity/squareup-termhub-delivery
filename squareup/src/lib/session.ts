import { redirect } from 'next/navigation';
import { currentActor } from './auth';
import { scopeFor, type Scope } from './access';
import { isQuarantined, QUARANTINE_ROOM } from './quarantine';
import type { Actor } from './types';

/** Every page behind the login calls this first. */
export async function requireActor(next?: string): Promise<Actor> {
  const actor = await currentActor();
  if (!actor) redirect(next ? `/login?next=${encodeURIComponent(next)}` : '/login');
  // A one-time password gets you exactly one page: the one where you replace it.
  if (actor.must_change_password && next !== '/settings/account') redirect('/settings/account');
  return actor;
}

/**
 * Every server action that WRITES calls this instead of `requireActor`, which
 * is what makes quarantine hold on the pages as well as on the API (SQ-349).
 * Enforcing it only at the API would leave the mirror image of the hole this
 * codebase already has a scar from: a lock kept on one surface and forgotten on
 * the other.
 *
 * A quarantined actor is sent to the one room it may write in, rather than
 * bounced to a page that says nothing. Actions that write INTO that room do not
 * call this; `postChatAction` checks the room itself, the same carve-out the
 * API guard makes.
 */
export async function requireWriter(next?: string): Promise<Actor> {
  const actor = await requireActor(next);
  if (isQuarantined(actor)) redirect(`/chat/${QUARANTINE_ROOM}`);
  return actor;
}

/**
 * Scope without the redirect, for generateMetadata: it runs before the page
 * body and returning a redirect from it is not a thing. A signed-out request
 * gets null and the caller falls back to a title that names nothing.
 */
export async function optionalScope(): Promise<Scope | null> {
  const actor = await currentActor();
  return actor ? scopeFor(actor) : null;
}

/**
 * What most pages want: the actor and what it may see, together. Scope is a
 * required argument everywhere downstream, so a page that forgets to fetch it
 * cannot compile rather than quietly reading everything.
 */
export async function requireScope(next?: string): Promise<{ actor: Actor; scope: Scope }> {
  const actor = await requireActor(next);
  return { actor, scope: await scopeFor(actor) };
}

/** Pages that only an admin may open. Reading is not writing, so no quarantine check. */
export async function requireAdmin(next?: string): Promise<Actor> {
  const actor = await requireActor(next);
  if (!actor.is_admin) redirect('/');
  return actor;
}

/**
 * Admin actions that write. Quarantine outranks admin: an admin account somebody
 * quarantined must not be able to lift its own quarantine, or the state is a
 * suggestion (SQ-349).
 */
export async function requireAdminWriter(next?: string): Promise<Actor> {
  const actor = await requireWriter(next);
  if (!actor.is_admin) redirect('/');
  return actor;
}
