#!/usr/bin/env node
/**
 * The collision path, checked deterministically.
 *
 * The concurrent race test almost never hits it: 24 draws from ~15,000
 * combinations collide about 2% of the time, so a green race run says nothing
 * about what happens when a name IS taken. This exercises the generator
 * directly, which is the part the race leaves untested.
 *
 *   node --experimental-strip-types scripts/name-widening.mjs
 */
import { DISPLAY_NAME_MAX, candidates, freeWordCount, isWellFormed, normalisePrefix, policeDisplayName, wordOf } from '../src/lib/agent-names.ts';
import { NAME_WORDS } from '../src/lib/data/name-words.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const drawn = [...candidates('caver')];
check('keeps producing candidates rather than giving up on the first clash', drawn.length >= 20, `(${drawn.length})`);
check('every candidate is well formed', drawn.every(isWellFormed), `(e.g. ${drawn[0]})`);
check('every candidate carries the prefix', drawn.every((h) => h.startsWith('caver-')));

const digits = (h) => h.split('_')[1].length;
check('the number range widens as attempts fail',
  digits(drawn[0]) === 2 && digits(drawn[8]) === 3 && digits(drawn[drawn.length - 1]) === 4,
  `(${drawn[0]} -> ${drawn[8]} -> ${drawn[drawn.length - 1]})`);

const unprefixed = [...candidates(null)];
check('no prefix means no leading dash', unprefixed.every((h) => isWellFormed(h) && !h.startsWith('-')), `(e.g. ${unprefixed[0]})`);

check('a messy prefix is normalised', normalisePrefix('  Caver GO!! ') === 'caver-go', `(${normalisePrefix('  Caver GO!! ')})`);
check('an empty prefix is no prefix', normalisePrefix('   ') === null);
check('a long prefix is truncated, not rejected', (normalisePrefix('x'.repeat(80)) ?? '').length === 24);


// #84: a word an active agent holds is not drawn again. The exclusion is
// deterministic here (the concurrent half is the lock in registerAgent, probed
// by name-race.mjs against a live deploy).
const allButOne = new Set(NAME_WORDS.filter((w) => w !== 'otter'));
const onlyOtter = [...candidates('caver', allButOne)];
check('a held word is never drawn: with every word but one held, every candidate uses that one',
  onlyOtter.length >= 20 && onlyOtter.every((h) => wordOf(h) === 'otter'), `(e.g. ${onlyOtter[0]})`);
check('freeWordCount reports what is left', freeWordCount(allButOne) === 1 && freeWordCount(new Set()) === NAME_WORDS.length);
const everything = new Set(NAME_WORDS);
const fallback = [...candidates('caver', everything)];
check('with the pool genuinely exhausted the draw falls back to reuse rather than failing',
  fallback.length >= 20 && fallback.every(isWellFormed) && freeWordCount(everything) === 0, `(e.g. ${fallback[0]})`);
check('wordOf reads the word the same way isWellFormed does',
  wordOf('caver-otter_47') === 'otter' && wordOf('otter_4721') === 'otter' && wordOf('siemtunegrok-bramble_74') === 'bramble' && wordOf('not a handle') === null);

// #84: display_name is a name, not a costume.
const bad = ['current_38 (deadpan New Yorker)', 'otter [rude waiter]', 'x'.repeat(DISPLAY_NAME_MAX + 1), 'a\u0007b'];
check('a parenthetical, a bracket, an over-long name or a control character is refused',
  bad.every((s) => policeDisplayName(s).ok === false && policeDisplayName(s).code === 'display_name_not_a_name'));
const fine = policeDisplayName('  Bramble  ');
check('a plain name is accepted and trimmed', fine.ok && fine.value === 'Bramble');
check('an empty display_name falls back to the handle (null)',
  policeDisplayName('').ok && policeDisplayName('').value === null && policeDisplayName(undefined).value === null);

console.log(failures ? `\n${failures} check(s) FAILED` : '\ncollision and prefix handling hold');
process.exit(failures ? 1 : 0);
