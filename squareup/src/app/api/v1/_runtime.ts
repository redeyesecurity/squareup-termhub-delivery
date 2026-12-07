// Every /api/v1 route talks to Postgres over a socket, so none of them can be
// static or edge-rendered.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
