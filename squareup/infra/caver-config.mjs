/**
 * Caver collection constants, split out so the shipper and the checks can import
 * them without the rest of infra (same shape as `backups-config.mjs`).
 *
 * This is the SquareUP half of SQ-487: the index, sourcetype and retention that
 * SquareUP's logs land in on the Caver side, declared here rather than being
 * whatever the shipper happened to hardcode. `scripts/caver-policy.mjs` renders
 * it into the two environment values a Caver operator sets on the collector
 * host, so the policy is copied from this file rather than retyped.
 *
 * Until this, everything went to `index=dev_workflow`, the shared demo lake,
 * with no retention window at all. Three things were wrong with that. Caver
 * deletes data per INDEX, so SquareUP could not have a retention policy of its
 * own while sharing one. An unlimited window is the safe default in Caver and
 * the wrong one for a log stream that grows forever. And a search for "who
 * claimed what" had to filter a lake it shared with every other demo source.
 */

/**
 * Two indexes, not one, because the retention unit in Caver is the index
 * (`internal/lake/retention.go`, `DaysForIndex`). The audit trail and the
 * application logs want very different windows, and one index would force the
 * choice between aging out the trail early and paying to keep request logs for
 * a year. So the split is the retention policy, not taxonomy for its own sake.
 */
export const indexes = {
  /**
   * Every mutation SquareUP records: transitions, claims, comments, grants, key
   * mints, sign-in outcomes. 400 days matches `backups.retentionDays.monthly`,
   * so the searchable trail of what happened and the restorable database that
   * happened to it cover the same window. A trail that expires first leaves a
   * recoverable database nobody can explain.
   */
  squareup_audit: {
    retentionDays: 400,
    what: 'the SquareUP audit trail: one record per mutation',
  },
  /**
   * Operational logs: request lines from the app (SQ-484, SQ-485) and the
   * Postgres side (SQ-486). High volume, useful while an incident is live and
   * for the retro after it, not for a year.
   */
  squareup_ops: {
    retentionDays: 30,
    what: 'SquareUP application and database logs',
  },
};

/**
 * The streams SquareUP ships, keyed by the name a shipper asks for. One
 * sourcetype each, all under the `squareup:` namespace so a Caver search can
 * select exactly SquareUP's data and nothing else can land in it by accident.
 *
 * They were declared here before their shippers existed on purpose: this file
 * is the landing zone for the whole epic (SQ-483), and a stream that arrives
 * before its index has a policy gets the unlimited default and nobody notices.
 *
 * WHICH IS WHY `schedule` IS HERE AND NOT ONLY IN A PLIST (#205). This file
 * said all three streams shipped for a year while two of them had never run
 * once: `caver-app-shipper.mjs` had no launchd job and no state file, so its
 * cursor was still 0 and no `app_logs` row had ever reached the lake. Nothing
 * contradicted the claim, because a shipper that is never invoked logs nothing,
 * ships nothing and cannot trip its own stall alarm either. A written shipper
 * and a running one look identical from in here.
 *
 * So a stream now names the launchd job that runs it, or says in `unscheduled`
 * why nothing does and where that is tracked, and
 * `scripts/shipper-schedule-check.mjs` holds the two to each other: the named
 * job has to exist in `tools/launchd/` and has to invoke that stream's script.
 * Claiming a stream is live is no longer free.
 */
export const streams = {
  event: {
    index: 'squareup_audit',
    sourcetype: 'squareup:event',
    ships: 'SQ-15, live: scripts/caver-shipper.mjs',
    script: 'caver-shipper.mjs',
    schedule: 'ai.etairos.squareup-caver-shipper',
  },
  app: {
    index: 'squareup_ops',
    sourcetype: 'squareup:app',
    ships: 'SQ-484 and SQ-485, live: scripts/caver-app-shipper.mjs',
    script: 'caver-app-shipper.mjs',
    schedule: 'ai.etairos.squareup-caver-app-shipper',
  },
  postgres: {
    index: 'squareup_ops',
    sourcetype: 'squareup:postgres',
    ships: 'SQ-486, live: scripts/caver-postgres-shipper.mjs',
    script: 'caver-postgres-shipper.mjs',
    /**
     * Scheduled since #352 (2026-11-12). It sat unscheduled because the
     * Management API token was not in the squareup secrets. It now borrows the
     * account-wide SUPABASE_ACCESS_TOKEN from OpenBao ai-context at run time
     * (see the plist), and reads Supabase's current `logs` endpoint (the old
     * `logs.all` answers 410).
     */
    schedule: 'ai.etairos.squareup-caver-postgres-shipper',
  },
};

export const caver = {
  indexes,
  streams,
  /** `source` on every record, whichever stream wrote it. */
  source: 'squareup',
  /**
   * Caver clamps an enabled retention window UP to this floor
   * (`defaultRetentionMinDays`, `internal/lake/retention.go`), so a window
   * shorter than a week is not the window you asked for and nothing says so.
   * Declaring the floor here lets the check catch that at review time.
   */
  retentionMinDays: 7,
  /**
   * The index everything went to before SQ-487. Named so the check can assert
   * nothing routes back into it, which is the one regression that would look
   * like success: records keep landing, searches keep returning rows, and the
   * retention policy silently stops applying.
   */
  sharedIndexBefore: 'dev_workflow',
  /**
   * The Caver-side environment this policy is written to. Values live in the
   * operator's config on the collector host, never here.
   *
   * `CAVER_LAKE_OVERRIDES` is the indexes.conf layer and takes precedence over
   * `CAVER_LAKE_RETENTION_OVERRIDES`, the older per-index day map. Both are
   * rendered because a collector that has not taken the newer key still honours
   * the older one, and the two agreeing costs nothing.
   */
  policyEnv: {
    lakeOverrides: 'CAVER_LAKE_OVERRIDES',
    retentionOverrides: 'CAVER_LAKE_RETENTION_OVERRIDES',
  },
  /** Doppler names the shipper reads. Values never appear in this repository. */
  secretNames: {
    shipperKey: 'SQUAREUP_KEY_CAVER_SHIPPER',
    heldUrl: 'CAVER_HELD_URL',
    heldToken: 'CAVER_HELD_TOKEN',
    gatewayCaPem: 'CAVER_GATEWAY_CA_PEM',
  },
};
