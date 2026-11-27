import crypto from 'node:crypto';
import type express from 'express';
import { config } from '../config.js';
import { getRedis } from '../redis.js';
import { HttpError, type SessionData, type WorkspaceMembership } from '../types.js';

export const SESSION_COOKIE_NAME = 'sb_session';
const PKCE_TTL_SECONDS = 300;
const SESSION_TTL_SECONDS = 86_400;

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri: string;
}

interface PkceStateRecord {
  codeVerifier: string;
  nonce: string;
  redirectUri: string;
  returnTo: string;
}

interface JwkKey {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  [key: string]: unknown;
}

let cachedDiscovery: OidcDiscovery | null = null;
let cachedJwks: Map<string, JwkKey> = new Map();

export async function getOidcDiscovery(forceRefresh = false): Promise<OidcDiscovery> {
  if (cachedDiscovery && !forceRefresh) return cachedDiscovery;
  const url = `${config.oidc.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new HttpError(502, `OIDC discovery failed (${res.status})`);
  }
  const doc = (await res.json()) as Partial<OidcDiscovery>;
  if (
    !doc.issuer ||
    !doc.authorization_endpoint ||
    !doc.token_endpoint ||
    !doc.jwks_uri ||
    doc.issuer !== config.oidc.issuer
  ) {
    throw new HttpError(502, 'Invalid OIDC discovery document');
  }
  cachedDiscovery = doc as OidcDiscovery;
  return cachedDiscovery;
}

async function getSigningJwk(jwksUri: string, kid: string, forceRefresh = false): Promise<JwkKey | null> {
  if (!forceRefresh && cachedJwks.has(kid)) {
    return cachedJwks.get(kid) ?? null;
  }
  const res = await fetch(jwksUri, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new HttpError(502, `JWKS fetch failed (${res.status})`);
  }
  const body = (await res.json()) as { keys?: JwkKey[] };
  const next = new Map<string, JwkKey>();
  for (const key of body.keys ?? []) {
    if (key.kid && key.kty === 'RSA') {
      next.set(key.kid, key);
    }
  }
  cachedJwks = next;
  return cachedJwks.get(kid) ?? null;
}

function decodeJwtPart<T>(b64url: string): T {
  const raw = Buffer.from(b64url, 'base64url').toString('utf8');
  return JSON.parse(raw) as T;
}

export async function verifyIdToken(
  idToken: string,
  expectedNonce: string,
  discovery: OidcDiscovery,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ sub: string; name: string; email: string; workspaces: WorkspaceMembership[] }> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new HttpError(401, 'Malformed id_token');
  }
  const [headerB64, payloadB64, sigB64] = parts;

  let header: { alg?: string; kid?: string };
  let claims: {
    iss?: unknown;
    aud?: unknown;
    sub?: unknown;
    exp?: unknown;
    iat?: unknown;
    nonce?: unknown;
    name?: unknown;
    email?: unknown;
    workspaces?: unknown;
  };

  try {
    header = decodeJwtPart(headerB64);
    claims = decodeJwtPart(payloadB64);
  } catch {
    throw new HttpError(401, 'Unreadable id_token JSON');
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new HttpError(401, 'Unsupported id_token algorithm or missing kid');
  }

  let jwk = await getSigningJwk(discovery.jwks_uri, header.kid, false);
  if (!jwk) {
    jwk = await getSigningJwk(discovery.jwks_uri, header.kid, true);
  }
  if (!jwk) {
    throw new HttpError(401, 'Unknown signing key');
  }

  const publicKey = crypto.createPublicKey({
    key: jwk as unknown as crypto.JsonWebKey,
    format: 'jwk',
  });
  const sigOk = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    publicKey,
    Buffer.from(sigB64, 'base64url'),
  );
  if (!sigOk) {
    throw new HttpError(401, 'Invalid id_token signature');
  }

  if (claims.iss !== discovery.issuer || claims.iss !== config.oidc.issuer) {
    throw new HttpError(401, 'Invalid id_token issuer');
  }

  const audMatch =
    claims.aud === config.oidc.clientId ||
    (Array.isArray(claims.aud) && claims.aud.includes(config.oidc.clientId));
  if (!audMatch) {
    throw new HttpError(401, 'Invalid id_token audience');
  }

  if (typeof claims.exp !== 'number' || claims.exp <= nowSec - 30) {
    throw new HttpError(401, 'Expired id_token');
  }
  if (claims.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat > nowSec + 60)) {
    throw new HttpError(401, 'Invalid id_token iat');
  }
  if (claims.nonce !== expectedNonce) {
    throw new HttpError(401, 'Invalid id_token nonce');
  }
  if (typeof claims.sub !== 'string' || !claims.sub) {
    throw new HttpError(401, 'Missing id_token sub');
  }

  const workspaces: WorkspaceMembership[] = [];
  if (Array.isArray(claims.workspaces)) {
    for (const item of claims.workspaces) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { id?: unknown }).id === 'string' &&
        ((item as { role?: unknown }).role === 'admin' || (item as { role?: unknown }).role === 'agent')
      ) {
        workspaces.push({
          id: (item as { id: string }).id,
          role: (item as { role: 'admin' | 'agent' }).role,
        });
      }
    }
  }

  return {
    sub: claims.sub,
    name: typeof claims.name === 'string' ? claims.name : claims.sub,
    email: typeof claims.email === 'string' ? claims.email : '',
    workspaces,
  };
}

export function sanitizeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '/';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  const originPrefix = config.webOrigin.replace(/\/+$/, '');
  if (raw === originPrefix || raw.startsWith(originPrefix + '/')) return raw;
  return '/';
}

export async function startOidcLogin(rawReturnTo?: unknown): Promise<string> {
  const discovery = await getOidcDiscovery();
  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(24).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  const record: PkceStateRecord = {
    codeVerifier,
    nonce,
    redirectUri: config.oidc.redirectUri,
    returnTo: sanitizeReturnTo(rawReturnTo),
  };

  const redis = getRedis();
  await redis.set(`auth:pkce:${state}`, JSON.stringify(record), 'EX', PKCE_TTL_SECONDS);

  const authUrl = new URL(discovery.authorization_endpoint);
  authUrl.searchParams.set('client_id', config.oidc.clientId);
  authUrl.searchParams.set('redirect_uri', config.oidc.redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'openid profile email');
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);

  return authUrl.toString();
}

export async function finishOidcCallback(
  code: string,
  state: string,
): Promise<{ sid: string; session: SessionData; returnTo: string }> {
  const redis = getRedis();
  const rawPkce = await redis.getdel(`auth:pkce:${state}`);
  if (!rawPkce) {
    throw new HttpError(400, 'Invalid or expired login state', 'invalid_state');
  }
  const pkce = JSON.parse(rawPkce) as PkceStateRecord;
  const discovery = await getOidcDiscovery();

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: pkce.redirectUri,
    code_verifier: pkce.codeVerifier,
    client_id: config.oidc.clientId,
  });
  if (config.oidc.clientSecret) {
    form.set('client_secret', config.oidc.clientSecret);
  }

  const tokenRes = await fetch(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(5000),
  });

  if (!tokenRes.ok) {
    throw new HttpError(401, 'OIDC token exchange failed', 'token_exchange_failed');
  }

  const tokenBody = (await tokenRes.json()) as { id_token?: unknown };
  if (typeof tokenBody.id_token !== 'string' || !tokenBody.id_token) {
    throw new HttpError(401, 'Missing id_token in token response', 'missing_id_token');
  }

  const identity = await verifyIdToken(tokenBody.id_token, pkce.nonce, discovery);

  const sid = crypto.randomBytes(32).toString('base64url');
  const session: SessionData = {
    sub: identity.sub,
    name: identity.name,
    email: identity.email,
    workspaces: identity.workspaces,
    createdAt: Date.now(),
  };

  await redis.set(`auth:sess:${sid}`, JSON.stringify(session), 'EX', SESSION_TTL_SECONDS);
  return { sid, session, returnTo: pkce.returnTo };
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function buildSessionCookie(sid: string): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function buildClearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export async function getSessionFromCookieHeader(
  cookieHeader: string | undefined,
): Promise<{ sid: string; session: SessionData } | null> {
  const cookies = parseCookies(cookieHeader);
  const sid = cookies[SESSION_COOKIE_NAME];
  if (!sid) return null;

  const redis = getRedis();
  const raw = await redis.get(`auth:sess:${sid}`);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as SessionData;
    if (!parsed || typeof parsed.sub !== 'string' || !Array.isArray(parsed.workspaces)) {
      return null;
    }
    return { sid, session: parsed };
  } catch {
    return null;
  }
}

export async function deleteSessionByCookieHeader(cookieHeader: string | undefined): Promise<void> {
  const cookies = parseCookies(cookieHeader);
  const sid = cookies[SESSION_COOKIE_NAME];
  if (!sid) return;
  await getRedis().del(`auth:sess:${sid}`);
}

export function userHasWorkspace(session: SessionData, workspace: string): boolean {
  return Boolean(workspace) && session.workspaces.some((w) => w.id === workspace);
}

export interface AuthenticatedRequest extends express.Request {
  session?: SessionData;
  sessionId?: string;
  authorizedWorkspace?: string;
}

export async function requireAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): Promise<void> {
  try {
    const found = await getSessionFromCookieHeader(req.headers.cookie);
    if (!found) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const authReq = req as AuthenticatedRequest;
    authReq.session = found.session;
    authReq.sessionId = found.sid;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireWorkspaceMember(
  getWorkspace: (req: express.Request) => string,
): express.RequestHandler {
  return async (req, res, next) => {
    try {
      const found = await getSessionFromCookieHeader(req.headers.cookie);
      if (!found) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      const workspace = getWorkspace(req);
      if (!workspace) {
        res.status(400).json({ error: 'workspace_required' });
        return;
      }
      if (!userHasWorkspace(found.session, workspace)) {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
      const authReq = req as AuthenticatedRequest;
      authReq.session = found.session;
      authReq.sessionId = found.sid;
      authReq.authorizedWorkspace = workspace;
      next();
    } catch (err) {
      next(err);
    }
  };
}
