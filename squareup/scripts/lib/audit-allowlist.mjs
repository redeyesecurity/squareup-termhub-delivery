/**
 * Which dependency advisories the `npm audit` gate is allowed to carry, and the
 * pure review that decides whether a given audit report passes (SQ-1416 / #324).
 *
 * Why this exists. `ci.yml` used to run `npm audit --audit-level=high` directly.
 * That gate has one state and no memory, so the day npm's advisory feed picked
 * up GHSA-vfj7-8cjw-p6xm (braces stack-exhaustion DoS) every branch in the repo
 * went red at once, on an advisory with no patched version anywhere: npm's
 * latest braces is still 3.0.3 and the reported vulnerable range is `*`. The
 * only fix npm offers is `tailwindcss@4.3.3`, a semver major of a different
 * package. A gate that cannot be satisfied is not a gate, it is a stop, and the
 * pressure it creates is to delete the step.
 *
 * So the exception is written down instead, with the conditions that end it. The
 * gate still fails on every high or critical advisory that nobody has reviewed.
 * What it no longer does is fail on one that was reviewed, found unreachable
 * from the deployed app, and has nothing to bump to.
 *
 * The part that matters is that an entry here cannot rot quietly. `reviewAudit`
 * fails the build when an exception's `reviewBy` passes, when a non-breaking fix
 * appears (the reason it was granted was that there was nothing to bump to, so
 * the moment there is, the exception is void), when a `development` exception
 * starts showing up in the production dependency tree, and when an entry stops
 * matching anything at all. Each of those is a silent failure otherwise: the
 * exception outliving its reason is exactly how a suppression file becomes a
 * list of vulnerabilities nobody looks at.
 */

/**
 * Severities the gate acts on, matching the `--audit-level=high` it replaced.
 * Anything below this is reported by `npm audit` and ignored here.
 */
export const GATED_SEVERITIES = ['high', 'critical'];

/**
 * Reviewed exceptions. An entry is a claim by a person or an agent that the
 * advisory was looked at, plus the conditions under which that review stops
 * being true. Keep the prose: the next reader needs the reasoning, not the id.
 *
 * @type {{advisory:string,package:string,severity:string,scope:'development'|'production',reviewBy:string,issue:number,why:string,unblocks:string}[]}
 */
export const allowlist = [
];

/** `YYYY-MM-DD` as a UTC date, so the gate does not depend on runner timezone. */
function parseReviewBy(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))) return null;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(at) ? null : at;
}

/** GHSA id out of an advisory url, the one stable human-legible key npm gives. */
export function advisoryId(url) {
  const m = /\/advisories\/(GHSA-[0-9a-z-]+)/i.exec(String(url ?? ''));
  return m ? m[1] : '';
}

/**
 * Every ROOT advisory in an `npm audit --json` report, at a gated severity.
 *
 * `vulnerabilities[name].via` mixes two kinds of entry: an object is the
 * advisory itself, a string is the name of another vulnerable package that
 * pulls this one in. Only the objects are findings. The string ones (chokidar,
 * micromatch, fast-glob and tailwindcss all say `via: ["braces"]`) are the same
 * finding counted again along the dependency path, so reviewing them separately
 * would mean four allowlist entries for one defect.
 */
export function rootAdvisories(report) {
  const out = [];
  for (const [name, entry] of Object.entries(report?.vulnerabilities ?? {})) {
    for (const via of entry?.via ?? []) {
      if (typeof via !== 'object' || via === null) continue;
      if (!GATED_SEVERITIES.includes(via.severity)) continue;
      out.push({
        id: advisoryId(via.url),
        url: via.url ?? '',
        package: via.name ?? name,
        reportedUnder: name,
        severity: via.severity,
        title: via.title ?? '',
        range: via.range ?? '',
        fixAvailable: entry?.fixAvailable,
      });
    }
  }
  return out;
}

/**
 * True when npm is offering a fix that does not require a major upgrade, which
 * is the condition every exception here is granted against. `fixAvailable` is
 * `false` when there is nothing, `true` when the direct dependency range
 * already covers it, and an object naming the package to move to otherwise.
 */
export function hasNonBreakingFix(fixAvailable) {
  if (fixAvailable === true) return true;
  if (!fixAvailable || typeof fixAvailable !== 'object') return false;
  return fixAvailable.isSemVerMajor !== true;
}

/**
 * Review an audit report against the allowlist. Pure: the two reports and the
 * clock are arguments, so every branch is exercised by
 * `scripts/audit-allowlist-check.mjs` without a vulnerable tree or a registry.
 *
 * @param {object}   a
 * @param {object}   a.report      `npm audit --json` over the whole tree
 * @param {object}   a.prodReport  `npm audit --omit=dev --json`, the deployed tree
 * @param {object[]} [a.allowlist] defaults to the reviewed exceptions above
 * @param {Date}     a.now
 * @returns {{failures:{advisory:string,reason:string,detail:string}[],accepted:object[]}}
 */
export function reviewAudit({ report, prodReport, allowlist: entries = allowlist, now }) {
  const failures = [];
  const accepted = [];
  const fail = (advisory, reason, detail) => failures.push({ advisory, reason, detail });

  const byId = new Map();
  for (const entry of entries) {
    if (byId.has(entry.advisory)) {
      fail(entry.advisory, 'duplicate allowlist entry', 'two entries review the same advisory; keep one');
      continue;
    }
    byId.set(entry.advisory, entry);
  }

  const prodIds = new Set(rootAdvisories(prodReport).map((a) => a.id));
  const matched = new Set();

  for (const advisory of rootAdvisories(report)) {
    const where = `${advisory.package}@${advisory.range} (${advisory.severity}): ${advisory.title}`;

    if (!advisory.id) {
      fail(advisory.url || advisory.package, 'advisory has no GHSA id',
        `${where}; cannot be reviewed by id, so it cannot be excepted`);
      continue;
    }

    const entry = byId.get(advisory.id);
    if (!entry) {
      fail(advisory.id, 'not reviewed', `${where}; ${advisory.url}`);
      continue;
    }
    matched.add(advisory.id);

    if (entry.package !== advisory.package) {
      fail(advisory.id, 'allowlist entry names the wrong package',
        `entry says ${entry.package}, npm reports ${advisory.package}`);
      continue;
    }

    const reviewBy = parseReviewBy(entry.reviewBy);
    if (reviewBy === null) {
      fail(advisory.id, 'allowlist entry has no usable reviewBy',
        `want YYYY-MM-DD, got ${JSON.stringify(entry.reviewBy)}`);
      continue;
    }
    if (now.getTime() >= reviewBy) {
      fail(advisory.id, 'exception expired',
        `reviewed until ${entry.reviewBy}, which has passed; re-review it on #${entry.issue} `
        + 'and either fix it or move the date with a reason');
      continue;
    }

    if (hasNonBreakingFix(advisory.fixAvailable)) {
      const fix = advisory.fixAvailable === true
        ? 'the declared dependency range already covers a patched version'
        : `${advisory.fixAvailable.name}@${advisory.fixAvailable.version}`;
      fail(advisory.id, 'a fix exists now, so the exception is void',
        `${fix}; the exception was granted because there was nothing to bump to. Upgrade and delete the entry`);
      continue;
    }

    if (entry.scope === 'development' && prodIds.has(advisory.id)) {
      fail(advisory.id, 'excepted as development-only but it is in the production tree',
        `npm audit --omit=dev now reports ${advisory.package}; the reachability half of the review no longer holds`);
      continue;
    }

    accepted.push({ ...advisory, entry });
  }

  for (const entry of entries) {
    if (matched.has(entry.advisory)) continue;
    if (failures.some((f) => f.advisory === entry.advisory)) continue;
    fail(entry.advisory, 'stale allowlist entry',
      `npm audit no longer reports it for ${entry.package}; delete the entry so the list stays readable`);
  }

  return { failures, accepted };
}
