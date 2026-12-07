import Link from 'next/link';
import { headers } from 'next/headers';
import { createKeyAction, registerAgentAction, revokeKeyAction } from '@/app/actions';
import { keyableActors } from '@/lib/agents';
import { q } from '@/lib/db';
import { requireActor } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Panel, timeAgo } from '@/components/ui';
import { CopyOnce } from '@/components/CopyOnce';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'API keys' };

export default async function ApiKeysPage({
  searchParams,
}: { searchParams: Promise<{ new?: string; agent?: string; as?: string; e?: string }> }) {
  const actor = await requireActor('/settings/api-keys');
  // The instance's own address, for the copy-paste examples: the configured
  // public URL, else the host this request came in on.
  const hdrs = await headers();
  const host = hdrs.get('x-forwarded-host') ?? hdrs.get('host');
  const base = (process.env.SQUAREUP_PUBLIC_URL ?? '').replace(/\/+$/, '')
    || (host ? `${hdrs.get('x-forwarded-proto') ?? 'https'}://${host}` : 'https://your-squareup-host');
  const { new: fresh, agent: registered, as: boundTo, e: keyError } = await searchParams;

  const [keys, actors] = await Promise.all([
    q<{
      id: string; name: string; prefix: string; scopes: string[]; created_at: string;
      last_used_at: string | null; expires_at: string | null; revoked_at: string | null;
      handle: string; display_name: string; kind: string;
      created_by: string | null; unattested: boolean;
    }>(
      `select k.id, k.name, k.prefix, k.scopes, k.created_at, k.last_used_at, k.expires_at, k.revoked_at,
              a.handle, a.display_name, a.kind,
              b.handle as created_by,
              (k.created_by is null or k.created_by = k.actor_id) as unattested
         from squareup.api_keys k join squareup.actors a on a.id = k.actor_id
         left join squareup.actors b on b.id = k.created_by
        ${actor.is_admin ? '' : 'where k.actor_id = $1'}
        order by k.revoked_at nulls first, k.created_at desc`,
      actor.is_admin ? [] : [actor.id]),
    keyableActors(actor),
  ]);
  const keyEnvName = registered ? `SQUAREUP_KEY_${registered.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}` : null;

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Machine surface"
        title="API keys"
        subtitle="Agents authenticate with these. SquareUP stores only a sha256 hash, so a key is shown exactly once."
        actions={<Link href="/api-docs" className="btn btn-glass">API docs</Link>}
      />

      {keyError && (
        <p className="mb-4 rounded-lg px-3 py-2 text-xs"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {keyError}
        </p>
      )}

      {fresh && (
        <div className="mb-5">
          {/* A key is shown once, so this is the only moment its binding is
              visible. A key bound to the wrong actor looked identical here,
              which is how a bot ended up authenticating as a person (#41). */}
          {!registered && boundTo && (
            <p className="mb-2 text-[12.5px]">
              This key acts as <span className="mono font-medium">{boundTo}</span>. Its{' '}
              <span className="mono">/me</span> returns that actor, and everything it does is attributed there.
            </p>
          )}
          {registered && (
            <p className="mb-2 text-[12.5px]">
              Registered <span className="mono font-medium">{registered}</span>. Put the key in your secrets store as{' '}
              <span className="mono">{keyEnvName}</span>; the agent reads it from there and never mints its own.
            </p>
          )}
          <CopyOnce value={fresh} />
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Panel title={`Keys (${keys.length})`} pad={false}>
          {keys.length === 0 && <p className="px-4 py-8 text-center text-[12px] text-faint">No keys yet.</p>}
          {keys.map((k) => {
            const dead = Boolean(k.revoked_at) || (k.expires_at ? new Date(k.expires_at) < new Date() : false);
            return (
              <div key={k.id} className={`flex flex-wrap items-center gap-2.5 border-b hairline px-4 py-3 last:border-b-0 ${dead ? 'opacity-50' : ''}`}>
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium">{k.name}</p>
                  <p className="mono text-[11px] text-faint">
                    {k.prefix}… · {k.handle} ({k.kind}) ·{' '}
                    {k.created_by ? `issued by ${k.created_by}` : 'no recorded issuer'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1">
                  {k.scopes.map((s) => <span key={s} className="chip" style={{ fontSize: '0.5625rem' }}>{s}</span>)}
                  {!k.revoked_at && k.unattested && (
                    <span
                      className="chip"
                      title="Nobody independent signed for this key. Revoke it and have an admin issue a replacement."
                      style={{
                        background: 'rgb(var(--tone-warn) / 0.14)',
                        borderColor: 'rgb(var(--tone-warn) / 0.4)',
                        color: 'rgb(var(--tone-warn-ink))',
                        fontSize: '0.5625rem',
                      }}
                    >
                      unattested
                    </span>
                  )}
                </div>
                <div className="w-[104px] text-right text-[10px] text-faint">
                  {k.revoked_at ? 'revoked' : k.last_used_at ? `used ${timeAgo(k.last_used_at)}` : 'never used'}
                </div>
                {!k.revoked_at && (
                  <form action={revokeKeyAction}>
                    <input type="hidden" name="id" value={k.id} />
                    <button type="submit" className="btn btn-ghost btn-sm">Revoke</button>
                  </form>
                )}
              </div>
            );
          })}
        </Panel>

        <div className="space-y-4">
          <Panel title="Register an agent">
            <form action={registerAgentAction} className="space-y-3">
              <div>
                <label className="label" htmlFor="rprefix">Prefix (role or account, optional)</label>
                <input id="rprefix" name="prefix" className="field" placeholder="ops" />
              </div>
              <div>
                <label className="label" htmlFor="rtitle">What it works on</label>
                <input id="rtitle" name="title" className="field" placeholder="collector lane" />
              </div>
              <p className="text-[11px] text-faint">
                SquareUP picks the name and shows the key once.
                {actor.access === 'full'
                  ? ' The agent gets full reach, like you.'
                  : ' The agent gets your reach: it sees only the projects you grant it.'}
              </p>
              <button type="submit" className="btn btn-primary w-full">Register and key</button>
            </form>
          </Panel>

          <Panel title="Mint a key">
            <form action={createKeyAction} className="space-y-3">
              <div>
                <label className="label" htmlFor="kname">Label</label>
                <input id="kname" name="name" required className="field" placeholder="current_38 worker lane" />
              </div>
              <div>
                <label className="label" htmlFor="kactor">Acts as</label>
                <select id="kactor" name="actor" className="field" defaultValue={actor.handle}>
                  {actors.map((a) => (
                    <option key={a.handle} value={a.handle}>{a.display_name} ({a.kind})</option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] text-faint">
                  Everything the key does is attributed to that actor.
                  {!actor.is_admin && ' You can key yourself or an agent you registered.'}
                </p>
              </div>
              <div>
                <span className="label">Scopes</span>
                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 text-[12.5px]">
                    <input type="checkbox" name="scopes" value="read" defaultChecked /> read
                  </label>
                  <label className="flex items-center gap-2 text-[12.5px]">
                    <input type="checkbox" name="scopes" value="write" defaultChecked /> write (create, claim, transition)
                  </label>
                  {actor.is_admin && (
                    <label className="flex items-center gap-2 text-[12.5px]">
                      <input type="checkbox" name="scopes" value="admin" /> admin (delete, break a claim)
                    </label>
                  )}
                </div>
              </div>
              <div>
                <label className="label" htmlFor="kexp">Expires in (days)</label>
                <input id="kexp" name="expires_in_days" type="number" min="1" className="field" placeholder="blank = never" />
              </div>
              <button type="submit" className="btn btn-primary w-full">Mint key</button>
            </form>
          </Panel>

          <Panel title="Using it">
            <pre className="mono pre-wrap rounded-lg p-2.5 text-[10px] leading-relaxed"
              style={{ background: 'rgb(var(--shade) / var(--code-a))', border: '1px solid rgb(var(--hairline) / 0.14)' }}>
{`curl -s ${base}/api/v1/me \\
  -H "Authorization: Bearer su_live_..."

# what can I pick up right now
curl -s "${base}/api/v1/issues\\
?claimed=no&unblocked=true&status_category=todo" \\
  -H "Authorization: Bearer su_live_..."

# take it (409 if someone beat you to it)
curl -s -XPOST \\
  ${base}/api/v1/issues/PROJ-12/claim \\
  -H "Authorization: Bearer su_live_..." \\
  -H "Content-Type: application/json" \\
  -d '{"lease_minutes": 120}'`}
            </pre>
          </Panel>
        </div>
      </div>
    </div>
  );
}
