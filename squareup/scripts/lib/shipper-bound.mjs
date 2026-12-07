/**
 * A bounded replay for the event shipper (SQ-1753).
 *
 * squareup_audit lost every event up to id 140867, while the API still serves
 * them from id 1. Refilling that gap with the ordinary shipper would re-ship
 * everything after it too, duplicating the 91k events already in the index, and
 * would move the live cursor. So a replay takes an upper bound AND its own state
 * file, and the two are only accepted together.
 */

/**
 * Parse --until=<id> and --state=<file>. --until without --state, or a --state
 * that is the live cursor file, is refused.
 */
export function replayOptions(argv) {
  const val = (flag) => {
    const a = argv.find((x) => x.startsWith(`${flag}=`));
    return a == null ? null : a.slice(flag.length + 1);
  };
  const rawUntil = val('--until');
  const stateName = val('--state');
  if (rawUntil == null && stateName == null) return { until: null, stateName: null };
  if (rawUntil == null) return { error: '--state is only for a bounded replay; pass --until=<id> too' };
  if (!/^[1-9][0-9]*$/.test(rawUntil)) return { error: `--until must be a positive event id, got '${rawUntil}'` };
  if (!stateName) return { error: '--until needs its own --state=<file>, so a replay never moves the live cursor' };
  if (!/^[A-Za-z0-9._-]+\.json$/.test(stateName)) return { error: `--state must be a plain file name ending .json, got '${stateName}'` };
  if (stateName === 'squareup-caver-shipper.json') return { error: '--state must not be the live cursor file' };
  return { until: Number(rawUntil), stateName };
}

/**
 * Cut one served page at the bound. Unbounded (until == null) it is the page as
 * served. Bounded: ids past `until` are dropped, the cursor stops at `until`
 * once the page reaches it, and `done` says the replay is complete.
 */
export function boundBatch(events, cursor, until) {
  if (until == null) return { events, cursor, done: false };
  const kept = events.filter((e) => Number(e.id) <= until);
  const reached = kept.length < events.length || Number(cursor) >= until;
  return { events: kept, cursor: reached ? String(until) : cursor, done: reached };
}
