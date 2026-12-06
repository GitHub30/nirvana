import { b64urlDecode, b64urlEncode, decodeJsonSegment, utf8 } from './b64';

/**
 * Stateless session tokens: `v1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`.
 * `gen` must match users.gen, so deleting the account (or bumping gen) revokes every token.
 */

export interface SessionClaims {
  sub: string;
  gen: number;
  /** issued at / expires (seconds) */
  iat: number;
  exp: number;
}

export const SESSION_TTL_S = 30 * 86_400;
/** sync responses carry a fresh token once the current one is older than this */
export const SESSION_REFRESH_AFTER_S = 86_400;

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

export function newClaims(sub: string, gen: number, nowMs = Date.now()): SessionClaims {
  const iat = Math.floor(nowMs / 1000);
  return { sub, gen, iat, exp: iat + SESSION_TTL_S };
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
  if (
    !c ||
    typeof c.sub !== 'string' ||
    !Number.isSafeInteger(c.gen) ||
    !Number.isSafeInteger(c.iat) ||
    !Number.isSafeInteger(c.exp) ||
    c.exp! <= Math.floor(nowMs / 1000)
  ) {
    return null;
  }
  return c as SessionClaims;
}
