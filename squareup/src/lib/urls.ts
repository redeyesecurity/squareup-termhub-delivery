/**
 * Netlify runs the app behind its own hostname, so `req.url` can be the unique
 * deploy URL. Redirects must be built from the public origin or a signed-in
 * human lands on a deploy-preview host.
 */
export function publicBase(req: Request): string {
  const configured = process.env.SQUAREUP_PUBLIC_URL;
  if (configured) return configured.replace(/\/+$/, '');
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host');
  const proto = req.headers.get('x-forwarded-proto') ?? 'https';
  if (host) return `${proto}://${host}`;
  return new URL(req.url).origin;
}

export function absolute(req: Request, path: string): URL {
  return new URL(path.startsWith('/') ? path : `/${path}`, `${publicBase(req)}/`);
}
