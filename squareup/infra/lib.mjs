/** Shared helpers for the infra scripts. No dependencies beyond fetch. */

export function env(name, { required = true } = {}) {
  const v = process.env[name];
  if (!v && required) {
    console.error(`missing ${name}. Run under \`doppler run -p squareup -c prd --\`.`);
    process.exit(1);
  }
  return v ?? null;
}

export async function cf(path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: {
      'X-Auth-Email': env('CLOUDFLARE_EMAIL'),
      'X-Auth-Key': env('CLOUDFLARE_API_KEY'),
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!body.success) {
    throw new Error(`cloudflare ${path}: ${JSON.stringify(body.errors ?? body).slice(0, 400)}`);
  }
  return body.result;
}

export async function netlify(path, init = {}) {
  const res = await fetch(`https://api.netlify.com/api/v1${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env('NETLIFY_TOKEN')}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`netlify ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? null : res.json();
}

/** The zone's custom-rules ruleset, which SquareUP shares with the other apps. */
export async function customRuleset(zoneId) {
  const sets = await cf(`/zones/${zoneId}/rulesets`);
  const found = sets.find((r) => r.phase === 'http_request_firewall_custom' && r.kind === 'zone');
  if (!found) throw new Error('no zone-level http_request_firewall_custom ruleset on this zone');
  return cf(`/zones/${zoneId}/rulesets/${found.id}`);
}

export const ok = (m) => console.log(`  ok    ${m}`);
export const changed = (m) => console.log(`  APPLY ${m}`);
export const drift = (m) => console.log(`  DRIFT ${m}`);
export const info = (m) => console.log(`  info  ${m}`);
