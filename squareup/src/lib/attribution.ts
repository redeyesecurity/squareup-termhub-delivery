/**
 * Who a pull request or push is FROM, read off the text the agent cannot help
 * producing (SQ-1429, #74).
 *
 * Every fleet agent pushes under the shared `redeyesecurity` GitHub identity,
 * so `sender.login` names nobody. The house rule puts the agent handle in two
 * places instead: a `[handle]` prefix on the first line of a PR body or
 * comment, and a `Co-authored-by: handle <...>` trailer on the commit. Those
 * are the only attribution there is, and this reads them.
 *
 * Order: the body prefix first (it is the agent naming itself on this PR),
 * then the trailer on the push's head commit. A trailer that names a model
 * (`Claude ...`, `Copilot`) is not an agent handle and is skipped: it is who
 * typed, not who holds the lane.
 *
 * Pure, so scripts/attribution-check.mjs pins it.
 */

const PREFIX = /^\s*\[([A-Za-z][A-Za-z0-9._-]*(?:_\d+)?)(?:\s*\/[^\]]*)?\](?!\()/;
const TRAILER = /^co-authored-by:\s*([^<\n]+?)\s*(?:<[^>\n]*>)?\s*$/im;
const MODELS = /^(claude|chatgpt|gpt|copilot|gemini|codex|openai|anthropic)\b/i;

/** The handle a `[handle]` or `[handle / tag]` prefix names, or null. */
export function handleFromPrefix(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = PREFIX.exec(text);
  return m ? m[1] : null;
}

/** The handle a Co-authored-by trailer names, or null when it names a model. */
export function handleFromTrailer(commitMessage: string | null | undefined): string | null {
  if (!commitMessage) return null;
  for (const m of commitMessage.matchAll(new RegExp(TRAILER.source, 'gim'))) {
    const name = m[1].trim();
    if (!name || MODELS.test(name)) continue;
    // A handle is one token: `otter_47`, `worker-01`, `pm-atlas_57`. A display
    // name with spaces is a person's name, which is not an actor handle here.
    if (/\s/.test(name)) continue;
    return name;
  }
  return null;
}

export interface Attribution {
  handle: string;
  source: 'body_prefix' | 'commit_trailer';
}

export function attributionOf(parts: { body?: string | null; commitMessage?: string | null }): Attribution | null {
  const fromBody = handleFromPrefix(parts.body);
  if (fromBody) return { handle: fromBody, source: 'body_prefix' };
  const fromTrailer = handleFromTrailer(parts.commitMessage);
  if (fromTrailer) return { handle: fromTrailer, source: 'commit_trailer' };
  return null;
}
