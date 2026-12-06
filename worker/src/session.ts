import { b64urlDecode, b64urlEncode, decodeJsonSegment, utf8 } from './b64';

/**
 * Stateless session tokens: `v1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`.
 * `gen` must match users.gen, so deleting the account revokes every token, and a signed-out
 * session's `sid` is listed in the revoked table until every token of it (renewals included)
 * has expired: SESSION_MAX_AGE_S after signing in.
 */

export interface SessionClaims {
  sub: string;
  gen: number;
  /** session id: stays the same when the token is renewed */
  sid: string;
  /** when the user signed in with Google (seconds) */
  auth: number;
  /** issued at / expires (seconds) */
  iat: number;
  exp: number;
}

export const SESSION_TTL_S = 30 * 86_400;
/** a session ends this long after signing in, however often it was renewed */
export const SESSION_MAX_AGE_S = 90 * 86_400;
/** sync responses carry a renewed token once the current one is older than this */
export const SESSION_REFRESH_AFTER_S = 86_400;

const SID_RE = /^[A-Za-z0-9_-]{22}$/;

const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    keys.set(secret, key);
  }
  return key;
}

export function assertSecret(secret: unknown): asserts secret is string {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('SESSION_SECRET is missing or shorter than 32 characters');
}

export async function signSession(claims: SessionClaims, secret: string): Promise<string> {
  const payload = b64urlEncode(utf8.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), utf8.encode(`v1.${payload}`));
  return `v1.${payload}.${b64urlEncode(new Uint8Array(sig))}`;
}

/**
 * A keyed hash of the account id. What a deleted account spent today is kept under it until the
 * day is over (see deleteUser), so no readable account id stays behind after a deletion.
 */
export async function accountTag(sub: string, secret: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), utf8.encode(`nirvana:spent:${sub}`));
  return b64urlEncode(new Uint8Array(sig));
}

/** A new session, right after signing in. */
export function newClaims(sub: string, gen: number, nowMs = Date.now()): SessionClaims {
  const iat = Math.floor(nowMs / 1000);
  const sid = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  return { sub, gen, sid, auth: iat, iat, exp: iat + SESSION_TTL_S };
}

/** The same session with a later expiry, never past SESSION_MAX_AGE_S after signing in. */
export function renewClaims(c: SessionClaims, nowMs = Date.now()): SessionClaims {
  const iat = Math.floor(nowMs / 1000);
  return { sub: c.sub, gen: c.gen, sid: c.sid, auth: c.auth, iat, exp: Math.min(iat + SESSION_TTL_S, c.auth + SESSION_MAX_AGE_S) };
}

/** Returns the claims of a valid, unexpired token, or null. */
export async function verifySession(token: string, secret: string, nowMs = Date.now()): Promise<SessionClaims | null> {
  if (token.length > 1024) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, payload, sig] = parts as [string, string, string];
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    sigBytes = b64urlDecode(sig);
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), sigBytes, utf8.encode(`v1.${payload}`));
  if (!ok) return null;
  let c: Partial<SessionClaims>;
  try {
    c = decodeJsonSegment(payload) as Partial<SessionClaims>;
  } catch {
    return null;
  }
  // tokens from before sessions had an id cannot be ended by signing out: they are not accepted
  if (
    !c ||
    typeof c.sub !== 'string' ||
    !Number.isSafeInteger(c.gen) ||
    typeof c.sid !== 'string' ||
    !SID_RE.test(c.sid) ||
    !Number.isSafeInteger(c.auth) ||
    !Number.isSafeInteger(c.iat) ||
    !Number.isSafeInteger(c.exp) ||
    c.auth! > c.iat! ||
    c.exp! > c.auth! + SESSION_MAX_AGE_S ||
    c.exp! <= Math.floor(nowMs / 1000)
  ) {
    return null;
  }
  return { sub: c.sub, gen: c.gen!, sid: c.sid, auth: c.auth!, iat: c.iat!, exp: c.exp! };
}
