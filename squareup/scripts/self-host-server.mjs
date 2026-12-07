// Self-host server (#261): SquareUP speaks TLS itself. There is no http
// listener at all, not even a redirect; the only socket is https on PORT.
//
// The certificate and key come from SQUAREUP_TLS_DIR (default /app/tls), which
// docker-entrypoint.sh fills with a self-signed pair on the first start (a
// customer who has a real certificate drops cert.pem/key.pem in the same
// volume and it is used as is). Next has no production TLS of its own, so this
// is the documented custom-server shape: prepare the app, hand every request to
// its handler from an https.Server.
//
// X-Forwarded-Proto is pinned to https before Next sees the request so the
// session cookie is always Secure (src/lib/auth.ts sessionCookieSecure).
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import next from 'next';

const port = Number(process.env.PORT || 3007);
const dir = process.env.SQUAREUP_TLS_DIR || '/app/tls';
const tls = {
  cert: readFileSync(join(dir, 'cert.pem')),
  key: readFileSync(join(dir, 'key.pem')),
  minVersion: 'TLSv1.2',
};

const app = next({ dev: false, hostname: '0.0.0.0', port });
const handle = app.getRequestHandler();
await app.prepare();

https.createServer(tls, (req, res) => {
  req.headers['x-forwarded-proto'] = 'https';
  handle(req, res);
}).listen(port, '0.0.0.0', () => {
  console.log(`[squareup] https on :${port} (cert ${join(dir, 'cert.pem')})`);
});
