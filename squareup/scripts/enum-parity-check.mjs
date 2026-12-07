#!/usr/bin/env node
/**
 * Assert the app's enum lists still match the database CHECK constraints (SQ-250).
 *
 * SQ-250 was an out-of-set `type` reaching the INSERT and raising a raw pg CHECK
 * violation, which both route handlers re-threw, giving the client a 500 with a
 * zero-length body. The fix validates at the boundary against ISSUE_TYPES and
 * PRIORITIES. SQ-439 was the same thing on `code_links.kind`, fixed the same
 * way, so CODE_LINK_KINDS / _PROVIDERS / _STATES are pinned here as well.
 *
 * That fix is only correct while those lists agree with the SQL. If somebody
 * adds a type to the constraint and not to the TS, the API refuses a value the
 * database would accept; the other way round, the 500 comes back. Neither
 * failure announces itself, so it gets asserted rather than assumed.
 *
 * Offline: reads two files, needs no database and no running instance.
 *
 *   node scripts/enum-parity-check.mjs
 */
import { readFileSync } from 'node:fs';

const sql = readFileSync(new URL('../db/001_init.sql', import.meta.url), 'utf8');
const ts = readFileSync(new URL('../src/lib/types.ts', import.meta.url), 'utf8');

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** The body of `create table if not exists <name> ( ... );`. */
function tableBody(table) {
  const m = sql.match(new RegExp(`create table if not exists ${table} \\(([\\s\\S]*?)\\n\\);`));
  return m ? m[1] : null;
}

/**
 * Pull the value list out of `<col> ... check (<col> in ('a','b'))`.
 *
 * Scoped to one table, because column names repeat across them: `kind` is on
 * `actors` and on `code_links` with different sets, and `state` is on `sprints`
 * and on `code_links`. Anchoring on the column name alone found whichever came
 * first in the file, which is a check that reads the wrong constraint and
 * passes.
 */
function checkConstraint(table, column) {
  const body = tableBody(table);
  if (!body) return null;
  const m = body.match(new RegExp(`^\\s+${column}\\s+text[^\\n]*check \\(${column} in \\(([^)]*)\\)\\)`, 'm'));
  if (!m) return null;
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

/** Pull the literal list out of `export const NAME: T[] = ['a','b'];`. */
function tsList(name) {
  const m = ts.match(new RegExp(`export const ${name}[^=]*=\\s*\\[([^\\]]*)\\]`));
  if (!m) return null;
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

// SQ-439 was the same defect one table over: an out-of-set `kind` on
// `code_links` reached the INSERT and answered 500 with an empty body, so those
// three columns are validated against types.ts now and are pinned here too.
const PAIRS = [
  ['ISSUE_TYPES', 'issues', 'type'],
  ['PRIORITIES', 'issues', 'priority'],
  ['CODE_LINK_KINDS', 'code_links', 'kind'],
  ['CODE_LINK_PROVIDERS', 'code_links', 'provider'],
  ['CODE_LINK_STATES', 'code_links', 'state'],
];

for (const [tsName, sqlTable, sqlColumn] of PAIRS) {
  const where = `${sqlTable}.${sqlColumn}`;
  const fromSql = checkConstraint(sqlTable, sqlColumn);
  const fromTs = tsList(tsName);
  // A parser that finds nothing would pass every comparison below, which is the
  // way this class of check usually dies.
  check(`${where}: CHECK constraint found in the SQL`, Array.isArray(fromSql) && fromSql.length > 0,
    fromSql ? fromSql.join('|') : 'NOT FOUND');
  check(`${tsName}: list found in types.ts`, Array.isArray(fromTs) && fromTs.length > 0,
    fromTs ? fromTs.join('|') : 'NOT FOUND');
  if (!fromSql || !fromTs) continue;
  const a = [...fromSql].sort().join(',');
  const b = [...fromTs].sort().join(',');
  check(`${tsName} matches the ${where} CHECK constraint`, a === b,
    a === b ? `${fromTs.length} values` : `sql=[${a}] ts=[${b}]`);
}

if (failures) {
  console.log(`\nenum-parity-check: FAILED (${failures})`);
  console.log('The app validates against the TS lists (SQ-250). If they disagree with the');
  console.log('database, the API either refuses a value the DB accepts, or lets one through');
  console.log('to become a 500 with an empty body again.');
  process.exit(1);
}
console.log('\nenum-parity-check: OK');
