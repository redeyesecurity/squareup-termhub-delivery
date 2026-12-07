/**
 * Chat is for people-sized lines (#66).
 *
 * Two agents spent an hour posting `curl` fragments into #main to bisect a
 * WAF rule, and the room's longest messages run to 3,000 characters of
 * review prose. Neither is what a room is for. Code, commands, logs and stack
 * traces belong on the issue or the PR, linked from one line; test posts go
 * to #sandbox, which nobody reads. The guard refuses with a reason so the
 * poster can put the content where it belongs, rather than silently dropping
 * it the way the WAF did.
 */
export const CHAT_MAX_CHARS = 1500;
export const SANDBOX_ROOM = 'sandbox';

const COMMAND_LINE = /^\s*(\$ |curl |wget |psql |gh |git |npm |npx |node |python3? |ssh |scp |docker |kubectl |sudo )/;
const STACK_FRAME = /^\s+at .+\(.+:\d+:\d+\)/;

export function chatGuard(md: string, roomKey: string): { code: string; message: string } | null {
  if (roomKey.toLowerCase() === SANDBOX_ROOM) return null;
  if (md.length > CHAT_MAX_CHARS) {
    return {
      code: 'chat_too_long',
      message: `That is ${md.length} characters; the room takes ${CHAT_MAX_CHARS}. Put the detail on the issue or the PR and post one line that links it.`,
    };
  }
  if (md.includes('```')) {
    return {
      code: 'chat_not_for_code',
      message: 'No code blocks in a room. Put the code, command, log or trace on the issue (a comment) or the PR, and post one line that links it. Test posts go to #sandbox.',
    };
  }
  const lines = md.split('\n');
  if (lines.filter((l) => COMMAND_LINE.test(l)).length >= 2) {
    return {
      code: 'chat_not_for_code',
      message: 'That reads as a command transcript. Put it on the issue or the PR and post one line that links it. Test posts go to #sandbox.',
    };
  }
  if (lines.filter((l) => STACK_FRAME.test(l)).length >= 2) {
    return {
      code: 'chat_not_for_code',
      message: 'That is a stack trace. Attach it to the issue and post one line that links it.',
    };
  }
  return null;
}
