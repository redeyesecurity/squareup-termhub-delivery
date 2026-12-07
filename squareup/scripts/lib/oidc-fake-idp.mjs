/**
 * A real HTTP OpenID provider on loopback (#394), for scripts/oidc-check.mjs.
 *
 * It is no kinder than Keycloak where that matters: a code spends once, the token
 * endpoint checks the client secret, the redirect_uri and the PKCE verifier, and
 * tokens are really signed, so production's JWKS fetch and signature check run
 * unmodified. Takes no decision about what the ID token should say: the caller
 * supplies the claims, which is how a negative test changes exactly one.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

export async function startFakeIdp({ clientId, clientSecret, redirectUri, discoveryIssuer } = {}) {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const rogue = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'good', use: 'sig' };
  const codes = new Map();
  const seen = { tokenCalls: 0, refused: [] };
  let issuer; // Known once the port is.

  const server = createServer((req, res) => {
    const url = new URL(req.url, issuer);
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/realm/.well-known/openid-configuration') {
      return send(200, {
        issuer: discoveryIssuer ?? issuer,
        authorization_endpoint: `${issuer}/auth`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/certs`,
      });
    }
    if (url.pathname === '/realm/certs') return send(200, { keys: [jwk] });
    if (url.pathname === '/realm/token' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        seen.tokenCalls += 1;
        const form = new URLSearchParams(raw);
        const grant = codes.get(form.get('code'));
        const refuse = (why) => { seen.refused.push(why); send(400, { error: 'invalid_grant', error_description: why }); };
        if (form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) return refuse('client');
        if (!grant) return refuse('code');
        codes.delete(form.get('code'));
        if (form.get('redirect_uri') !== redirectUri) return refuse('redirect_uri');
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (challenge !== grant.challenge) return refuse('pkce');
        send(200, { access_token: 'access-token-never-logged', refresh_token: 'refresh-token-never-logged', token_type: 'Bearer', id_token: grant.idToken });
      });
      return undefined;
    }
    return send(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${server.address().port}/realm`;

  /** Signs with the realm's key unless told otherwise. `signer` replaces signing outright. */
  async function sign(claims, { signer } = {}) {
    if (signer) return signer(claims, { rogueKey: rogue.privateKey, realmKey: privateKey });
    return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'good' }).sign(privateKey);
  }

  /** What the browser's trip to the login page ends in: a code for these claims. */
  async function issueCode(authorizeParams, claims, opts) {
    const code = randomBytes(24).toString('base64url');
    codes.set(code, { challenge: authorizeParams.get('code_challenge'), idToken: await sign(claims, opts) });
    return code;
  }

  return { issuer, seen, issueCode, stop: () => new Promise((resolve) => server.close(resolve)) };
}
