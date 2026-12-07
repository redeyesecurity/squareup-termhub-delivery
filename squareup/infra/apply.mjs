#!/usr/bin/env node
/**
 * Bring the live edge and hosting config in line with infra/config.mjs.
 * Idempotent: run it as often as you like. It only ever touches records and
 * rules that SquareUP declares, matched by name or description, so the other
 * apps sharing this zone are never disturbed.
 *
 *   doppler run -p squareup -c prd -- node infra/apply.mjs
 */
import { backups, dns, secrets, site, wafRules, webhooks } from './config.mjs';
import { ensureBackupBucket } from './backups.mjs';
import { cf, changed, customRuleset, env, netlify, ok } from './lib.mjs';

const zoneId = env('CLOUDFLARE_ZONE_ID');
const siteId = process.env.NETLIFY_SITE_ID ?? site.netlifySiteId;
const accountId = process.env.NETLIFY_ACCOUNT_ID ?? site.netlifyAccountId;

console.log('secrets');
const missing = secrets.required.filter((n) => !process.env[n]);
if (missing.length) {
  console.error(`  MISSING ${missing.join(', ')} in Doppler ${secrets.doppler.project}/${secrets.doppler.config}`);
  process.exit(1);
}
ok(`${secrets.required.length} required present`);

console.log('dns');
const records = await cf(`/zones/${zoneId}/dns_records?per_page=100`);
for (const want of dns) {
  const fqdn = `${want.name}.${site.cloudflareZone}`;
  const have = records.find((r) => r.name === fqdn && r.type === want.type);
  const body = JSON.stringify(want);
  if (!have) {
    await cf(`/zones/${zoneId}/dns_records`, { method: 'POST', body });
    changed(`${fqdn} created`);
  } else if (have.content !== want.content || have.proxied !== want.proxied) {
    await cf(`/zones/${zoneId}/dns_records/${have.id}`, { method: 'PUT', body });
    changed(`${fqdn} updated`);
  } else {
    ok(`${fqdn} -> ${want.content} (proxied ${want.proxied})`);
  }
}

// `tag` and `adopts` are ours, for matching. Cloudflare rejects unknown fields,
// so neither goes over the wire.
const rulePayload = ({ tag, adopts, ...rule }) => rule;

console.log('cloudflare waf');
const ruleset = await customRuleset(zoneId);
for (const want of wafRules) {
  // Match on the tag first. Matching on description alone meant that editing the
  // prose of a rule created a second one and left the original in place, which
  // for a skip rule leaves the more permissive version applying while the run
  // reports success (SQ-256).
  //
  // The tag cannot find a rule that predates it, so `adopts` names the exact
  // descriptions this rule has already been deployed under and the first apply
  // PATCHes the live rule instead of creating a second. A fallback that only
  // compared against the NEW description would never match an old rule, which
  // is the duplicate this exists to prevent, on the one run it matters.
  const have =
    (want.tag && ruleset.rules?.find((r) => r.description?.startsWith(`[${want.tag}]`))) ||
    ruleset.rules?.find((r) => r.description === want.description) ||
    ruleset.rules?.find((r) => want.adopts?.includes(r.description));
  if (!have) {
    await cf(`/zones/${zoneId}/rulesets/${ruleset.id}/rules`, { method: 'POST', body: JSON.stringify(rulePayload(want)) });
    changed(`rule created: ${want.description.slice(0, 60)}…`);
  } else if (
    have.expression !== want.expression ||
    have.action !== want.action ||
    have.enabled !== want.enabled ||
    have.description !== want.description
  ) {
    await cf(`/zones/${zoneId}/rulesets/${ruleset.id}/rules/${have.id}`, { method: 'PATCH', body: JSON.stringify(rulePayload(want)) });
    changed(`rule updated: ${want.description.slice(0, 60)}…`);
  } else {
    ok(`rule in sync: ${want.description.slice(0, 60)}…`);
  }
}

console.log('netlify site');
const current = await netlify(`/sites/${siteId}`);
if (current.custom_domain !== site.host) {
  await netlify(`/sites/${siteId}`, { method: 'PATCH', body: JSON.stringify({ custom_domain: site.host, force_ssl: true }) });
  changed(`custom domain -> ${site.host}`);
} else {
  ok(`custom domain ${site.host}`);
}

console.log('netlify env');
const live = await netlify(`/accounts/${accountId}/env?site_id=${siteId}`);
const liveByKey = new Map(live.map((v) => [v.key, v]));
for (const key of secrets.runtime) {
  const value = process.env[key];
  if (!value) { ok(`${key} not set locally, left alone`); continue; }
  const existing = liveByKey.get(key);
  const same = existing?.values?.some((v) => v.value === value);
  if (same) { ok(`${key} in sync`); continue; }
  const payload = [{ key, scopes: ['builds', 'functions', 'runtime'], values: [{ context: 'all', value }] }];
  if (existing) {
    // PUT replaces the whole variable. PATCH is per-context and rejects `all`
    // with a 422, which went unnoticed until the first time a value actually
    // changed (#19): every earlier run had only ever created variables.
    await netlify(`/accounts/${accountId}/env/${key}?site_id=${siteId}`, {
      method: 'PUT',
      body: JSON.stringify(payload[0]),
    });
    changed(`${key} updated`);
  } else {
    await netlify(`/accounts/${accountId}/env?site_id=${siteId}`, { method: 'POST', body: JSON.stringify(payload) });
    changed(`${key} created`);
  }
}

console.log('backup bucket');
await ensureBackupBucket(backups, { ok, changed });

console.log('github webhooks');
// SQUAREUP_GITHUB_TOKEN first, GITHUB_TOKEN second. The workflow's own
// GITHUB_TOKEN is scoped to THIS repository, so it can reconcile the hook on
// redeye_squareup and nothing else; every other declared repo needs a token
// with `admin:repo_hook` across the org. Preferring the PAT is what makes the
// rest of the list appliable at all (SQ-943).
const ghToken = process.env.SQUAREUP_GITHUB_TOKEN ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
if (!ghToken) {
  ok('no GitHub token in scope, webhooks left alone');
} else {
  const gh = (path, init = {}) => fetch(`https://api.github.com${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json', ...(init.headers ?? {}) },
  });
  for (const want of webhooks) {
    const config = {
      url: want.url,
      content_type: want.contentType,
      insecure_ssl: '0',
      ...(process.env[want.secretName] ? { secret: process.env[want.secretName] } : {}),
    };
    const res = await gh(`/repos/${want.repo}/hooks`);
    if (!res.ok) {
      // Named, not swallowed. Listing hooks needs admin on the repo, so a 403
      // or 404 here is almost always reach rather than absence, and the old
      // code's `hooks = []` turned that into "create it", then into a failed
      // create reported as ok. A repo this token cannot administer is a repo
      // somebody has to grant, and saying which one is the whole value.
      ok(`${want.repo}: cannot read hooks (${res.status}), left alone`);
      continue;
    }
    const hooks = await res.json();
    const have = Array.isArray(hooks) ? hooks.find((h) => h.config?.url === want.url) : null;
    if (!have) {
      const created = await gh(`/repos/${want.repo}/hooks`, {
        method: 'POST',
        body: JSON.stringify({ name: 'web', active: true, events: want.events, config }),
      });
      created.ok ? changed(`${want.repo}: webhook created`) : ok(`${want.repo}: webhook not created (${created.status}), left alone`);
      continue;
    }
    // An existing hook is reconciled, not just reported. It used to be enough
    // that SOMETHING pointed at the URL, so a hook subscribed to `push` alone,
    // or left inactive, read as applied and delivered nothing this receiver
    // could use.
    //
    // UNION, never replace. The declared list is a minimum: caver-go's hook
    // carries `check_suite` and caver-collector's `check_run` + `check_suite`
    // for the merge train, and sending `events: want.events` would delete them
    // and take the gate with it. Anything a repo subscribes to beyond the
    // declaration is left alone.
    const live = have.events ?? [];
    const missing = want.events.filter((e) => !live.includes(e));
    if (missing.length || !have.active) {
      const patched = await gh(`/repos/${want.repo}/hooks/${have.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: true, events: [...new Set([...live, ...want.events])], config }),
      });
      patched.ok
        ? changed(`${want.repo}: webhook ${have.id} reconciled (${missing.join(', ') || 'reactivated'})`)
        : ok(`${want.repo}: webhook ${have.id} not reconciled (${patched.status}), left alone`);
      continue;
    }
    ok(`${want.repo}: webhook ${have.id} -> ${want.url}`);
  }
}

console.log('\napply complete');
