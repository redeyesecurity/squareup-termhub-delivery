/**
 * The backup bucket, declared and reconciled. Idempotent: creates what is
 * missing, leaves what matches, and never loosens a setting that is stricter
 * than declared.
 */
import {
  CreateBucketCommand, GetBucketLifecycleConfigurationCommand, GetPublicAccessBlockCommand,
  HeadBucketCommand, PutBucketEncryptionCommand, PutBucketLifecycleConfigurationCommand,
  PutPublicAccessBlockCommand, S3Client,
} from '@aws-sdk/client-s3';
import { lifecycleRules } from '../scripts/lib/backup-tiers.mjs';

export async function ensureBackupBucket(cfg, { ok, changed }) {
  // Nothing to reconcile in S3 when backups are local (AWS is gone, 2026-11-24).
  if (cfg.backend !== 's3') { ok(`backup backend is ${cfg.backend}, S3 bucket not reconciled`); return; }
  const s3 = new S3Client({ region: cfg.region });
  const Bucket = cfg.bucket;

  let exists = true;
  try { await s3.send(new HeadBucketCommand({ Bucket })); }
  catch (e) { if (e?.$metadata?.httpStatusCode === 404 || e?.name === 'NotFound') exists = false; else throw e; }
  if (!exists) {
    await s3.send(new CreateBucketCommand({ Bucket }));
    changed(`bucket ${Bucket} created in ${cfg.region}`);
  } else {
    ok(`bucket ${Bucket}`);
  }

  // Nothing in this bucket is ever public. Belt and braces: the objects are
  // client-encrypted too, but a public listing of backup names is still a leak.
  const want = { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true };
  let have = null;
  try { have = (await s3.send(new GetPublicAccessBlockCommand({ Bucket }))).PublicAccessBlockConfiguration; } catch { /* unset */ }
  if (!have || Object.keys(want).some((k) => have[k] !== true)) {
    await s3.send(new PutPublicAccessBlockCommand({ Bucket, PublicAccessBlockConfiguration: want }));
    changed('public access blocked');
  } else ok('public access blocked');

  await s3.send(new PutBucketEncryptionCommand({
    Bucket,
    ServerSideEncryptionConfiguration: { Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
  }));
  ok('server-side encryption on');

  // Generated from the tier config rather than written out here, so a tier
  // added to backups-config cannot arrive without an expiry and accumulate
  // forever. lifecycleRules throws on a tier with no whole-day retention.
  const rules = lifecycleRules(cfg);
  const summary = Object.keys(cfg.prefixes).map((t) => `${t} ${cfg.retentionDays[t]}d`).join(', ');
  let current = [];
  try { current = (await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket }))).Rules ?? []; } catch { /* none yet */ }
  // Both directions. The old comparison only asked whether every declared rule
  // was present, so a rule left over from a retired tier stayed enabled on the
  // bucket and reported as matching.
  const matches = (r, c) => c.ID === r.ID && c.Status === 'Enabled'
    && c.Expiration?.Days === r.Expiration?.Days && c.Filter?.Prefix === r.Filter?.Prefix;
  const same = rules.length === current.length
    && rules.every((r) => current.some((c) => matches(r, c)));
  if (!same) {
    await s3.send(new PutBucketLifecycleConfigurationCommand({ Bucket, LifecycleConfiguration: { Rules: rules } }));
    changed(`lifecycle: ${summary}`);
  } else ok(`lifecycle: ${summary}`);
}
