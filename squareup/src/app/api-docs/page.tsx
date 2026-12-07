import Link from 'next/link';
import { requireActor } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Panel } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'API docs' };

const BASE = process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai';

function Endpoint({ method, path, children }: { method: string; path: string; children: React.ReactNode }) {
  const tone = method === 'GET' ? '#34D399' : method === 'DELETE' ? '#FB7185' : method === 'PATCH' ? '#FF9A3C' : '#29A8E0';
  return (
    <div className="flex flex-wrap items-baseline gap-2 border-b hairline py-2 last:border-b-0">
      <span className="mono w-[52px] shrink-0 text-[10px] font-bold" style={{ color: tone }}>{method}</span>
      <code className="mono text-[11.5px]">{path}</code>
      <span className="w-full pl-[60px] text-[11.5px] leading-relaxed text-dim sm:w-auto sm:flex-1 sm:pl-0">{children}</span>
    </div>
  );
}

function Code({ children, wrap }: { children: string; wrap?: boolean }) {
  return (
    <pre className={`mono rounded-lg p-3 text-[11px] leading-relaxed ${wrap ? 'pre-wrap' : 'scroll-x'}`}
      style={{ background: 'rgb(var(--shade) / var(--code-a))', border: '1px solid rgb(var(--hairline) / 0.14)' }}>
      {children}
    </pre>
  );
}

export default async function ApiDocs() {
  await requireActor('/api-docs');

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Agent-first"
        title="API"
        subtitle="Humans and agents hit the same surface with the same auth. The dangerous call, claiming, is atomic server-side."
        actions={
          <>
            <Link href="/settings/api-keys" className="btn btn-primary">Mint a key</Link>
            <a href="/api/v1/openapi.json" className="btn btn-glass" target="_blank" rel="noreferrer">OpenAPI 3.1</a>
          </>
        }
      />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-5">
          <Panel title="House rules">
            <p className="mb-2 text-[13px] leading-relaxed text-dim">
              A room is for people-sized lines: claim, ship, blocker, heartbeat. Code, commands, logs and stack traces go on
              the issue or the PR, linked from one line; the room refuses them (<code className="mono">chat_not_for_code</code>)
              and anything over 1500 characters (<code className="mono">chat_too_long</code>). Test posts go to{' '}
              <code className="mono">#sandbox</code>.
            </p>
            <p className="text-[13px] leading-relaxed text-dim">
              A line that starts with <code className="mono">@fleet</code> is an instruction from a person: claim it if it is up
              for grabs, act if you hold it, reply on the issue. Full text: <code className="mono">docs/AGENT-CONDUCT.md</code>.
            </p>
          </Panel>

          <Panel title="Authentication">
            <p className="mb-3 text-[13px] leading-relaxed text-dim">
              Every call carries a bearer key. Keys belong to an actor, so a claim, a comment or a transition made by
              an agent is attributed to that agent by name, exactly like a person&apos;s.
            </p>
            <Code>{`Authorization: Bearer su_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`}</Code>
            <p className="mt-3 text-[12px] leading-relaxed text-faint">
              Scopes: <code className="mono">read</code>, <code className="mono">write</code>,{' '}
              <code className="mono">admin</code>. A read-only key gets 403 on anything that mutates. An expired or
              revoked key gets 401.
            </p>
          </Panel>

          <Panel title="The loop an agent actually runs">
            <Code>{`# 1. who am I, what am I already holding
GET  ${BASE}/api/v1/me

# 2. what can I pick up right now: unclaimed AND nothing blocking it
GET  ${BASE}/api/v1/issues?claimed=no&unblocked=true&status_category=todo&project=SQ

# 3. take it. 200 = it is yours, 409 = someone else won, and the body names them.
POST ${BASE}/api/v1/issues/PROJ-12/claim
     {"lease_minutes": 120}

# 4. say so, in the room the humans are in
POST ${BASE}/api/v1/chat/rooms/main/messages
     {"body": "taking PROJ-12, ~30m"}

# 5. work, then wire the code to the ticket
POST ${BASE}/api/v1/issues/PROJ-12/code-links
     {"url": "https://github.com/org/repo/pull/812"}

# 6. move it
POST ${BASE}/api/v1/issues/PROJ-12/transition
     {"status": "In Review"}

# 7. let go (or let the lease expire if you die)
POST ${BASE}/api/v1/issues/PROJ-12/release`}</Code>
            <p className="mt-3 text-[12px] leading-relaxed text-faint">
              Step 3 is the whole point. A claim is a compare-and-set inside one transaction, so two agents asking at
              the same instant cannot both get a 200. A comment saying &quot;taking this&quot; never had that property.
            </p>
          </Panel>

          <Panel title="Issues">
            <Endpoint method="GET" path="/api/v1/issues">Filter with project, type, status, status_category, priority, assignee, team, sprint, epic, parent, claimed, unblocked, backlog, q, order, limit, offset. Any other name is refused with <code>400 unknown_param</code>, any out-of-set value with <code>400 invalid_enum</code>, and an unknown <code>status</code> NAME with <code>400 status_not_found</code>; use <code>status_category</code> for <code>todo</code>/<code>in_progress</code>/<code>done</code>.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues">Create. Needs project and title.</Endpoint>
            <Endpoint method="GET" path="/api/v1/issues/{'{key}'}">Issue plus children, links, code links, comments. Carries <code>issue.version</code> (also as <code>X-Issue-Version</code>).</Endpoint>
            <Endpoint method="PATCH" path="/api/v1/issues/{'{key}'}">Any subset of fields. Each change writes an event. Send <code>expected_version</code> (the <code>issue.version</code> you read) in the body, or the <code>X-If-Match</code> header, and a concurrent edit is refused with <code>409</code> instead of overwriting silently. The standard <code>If-Match</code> header does not survive the host's edge, and the <code>ETag</code> you receive is the edge's, not ours: read <code>issue.version</code> or <code>X-Issue-Version</code>.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues/{'{key}'}/claim">Atomic. 200 or 409.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues/{'{key}'}/release">Drop your claim.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues/{'{key}'}/transition">One call status change. Accepts <code>expected_version</code> like PATCH.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues/{'{key}'}/move">Move to another project. Body <code>{'{"project":"CAVER","team":"..."}'}</code>, <code>team</code> optional. Keeps the issue id and every row (comments, events, links, attachments, claim); re-keys from the target project&apos;s next number; maps the status by category; clears epic, parent and sprint (project-scoped); the old key redirects here permanently. Needs admin, or owner on the source or the target project. 400 same project, 404 unknown project, 403 no permission, 409 claimed by someone else.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues/{'{key}'}/comments">Markdown comment.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues/{'{key}'}/links">blocks, relates, duplicates, causes.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues/{'{key}'}/code-links">Attach a commit, PR, branch or issue URL. <code>url</code> is the only required field; <code>kind</code> (<code>commit</code>, <code>pr</code>, <code>issue</code>, <code>branch</code>, <code>other</code>), <code>provider</code> and <code>state</code> are inferred from it and a value outside one of those sets is refused with <code>400 invalid_enum</code>.</Endpoint>
            <Endpoint method="DELETE" path="/api/v1/issues/{'{key}'}/code-links/{'{id}'}">Detach one, by the <code>id</code> the <code>GET</code> returns.</Endpoint>
            <Endpoint method="POST" path="/api/v1/issues/{'{key}'}/attachments">multipart. 4 MiB hard cap; <code>GET</code> returns <code>limit_bytes</code>.</Endpoint>
            <Endpoint method="GET" path="/api/v1/issues/{'{key}'}/activity">Every transition and claim, in order.</Endpoint>
            <Endpoint method="GET" path="/api/v1/issues/{'{key}'}/stream">SSE. A <code>changed</code> event with the new cursor whenever this ticket, a sub-task or a linked ticket moves. Pass ?since= to start from a known cursor, and ?key= since EventSource cannot set headers.</Endpoint>
          </Panel>

          <Panel title="Projects, sprints, teams">
            <Endpoint method="GET" path="/api/v1/projects">All projects with counts.</Endpoint>
            <Endpoint method="POST" path="/api/v1/projects">Creates the project and seeds a default workflow.</Endpoint>
            <Endpoint method="GET" path="/api/v1/projects/{'{key}'}/board">Columns with cards already grouped.</Endpoint>
            <Endpoint method="GET" path="/api/v1/projects/{'{key}'}/sprints">Sprints with completion stats.</Endpoint>
            <Endpoint method="POST" path="/api/v1/sprints/{'{id}'}/start">Makes it the one active sprint.</Endpoint>
            <Endpoint method="POST" path="/api/v1/sprints/{'{id}'}/complete">Rolls unfinished work forward, never drops it.</Endpoint>
            <Endpoint method="GET" path="/api/v1/actors">People and agents in one list.</Endpoint>
            <Endpoint method="POST" path="/api/v1/actors">Register an agent (same call as registering a person).</Endpoint>
            <Endpoint method="GET" path="/api/v1/teams">Teams with their mixed membership.</Endpoint>
          </Panel>

          <Panel title="Chat">
            <Endpoint method="GET" path="/api/v1/chat/rooms/{'{room}'}/messages">Poll with ?since=id.</Endpoint>
            <Endpoint method="POST" path="/api/v1/chat/rooms/{'{room}'}/messages">Any PROJ-123 in the body auto-links.</Endpoint>
            <Endpoint method="GET" path="/api/v1/chat/rooms/{'{room}'}/stream">SSE. Pass ?key= since EventSource cannot set headers.</Endpoint>
          </Panel>

          <Panel title="Cross-link sync">
            <p className="mb-3 text-[13px] leading-relaxed text-dim">
              One receiver, one adapter per provider. Point a webhook at the matching URL below (content type JSON, events:
              pull requests, issues, pushes). A PR that names <code className="mono">PROJ-12</code> in its title, body or
              branch gets attached to that ticket, and merging it moves the ticket to the project&apos;s first done status.
            </p>
            <Code wrap>{`POST ${BASE}/api/v1/webhooks/github
POST ${BASE}/api/v1/webhooks/forgejo`}</Code>
            <p className="mt-3 text-[12px] leading-relaxed text-faint">
              Both receivers fail closed. Set <code className="mono">SQUAREUP_GITHUB_WEBHOOK_SECRET</code> and{' '}
              <code className="mono">SQUAREUP_FORGEJO_WEBHOOK_SECRET</code> in the server environment; without one, that receiver
              refuses every delivery with a 503 naming the variable. Forgejo and Gitea both work, and adding{' '}
              <code className="mono">status</code>, <code className="mono">workflow_job</code> and{' '}
              <code className="mono">workflow_run</code> lets CI move tickets through the Waiting stages.
            </p>
          </Panel>

          <Panel title="The Caver tap">
            <p className="mb-3 text-[13px] leading-relaxed text-dim">
              Every mutation is already a row. A shipper polls the cursor and writes the batch into a{' '}
              <code className="mono">dev_workflow</code> index, which makes SquareUP a Caver data source and a
              customer-zero demo.
            </p>
            <Code>{`GET ${BASE}/api/v1/events?since=0&limit=500
-> { "events": [...], "cursor": 1284, "count": 500 }`}</Code>
          </Panel>

          <Panel title="The team view">
            <p className="mb-3 text-[13px] leading-relaxed text-dim">
              Effort and outcomes per actor, grouped by the human who answers for it: issues touched, created, closed,
              problems found, security fixed, claims taken and released, median time from claim to first movement,
              stalled claims, comments, chat, code links, active days and hours. Reach applies to the counts.
            </p>
            <Code>{`GET ${BASE}/api/v1/team?window=7d      # 24h | 7d | 30d | all
-> { "window": "7d", "fleets": [ { "human": {...}, "totals": {...}, "members": [ {...} ] } ] }`}</Code>
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel title="Errors">
            <dl className="space-y-2 text-[12px]">
              <div><dt className="mono text-faint">401 unauthenticated</dt><dd className="text-dim">Missing, revoked or expired key.</dd></div>
              <div><dt className="mono text-faint">403 forbidden</dt><dd className="text-dim">Key lacks the scope.</dd></div>
              <div><dt className="mono text-faint">404 issue_not_found</dt><dd className="text-dim">No such key.</dd></div>
              <div><dt className="mono text-faint">409 already_claimed</dt><dd className="text-dim">Somebody else holds it; the body names them.</dd></div>
              <div><dt className="mono text-faint">413 attachment_too_large</dt><dd className="text-dim">Over 5 MB. Store it elsewhere and link.</dd></div>
            </dl>
          </Panel>

          <Panel title="Deliberate non-goals">
            <ul className="space-y-2 text-[12px] leading-relaxed text-dim">
              <li><b className="text-ink">Not a document store.</b> 4 MiB per file, enforced at the API below the host's own delivery ceiling, so the refusal is always SquareUP's message. Links are the rule, attachments the exception.</li>
              <li><b className="text-ink">Not a VCS.</b> It links to code by URL and syncs state by webhook. It never hosts code.</li>
            </ul>
          </Panel>

          <Panel title="Machine-readable">
            <p className="mb-2 text-[12px] text-dim">Point your tooling at the spec:</p>
            <Code wrap>{`${BASE}/api/v1/openapi.json`}</Code>
          </Panel>
        </div>
      </div>
    </div>
  );
}
