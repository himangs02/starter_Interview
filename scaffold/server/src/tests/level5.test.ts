import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { config } from '../config.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  parseCookies,
  sanitizeReturnTo,
  userHasWorkspace,
  verifyIdToken,
} from '../services/auth.js';

test('cookie helpers parse and build session cookies without Domain/Secure flags', () => {
  const cookieHeader = buildSessionCookie('sid_abc+1/2=');
  assert.match(cookieHeader, /^sb_session=/);
  assert.match(cookieHeader, /HttpOnly/);
  assert.match(cookieHeader, /SameSite=Lax/);
  assert.doesNotMatch(cookieHeader, /Domain=/i);
  assert.doesNotMatch(cookieHeader, /;\s*Secure/i);

  const parsed = parseCookies(`other=1; ${cookieHeader.split(';')[0]}`);
  assert.equal(parsed.sb_session, 'sid_abc+1/2=');
  assert.match(buildClearSessionCookie(), /Max-Age=0/);
});

test('sanitizeReturnTo blocks open redirects', () => {
  assert.equal(sanitizeReturnTo('/inbox'), '/inbox');
  assert.equal(sanitizeReturnTo('http://localhost:5173/app'), 'http://localhost:5173/app');
  assert.equal(sanitizeReturnTo('https://evil.example/phish'), '/');
  assert.equal(sanitizeReturnTo('//evil.example'), '/');
});

test('userHasWorkspace enforces strict membership', () => {
  const ben = {
    sub: 'u_ben',
    name: 'Ben',
    email: 'ben@acme.test',
    workspaces: [{ id: 'ws_acme', role: 'agent' as const }],
    createdAt: Date.now(),
  };
  assert.equal(userHasWorkspace(ben, 'ws_acme'), true);
  assert.equal(userHasWorkspace(ben, 'ws_globex'), false);
  assert.equal(userHasWorkspace(ben, ''), false);
});

test('verifyIdToken verifies RS256 JWKS signature, issuer, audience, nonce, and exp', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = 'test_kid_1';
  const jwk = Object.assign(publicKey.export({ format: 'jwk' }), { kid, use: 'sig', alg: 'RS256' });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  const jwksUri = 'http://mock-idp.local/jwks';

  const sign = (claims: Record<string, unknown>, key = privateKey, alg = 'RS256') => {
    const h = Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url');
    return `${h}.${p}.${sig}`;
  };

  const now = Math.floor(Date.now() / 1000);
  const discovery = {
    issuer: config.oidc.issuer,
    authorization_endpoint: `${config.oidc.issuer}/authorize`,
    token_endpoint: `${config.oidc.issuer}/token`,
    jwks_uri: jwksUri,
  };

  try {
    const validJwt = sign({
      iss: config.oidc.issuer,
      aud: config.oidc.clientId,
      sub: 'u_ben',
      iat: now,
      exp: now + 300,
      nonce: 'n_123',
      name: 'Ben Ortiz',
      email: 'ben@acme.test',
      workspaces: [{ id: 'ws_acme', role: 'agent' }],
    });
    const verified = await verifyIdToken(validJwt, 'n_123', discovery, now);
    assert.equal(verified.sub, 'u_ben');
    assert.deepEqual(verified.workspaces, [{ id: 'ws_acme', role: 'agent' }]);

    await assert.rejects(() => verifyIdToken(validJwt, 'wrong_nonce', discovery, now));

    const expiredJwt = sign({
      iss: config.oidc.issuer,
      aud: config.oidc.clientId,
      sub: 'u_ben',
      iat: now - 500,
      exp: now - 100,
      nonce: 'n_123',
      workspaces: [],
    });
    await assert.rejects(() => verifyIdToken(expiredJwt, 'n_123', discovery, now));

    const wrongIss = sign({
      iss: 'http://evil-idp.local',
      aud: config.oidc.clientId,
      sub: 'u_ben',
      iat: now,
      exp: now + 300,
      nonce: 'n_123',
      workspaces: [],
    });
    await assert.rejects(() => verifyIdToken(wrongIss, 'n_123', discovery, now));

    const { privateKey: otherKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const badSig = sign(
      {
        iss: config.oidc.issuer,
        aud: config.oidc.clientId,
        sub: 'u_ben',
        iat: now,
        exp: now + 300,
        nonce: 'n_123',
        workspaces: [],
      },
      otherKey,
    );
    await assert.rejects(() => verifyIdToken(badSig, 'n_123', discovery, now));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
