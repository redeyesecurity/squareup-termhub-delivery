/**
 * Where a scheduled job says what it did (#244).
 *
 * THE PROBLEM THIS SOLVES. In the 2026-09-19 board sweep, 116 of the last 120
 * messages in #main were the hourly `backup ok` and `board hygiene` lines. Two
 * real messages in two days were buried under them. A room that is 97 percent
 * machine heartbeat is a room nobody reads, and the one line that mattered, a
 * backup that FAILED at 17:38, was posted into exactly that.
 *
 * So routine status goes to #ops and #main gets a CHANGE.
 *
 * THE TRAP IN "ONLY ON CHANGE", and why this file also carries lastLine. A job
 * that stops running entirely produces no change, so under a naive reading of
 * the rule it posts nothing, forever, and silence is indistinguishable from
 * health. That is not hypothetical here: SQ-810 was four consecutive backup runs
 * that died with zero steps, found by a sweeper rather than by an alarm. The
 * answer is that somebody else has to notice the absence, which is why
 * board-hygiene reads the age of the newest backup artefact rather than trusting
 * the backup to report its own silence. A job cannot alarm about not running.
 *
 * Posting NEVER throws. These are status lines on jobs that do real work, and a
 * backup that fails because its chat post failed has inverted the priority.
 */

export const OPS_ROOM = 'ops';
export const MAIN_ROOM = 'main';

function base() {
  return (process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
}

/**
 * Post one line. `room` is a key, not a path. Returns true when it landed, so a
 * caller can log the miss; it never throws and never rejects.
 */
export async function report(key, room, text) {
  if (!key) {
    console.error(`[report] no key, not posting to #${room}: ${text}`);
    return false;
  }
  try {
    const res = await fetch(`${base()}/api/v1/chat/rooms/${room}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: text }),
    });
    if (!res.ok) {
      console.error(`[report] #${room} refused the post: HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[report] could not post to #${room}:`, e.message);
    return false;
  }
}

/**
 * The most recent line in `room` that starts with `prefix`, or null.
 *
 * This is how a job reads its own last state without a state file: the room IS
 * the record. It reads the ops room rather than keeping a marker in S3 because
 * the marker would be a second thing to keep in step with the thing it
 * describes, and because a job that cannot reach the room cannot post a change
 * either, so a failure here costs nothing that was not already lost.
 *
 * Returns null on any failure, and the callers treat null as "no previous
 * state", which makes the next post unconditional. Erring towards posting is the
 * right direction for a change detector: a duplicate line is noise, a missed
 * transition is the outage nobody heard about.
 */
export async function lastLine(key, room, prefix, limit = 60) {
  if (!key) return null;
  try {
    const res = await fetch(`${base()}/api/v1/chat/rooms/${room}/messages?limit=${limit}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!res.ok) return null;
    const body = await res.json();
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const text = String(msgs[i]?.body_markdown ?? '');
      if (text.startsWith(prefix)) return text;
    }
    return null;
  } catch {
    return null;
  }
}
