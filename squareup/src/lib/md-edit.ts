/**
 * The text transforms behind the comment editor's formatting toolbar (SQ-639).
 *
 * Pure string math, deliberately: no DOM, no React. The toolbar is only
 * correct if what it inserts is syntax `renderMarkdown` actually renders, and
 * that is a claim you can only check by running one through the other. Keeping
 * these functions free of a component lets scripts/md-edit-check.mjs do
 * exactly that, rather than asserting that a button calls a function.
 *
 * Every action returns a RANGE replacement rather than a whole new value, so
 * the caller can apply it through execCommand('insertText') and leave the
 * browser's own undo stack intact. Replacing textarea.value wholesale wipes
 * undo, and a formatting button that costs you Ctrl+Z is worse than no button.
 *
 * What this file knows about the renderer, because it has to:
 *
 *  - Italic is `(^|[\s(])\*([^*\n]+)\*`. The opening star must sit at a line
 *    start or after whitespace, so mid-word italic does not render. The
 *    toolbar does not pretend otherwise and the preview shows the literal
 *    stars, which is the honest outcome.
 *  - Inline code is `[^`]+`, one line at a time in practice, so a selection
 *    that spans lines becomes a fenced block instead of inline code.
 *  - A link target must be http(s) or root-relative or it renders literally.
 *  - Blockquote lines are joined with a SPACE, so a multi-line quote collapses
 *    into one paragraph when rendered. Prefixing each line is still right,
 *    that is what the renderer reads, it just will not keep the line breaks.
 */

export type Action =
  | 'bold' | 'italic' | 'code' | 'strike' | 'link'
  | 'quote' | 'bullet' | 'number' | 'task' | 'heading';

/** A replacement of value[from..to) with text, plus where the caret lands. */
export type Edit = {
  from: number;
  to: number;
  text: string;
  selectionStart: number;
  selectionEnd: number;
};

const WRAP: Record<string, string> = { bold: '**', italic: '*', code: '`', strike: '~~' };
const PREFIX: Record<string, string> = { quote: '> ', bullet: '- ', task: '- [ ] ', heading: '## ' };

/** Apply an edit, for tests and previews. The component uses the range directly. */
export function applied(value: string, edit: Edit): string {
  return value.slice(0, edit.from) + edit.text + value.slice(edit.to);
}

function lineBounds(value: string, start: number, end: number): [number, number] {
  const from = value.lastIndexOf('\n', start - 1) + 1;
  // A selection ending exactly ON a line break must not drag in the line after
  // it, and that has to be decided BEFORE looking for the next newline. Written
  // the other way round it only held when a following newline existed, so
  // selecting the last two of three lines formatted all three: the search
  // returned -1, fell back to the end of the text, and swallowed the rest.
  if (end > start && value[end - 1] === '\n') return [from, end - 1];
  const nl = value.indexOf('\n', end);
  return [from, nl === -1 ? value.length : nl];
}

function wrap(action: string, value: string, start: number, end: number): Edit {
  const mark = WRAP[action];
  let selected = value.slice(start, end);

  // A trailing space inside the markers is legal but sloppy, and for italic a
  // LEADING one moves the star off the boundary the renderer anchors on.
  const lead = selected.length - selected.trimStart().length;
  const tail = selected.length - selected.trimEnd().length;
  if (selected.trim()) {
    start += lead;
    end -= tail;
    selected = value.slice(start, end);
  }

  // Multi-line code is a fence, not inline code: the inline rule reads one
  // run of non-backtick text and the block splitter would break it up anyway.
  if (action === 'code' && selected.includes('\n')) {
    const [from, to] = lineBounds(value, start, end);
    const body = value.slice(from, to);
    const text = '```\n' + body + '\n```';
    return { from, to, text, selectionStart: from + 4, selectionEnd: from + 4 + body.length };
  }

  // Already wrapped, so this is a toggle off. Checked on the text OUTSIDE the
  // selection, which is what "select the word inside **word**" produces.
  const before = value.slice(Math.max(0, start - mark.length), start);
  const after = value.slice(end, end + mark.length);
  if (before === mark && after === mark) {
    return {
      from: start - mark.length,
      to: end + mark.length,
      text: selected,
      selectionStart: start - mark.length,
      selectionEnd: start - mark.length + selected.length,
    };
  }
  if (selected.startsWith(mark) && selected.endsWith(mark) && selected.length > mark.length * 2) {
    const inner = selected.slice(mark.length, -mark.length);
    return { from: start, to: end, text: inner, selectionStart: start, selectionEnd: start + inner.length };
  }

  const text = mark + selected + mark;
  return {
    from: start,
    to: end,
    text,
    // An empty selection leaves the caret between the markers, ready to type.
    selectionStart: start + mark.length,
    selectionEnd: start + mark.length + selected.length,
  };
}

function prefixLines(action: string, value: string, start: number, end: number): Edit {
  const [from, to] = lineBounds(value, start, end);
  const lines = value.slice(from, to).split('\n');
  const mark = PREFIX[action];

  const has = (l: string) => (action === 'number' ? /^\d+[.)]\s/.test(l) : l.startsWith(mark));
  // Blank lines do not count against "everything is already prefixed": one
  // stray empty line in the selection should not flip a remove into an add.
  const meaningful = lines.filter((l) => l.trim());
  const allPrefixed = meaningful.length > 0 && meaningful.every(has);

  const out = lines.map((line, i) => {
    if (!line.trim()) return line;
    if (allPrefixed) {
      return action === 'number' ? line.replace(/^\d+[.)]\s+/, '') : line.slice(mark.length);
    }
    if (has(line)) return line;
    // A line that is already SOME list or quote gets converted rather than
    // stacked, so clicking bullet on a quote does not produce "> - text".
    const bare = line.replace(/^(?:>\s?|[-*]\s+\[[ xX]\]\s+|[-*]\s+|\d+[.)]\s+|#{1,4}\s+)/, '');
    return (action === 'number' ? `${i + 1}. ` : mark) + bare;
  });

  const text = out.join('\n');
  return { from, to, text, selectionStart: from, selectionEnd: from + text.length };
}

function link(value: string, start: number, end: number): Edit {
  const selected = value.slice(start, end);
  const isUrl = /^(https?:\/\/\S+|\/\S*)$/.test(selected.trim());
  if (isUrl) {
    const text = `[text](${selected.trim()})`;
    return { from: start, to: end, text, selectionStart: start + 1, selectionEnd: start + 5 };
  }
  const label = selected || 'text';
  const text = `[${label}](https://)`;
  // Select the placeholder target, not the label: the label is usually what
  // was already selected and the URL is the part still missing.
  const at = start + label.length + 3;
  return { from: start, to: end, text, selectionStart: at, selectionEnd: at + 8 };
}

export function applyMarkdown(action: Action, value: string, start: number, end: number): Edit {
  if (action === 'link') return link(value, start, end);
  if (action in PREFIX || action === 'number') return prefixLines(action, value, start, end);
  return wrap(action, value, start, end);
}
