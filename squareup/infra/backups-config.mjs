/** Backup constants, split out so scripts can import them without the rest of infra. */
export const backups = {
  /**
   * Where artefacts are kept (#432). AWS is gone (2026-11-24: "everything stays
   * local now"), so the default is a directory. "s3" still works, behind an
   * explicit SQUAREUP_BACKUP_BACKEND=s3, and nothing about the bucket was removed.
   */
  backend: 'local',
  backendEnvName: 'SQUAREUP_BACKUP_BACKEND',
  /** The local root, on the DS1520 as the job sees it from the host. Inside the tools container it is mounted at /local and passed as --local-dir. */
  localRoot: '/volume1/docker/squareup-backup/local',
  localDirEnvName: 'SQUAREUP_BACKUP_LOCAL_DIR',
  /** An optional second directory every artefact is also written to (a second volume). Unset means no second copy. Comma separated. */
  copyDirEnvName: 'SQUAREUP_BACKUP_COPY_DIR',
  /** How often the job runs. The DS1520 task is daily (#401), so the freshness alarm waits runEveryHours plus slack, not three hours. */
  runEveryHours: 24,
  bucket: 'squareup-backups-473724155364',
  region: 'us-east-1',
  /**
   * Three tiers, one job. The hourly tier is the RPO (SQ-342: one hour, not a
   * day); daily and monthly are the history, and an hourly run writes those too
   * when the period has none yet. Which artefacts a given run produces is
   * decided in scripts/lib/backup-tiers.mjs and asserted without a bucket.
   */
  prefixes: { hourly: 'hourly/', daily: 'daily/', monthly: 'monthly/' },
  /** Whole days: S3 lifecycle expiry has no finer unit, and the local pruner (scripts/lib/backup-retention.mjs) uses the same numbers. */
  retentionDays: { hourly: 2, daily: 35, monthly: 400 },
  /** Client-side AES-256-GCM before upload; SSE-S3 on the bucket as well. */
  encryptionKeyName: 'SQUAREUP_BACKUP_KEY',
  /** Dumps run as the owner; the app role cannot read pg_catalog widely enough and should not. */
  dumpUrlName: 'SQUAREUP_MIGRATION_URL',
  /** The identity that reports each run to #main. */
  reporterKeyName: 'SQUAREUP_KEY_SQUAREUP_COPPER_15',
};
