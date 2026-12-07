#!/usr/bin/env node
/**
 * The comment toolbar's transforms, checked against the renderer (SQ-639).
 *
 * The failure this exists for is quiet. A toolbar can insert perfectly good
 * markdown that THIS renderer does not implement, and the only symptom is a
 * comment full of literal asterisks after it is posted. src/lib/markdown.ts is
 * small and hand-written, so that is not hypothetical: italic anchors on a
 * line start or whitespace, a link target has to be http(s) or root-relative,
 * and inline code reads one run of non-backtick text.
 *
 * So the oracle here is not "applyMarkdown returned the string I expected",
 * which would only prove the code still does what it does. It is "put the
 * result through renderMarkdown and the intended ELEMENT comes out". That
 * comes from what the button promises, not from the implementation.
 *
 *   node --experimental-strip-types scripts/md-edit-check.mjs
 */
import { applyMarkdown, applied } from '../src/lib/md-edit.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** Run an action over a selection marked in the fixture with | ... |. */
function act(action, marked) {
  const start = marked.indexOf('|');
  const end = marked.indexOf('|', start + 1) - 1;
  const value = marked.replace(/\|/g, '');
  const edit = applyMarkdown(action, value, start, end);
  return { edit, text: applied(value, edit), html: renderMarkdown(applied(value, edit)) };
}

console.log('what the buttons insert is what the renderer renders');

check('bold produces a strong element',
  act('bold', 'ship |the| build').html.includes('<strong>the</strong>'));

check('italic on a word after a space produces an em',
  act('italic', 'ship |the| build').html.includes('<em>the</em>'));

check('italic on the first word of a line produces an em',
  act('italic', '|ship| the build').html.includes('<em>ship</em>'));

check('strikethrough produces a del',
  act('strike', 'ship |the| build').html.includes('<del>the</del>'));

check('inline code produces a code element',
  act('code', 'run |npm test| now').html.includes('<code>npm test</code>'));

const fence = act('code', '|line one\nline two|');
check('a selection spanning lines becomes a fenced block, not inline code',
  fence.html.includes('<pre><code>line one\nline two</code></pre>'),
  fence.text.replace(/\n/g, '\\n'));

const url = act('link', 'see |https://example.com/x| for more');
check('a selected URL becomes a link the renderer accepts',
  url.html.includes('href="https://example.com/x"'), url.text);

check('quote produces a blockquote',
  act('quote', '|a warning|').html.includes('<blockquote>a warning</blockquote>'));

const bullets = act('bullet', '|alpha\nbeta|');
check('bullet produces one list item per line',
  bullets.html.includes('<ul>') && (bullets.html.match(/<li>/g) || []).length === 2,
  bullets.text.replace(/\n/g, '\\n'));

const ordered = act('number', '|alpha\nbeta\ngamma|');
check('numbered list is renumbered from one and renders as an ol',
  ordered.text === '1. alpha\n2. beta\n3. gamma' && ordered.html.includes('<ol>'),
  ordered.text.replace(/\n/g, '\\n'));

check('a task item renders as an unchecked box',
  act('task', '|write the check|').html.includes('&#9744;')
  || act('task', '|write the check|').html.includes('☐'));

check('heading renders as a real heading element',
  /<h[23]>/.test(act('heading', '|Findings|').html));

console.log('');
console.log('limits of the renderer, recorded rather than papered over');

// Italic anchors on (^|[\s(]), so there is no way to italicise the middle of a
// word with this renderer. The button still wraps it, the preview shows the
// literal stars, and nobody is told a lie. If the renderer ever gains
// mid-word emphasis this check goes red and should simply be deleted.
const midword = act('italic', 'ship|per|s');
check('mid-word italic does not render, and the toolbar does not pretend it does',
  midword.text === 'ship*per*s' && !midword.html.includes('<em>'), midword.text);

// [text](https://) has nothing after the slashes, and the link rule needs at
// least one character there, so an unfilled placeholder stays literal.
const placeholder = act('link', 'add a link |here|');
check('an unfilled link placeholder renders literally instead of as a dead link',
  !placeholder.html.includes('<a href'), placeholder.text);
check('the caret is left on the placeholder target, which is the missing part',
  placeholder.text.slice(placeholder.edit.selectionStart, placeholder.edit.selectionEnd) === 'https://');

console.log('');
console.log('editing behaviour');

const twice = (() => {
  const first = act('bold', 'ship |the| build');
  const e = applyMarkdown('bold', first.text, first.edit.selectionStart, first.edit.selectionEnd);
  return applied(first.text, e);
})();
check('applying bold twice returns the original text', twice === 'ship the build', twice);

const empty = act('bold', 'ship ||build');
check('with no selection the caret lands between the markers, ready to type',
  empty.text === 'ship ****build' && empty.edit.selectionStart === 7 && empty.edit.selectionEnd === 7,
  `${empty.text} @${empty.edit.selectionStart}`);

// A sloppy drag that catches the spaces either side of a word should still
// bold the word, not the spaces. Asserted on what ends up BETWEEN the markers
// rather than on a whole expected string, so the fixture's own spacing cannot
// quietly become the thing under test.
const spaced = act('bold', 'ship |  the  | build');
const inner = (spaced.text.match(/\*\*([^*]*)\*\*/) || [])[1];
check('surrounding whitespace stays outside the markers',
  inner === 'the' && spaced.text.replace(/\*/g, '') === 'ship   the   build', spaced.text);

// A drag-select of two lines ends on the newline of the second. Expanding to
// whole lines must not swallow the third.
const twoOfThree = act('bullet', '|alpha\nbeta\n|gamma');
check('selecting two whole lines formats two, not three',
  twoOfThree.text === '- alpha\n- beta\ngamma', twoOfThree.text.replace(/\n/g, '\\n'));

const requote = act('bullet', '|> already a quote|');
check('converting a quote to a bullet replaces the marker instead of stacking it',
  requote.text === '- already a quote', requote.text);

const unbullet = act('bullet', '|- alpha\n- beta|');
check('bullet on an already-bulleted block removes the bullets',
  unbullet.text === 'alpha\nbeta', unbullet.text.replace(/\n/g, '\\n'));

const blankInside = act('bullet', '|alpha\n\nbeta|');
check('a blank line in the selection is left alone rather than bulleted',
  blankInside.text === '- alpha\n\n- beta', blankInside.text.replace(/\n/g, '\\n'));

// The half that actually needs the blank line discounted. If an empty line
// counts as "not prefixed", a list with a gap in it reads as only partly
// formatted and the button silently stops being a toggle: pressing it on a
// finished list does nothing at all, forever.
const unbulletGap = act('bullet', '|- alpha\n\n- beta|');
check('a list with a blank line in it can still be un-bulleted',
  unbulletGap.text === 'alpha\n\nbeta', unbulletGap.text.replace(/\n/g, '\\n'));

console.log('');
if (failures) {
  console.log(`md-edit: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('md-edit: all checks passed');
