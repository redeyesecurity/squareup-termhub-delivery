#!/usr/bin/env node
/**
 * Read-only drift check: does the live config still match infra/config.mjs?
 * Exits non-zero on drift, so it can gate a deploy or run on a schedule.
 *
 *   doppler run -p squareup -c prd -- node infra/check.mjs
 */
import { backups, dns, secrets, site, wafRules, webhooks } from './config.mjs';
import { GetBucketLifecycleConfigurationCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { cf, customRuleset, drift, env, info, netlify, ok } from './lib.mjs';

const zoneId = env('CLOUDFLARE_ZONE_ID');
const siteId = process.env.NETLIFY_SITE_ID ?? site.netlifySiteId;
const accountId = process.env.NETLIFY_ACCOUNT_ID ?? site.netlifyAccountId;
let bad = 0;

console.log('secrets');
for (const name of secrets.required) {
  if (process.env[name]) ok(name); else { drift(`${name} missing`); bad++; }
}
// Not drift: an optional secret is allowed to be unset, and several fail
// closed or fall back on purpose when it is (SQ-1224). But "allowed to be
// unset" is how SQUAREUP_GITHUB_TOKEN stayed unset for a quarter without
// anyone noticing the outbound close and the webhook reconcile were both
// skipping every run: nothing printed the name anywhere. This does not gate
// the deploy, it only makes the gap visible on every run instead of only to
// somebody who already knew to check Doppler.
const unsetOptional = secrets.optional.filter((name) => !process.env[name]);
if (unsetOptional.length) info(`optional, unset: ${unsetOptional.join(', ')}`);

console.log('dns');
const records = await cf(`/zones/${zoneId}/dns_records?per_page=100`);
for (const want of dns) {
  const fqdn = `${want.name}.${site.cloudflareZone}`;
  const have = records.find((r) => r.name === fqdn && r.type === want.type);
  if (!have) { drift(`${fqdn} missing`); bad++; }
  else if (have.content !== want.content) { drift(`${fqdn} -> ${have.content}, expected ${want.content}`); bad++; }
  else if (have.proxied !== want.proxied) { drift(`${fqdn} proxied=${have.proxied}, expected ${want.proxied}`); bad++; }
  else ok(`${fqdn} -> ${have.content}`);
}

console.log('cloudflare waf');
const ruleset = await customRuleset(zoneId);
for (const want of wafRules) {
  // The same three-step match apply.mjs uses, in the same order, because a
  // checker that finds a rule by a different key than the applier reports on a
  // different rule. A live rule under an old description is DRIFTED, not
  // missing, and calling it missing invites somebody to create the duplicate
  // this whole mechanism exists to avoid (SQ-256).
  const have =
    (want.tag && ruleset.rules?.find((r) => r.description?.startsWith(`[${want.tag}]`))) ||
    ruleset.rules?.find((r) => r.description === want.description) ||
    ruleset.rules?.find((r) => want.adopts?.includes(r.description));
  if (!have) { drift(`rule missing: ${want.description.slice(0, 60)}…`); bad++; }
  else if (have.expression !== want.expression) { drift(`expression drifted: ${want.description.slice(0, 60)}…`); bad++; }
  else if (have.action !== want.action || have.enabled !== want.enabled) { drift(`action/enabled drifted: ${want.description.slice(0, 50)}…`); bad++; }
  else if (have.description !== want.description) { drift(`description drifted: ${want.description.slice(0, 55)}…`); bad++; }
  else ok(`${want.action}: ${want.description.slice(0, 58)}…`);
}

console.log('netlify');
const current = await netlify(`/sites/${siteId}`);
if (current.custom_domain !== site.host) { drift(`custom domain ${current.custom_domain}, expected ${site.host}`); bad++; }
else ok(`custom domain ${site.host}`);

const live = await netlify(`/accounts/${accountId}/env?site_id=${siteId}`);
const liveKeys = new Set(live.map((v) => v.key));
for (const key of secrets.runtime) {
  if (!process.env[key]) continue;
  if (liveKeys.has(key)) ok(`${key} present on site`); else { drift(`${key} missing on site`); bad++; }
}
for (const key of liveKeys) {
  if (!secrets.runtime.includes(key)) { drift(`${key} on the site but not declared in infra/config.mjs`); bad++; }
}

console.log('backup bucket');
// Only an s3 backend has a bucket to check. Backups are local now (AWS is gone,
// 2026-11-24), so with backend 'local' there is nothing in S3 to reconcile.
// Gating on a stray AWS_ACCESS_KEY_ID instead let an invalid leftover key turn a
// HeadBucket error into permanent "drift" that stopped every deploy for days.
if (backups.backend === 's3' && process.env.AWS_ACCESS_KEY_ID) {
  const s3 = new S3Client({ region: backups.region });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: backups.bucket }));
    ok(`bucket ${backups.bucket}`);
    const lc = (await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket: backups.bucket }))).Rules ?? [];
    const daily = lc.find((r) => r.ID === 'daily')?.Expiration?.Days;
    const monthly = lc.find((r) => r.ID === 'monthly')?.Expiration?.Days;
    if (daily === backups.retentionDays.daily && monthly === backups.retentionDays.monthly) ok(`lifecycle daily ${daily}d, monthly ${monthly}d`);
    else { drift(`lifecycle is daily ${daily}d / monthly ${monthly}d, expected ${backups.retentionDays.daily}/${backups.retentionDays.monthly}`); bad++; }
  } catch (e) { drift(`bucket ${backups.bucket}: ${e.name ?? e.message}`); bad++; }
} else {
  ok(`backup backend is ${backups.backend}, S3 bucket not checked`);
}

console.log('github webhooks');
// The webhook was the one thing apply.mjs created that nothing checked, which
// is how ETAIROS_CRM went a month with no hook while the config claimed
// delivery was handled (SQ-943). A missing or half-subscribed hook is drift
// like any other: it reds this run instead of being noticed by a person
// wondering why their work never reached the board.
const hookToken = process.env.SQUAREUP_GITHUB_TOKEN ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
if (!hookToken) {
  ok('no GitHub token in scope, webhooks not checked');
} else {
  for (const want of webhooks) {
    const res = await fetch(`https://api.github.com/repos/${want.repo}/hooks`, {
      headers: { Authorization: `Bearer ${hookToken}`, Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) {
      // Reach, not absence. Listing hooks needs admin on the repo, so calling
      // an unreadable repo "missing" would red every run on a token that was
      // never granted it and train people to ignore this section.
      ok(`${want.repo}: cannot read hooks (${res.status}), not checked`);
      continue;
    }
    const hooks = await res.json();
    const have = Array.isArray(hooks) ? hooks.find((h) => h.config?.url === want.url) : null;
    if (!have) { drift(`${want.repo}: no webhook -> ${want.url}`); bad++; continue; }
    const missing = want.events.filter((e) => !(have.events ?? []).includes(e));
    if (!have.active) { drift(`${want.repo}: webhook ${have.id} is inactive`); bad++; }
    else if (missing.length) { drift(`${want.repo}: webhook ${have.id} not subscribed to ${missing.join(', ')}`); bad++; }
    else ok(`${want.repo}: webhook ${have.id} -> ${want.url}`);
  }
}

console.log(bad ? `\n${bad} item(s) drifted from infra/config.mjs` : '\nlive config matches the repo');
process.exit(bad ? 1 : 0);
