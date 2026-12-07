#!/usr/bin/env node
/**
 * Who a pull request is from, read off its text (SQ-1429, #74).
 *
 *   node --experimental-strip-types scripts/attribution-check.mjs
 */
import { attributionOf, handleFromPrefix, handleFromTrailer } from '../src/lib/attribution.ts';
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
check('a [handle] prefix on the first line names the agent', handleFromPrefix('[otter_47] taking SQ-14, PR follows') === 'otter_47');
check('a [handle / tag] prefix drops the tag', handleFromPrefix('[grok-topaz_63 / lakecat] CARBIDE-146 up') === 'grok-topaz_63');
check('a prefix after leading whitespace still counts', handleFromPrefix('  [worker-01] done') === 'worker-01');
check('a bracket later in the text is not a prefix', handleFromPrefix('see [x] later') === null && handleFromPrefix('fixes the [done-evidence] gate') === null);
check('a markdown link at the start is not a prefix', handleFromPrefix('[SquareUP](https://squareup.etairos.ai) is up') === null);
check('no body, no handle', handleFromPrefix(null) === null && handleFromPrefix('') === null);
check('a Co-authored-by trailer names the agent', handleFromTrailer('fix: thing\n\nCo-authored-by: umber_62 <umber_62@users.noreply.github.com>') === 'umber_62');
check('a model trailer is not an agent', handleFromTrailer('fix: thing\n\nCo-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>') === null);
check('a one-word model trailer is not an agent either', handleFromTrailer('fix: thing\n\nCo-authored-by: Copilot <copilot@github.com>') === null && handleFromTrailer('x\n\nCo-authored-by: Claude <noreply@anthropic.com>') === null);
check('a model trailer beside a handle trailer yields the handle', handleFromTrailer('x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nCo-authored-by: pm-atlas_57 <pm@etairos.ai>') === 'pm-atlas_57');
check('a display name with spaces is a person, not a handle', handleFromTrailer('x\n\nCo-authored-by: Matt Lucas <matt@etairos.ai>') === null);
check('the body prefix outranks the trailer', JSON.stringify(attributionOf({ body: '[otter_47] x', commitMessage: 'y\n\nCo-authored-by: worker-01 <w@x>' })) === JSON.stringify({ handle: 'otter_47', source: 'body_prefix' }));
check('the trailer is used when the body has no prefix', JSON.stringify(attributionOf({ body: 'SquareUP: SQ-14\n\nplain body', commitMessage: 'y\n\nCo-authored-by: worker-01 <w@x>' })) === JSON.stringify({ handle: 'worker-01', source: 'commit_trailer' }));
check('nothing attributable is null, never a guess', attributionOf({ body: 'SquareUP: SQ-14', commitMessage: 'y\n\nCo-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>' }) === null);
if (failures) { console.log(`attribution: ${failures} check(s) failed`); process.exit(1); }
console.log('attribution: all checks passed');
