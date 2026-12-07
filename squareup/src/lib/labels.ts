/**
 * The label list a PATCH may set (SQ-1588, #391).
 *
 * Labels were settable at create and refused on PATCH, so a follow-up ticket
 * could not be given `deferred:later` after the fact and a register could not
 * be back-filled. The model already applied `patch.labels`; the route refused
 * the field. This is the validation the route needed to accept it: a list of
 * short names, trimmed, deduplicated case-insensitively, empty allowed (it
 * clears the labels), bounded so a payload cannot mint hundreds of labels in
 * one write.
 */

export const MAX_LABELS = 20;
export const MAX_LABEL_LENGTH = 64;

export type LabelsVerdict = { ok: true; labels: string[] } | { ok: false; reason: string };

export function normalizeLabels(input: unknown): LabelsVerdict {
  if (!Array.isArray(input)) return { ok: false, reason: 'labels must be an array of names' };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== 'string') return { ok: false, reason: 'every label must be a string' };
    const name = raw.trim();
    if (!name) return { ok: false, reason: 'a label cannot be empty' };
    if (name.length > MAX_LABEL_LENGTH) return { ok: false, reason: `a label cannot exceed ${MAX_LABEL_LENGTH} characters` };
    if (/[\r\n\t]/.test(name)) return { ok: false, reason: 'a label cannot contain a line break or a tab' };
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  if (out.length > MAX_LABELS) return { ok: false, reason: `at most ${MAX_LABELS} labels per issue` };
  return { ok: true, labels: out };
}
