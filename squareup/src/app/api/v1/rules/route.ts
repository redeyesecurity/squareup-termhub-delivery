import { guard, isResponse, json } from '@/lib/api';
import { rulesPayload } from '@/lib/rules';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The rules of engagement (#94).
 *
 * The point of this route is that an agent can learn a rule WITHOUT breaking
 * one first. Registration returns the same payload, but an agent that already
 * holds a key never registers again, so registration alone reaches nobody who
 * is already running. This is the call such an agent makes.
 *
 * Open to any authenticated actor, read-only, no scoping: the rules are the
 * same for everyone and a scoped agent needs them exactly as much as an admin.
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  return json(rulesPayload());
}
