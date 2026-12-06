import { b64urlDecode, decodeJsonSegment, utf8 } from './b64';

/** Verification of Google ID tokens (the `credential` from Google Identity Services). */

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CLOCK_SKEW_S = 60;
/** an unknown key id triggers at most one JWKS refetch per this interval */
const UNKNOWN_KID_REFETCH_MS = 60_000;

export class AuthError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

export interface GoogleProfile {
  sub: string;
  name: string;
  email?: string;
  picture?: string;
}

interface Jwk {
  kid?: unknown;
  kty?: unknown;
  n?: unknown;
  e?: unknown;
}

let cache: { keys: Map<string, CryptoKey>; expires: number; fetchedAt: number } | null = null;
let inflight: Promise<void> | null = null;

/** For tests. */
export function resetGoogleKeyCache(): void {
  cache = null;
  inflight = null;
}

async function refreshKeys(): Promise<void> {
  const res = await fetch(GOOGLE_JWKS_URL, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new AuthError('jwks_unavailable');
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue;
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    keys.set(jwk.kid, key);
  }
  if (!keys.size) throw new AuthError('jwks_unavailable');
  const maxAge = Number(/max-age=(\d+)/i.exec(res.headers.get('Cache-Control') ?? '')?.[1] ?? 3600);
  const ttl = Math.min(Math.max(Number.isFinite(maxAge) ? maxAge : 3600, 60), 86_400) * 1000;
  cache = { keys, expires: Date.now() + ttl, fetchedAt: Date.now() };
}

async function googleKey(kid: string): Promise<CryptoKey | null> {
  const now = Date.now();
  const stale = !cache || cache.expires <= now;
  const unknown = !!cache && !cache.keys.has(kid) && now - cache.fetchedAt > UNKNOWN_KID_REFETCH_MS;
  if (stale || unknown) {
    inflight ??= refreshKeys().finally(() => {
      inflight = null;
    });
    await inflight;
  }
  return cache?.keys.get(kid) ?? null;
}

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined;

/** Verifies signature (RS256 with Google's published keys), issuer, audience and lifetime. */
export async function verifyGoogleIdToken(token: unknown, clientId: string, nowMs = Date.now()): Promise<GoogleProfile> {
  if (typeof token !== 'string' || token.length > 4096) throw new AuthError('invalid_token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('invalid_token');
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    header = decodeJsonSegment(h) as Record<string, unknown>;
    payload = decodeJsonSegment(p) as Record<string, unknown>;
    signature = b64urlDecode(s);
  } catch {
    throw new AuthError('invalid_token');
  }
  if (!header || !payload || typeof header !== 'object' || typeof payload !== 'object') throw new AuthError('invalid_token');
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length > 128) throw new AuthError('invalid_token');

  const key = await googleKey(header.kid);
  if (!key) throw new AuthError('invalid_token');
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, utf8.encode(`${h}.${p}`));
  if (!ok) throw new AuthError('invalid_token');

  const now = Math.floor(nowMs / 1000);
  if (typeof payload.iss !== 'string' || !ISSUERS.has(payload.iss)) throw new AuthError('invalid_token');
  if (payload.aud !== clientId) throw new AuthError('invalid_token');
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_S < now) throw new AuthError('token_expired');
  if (typeof payload.iat !== 'number' || payload.iat - CLOCK_SKEW_S > now) throw new AuthError('invalid_token');
  if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_S > now) throw new AuthError('invalid_token');
  if (typeof payload.sub !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(payload.sub)) throw new AuthError('invalid_token');

  const picture = str(payload.picture, 2048);
  return {
    sub: payload.sub,
    name: str(payload.name, 100) ?? str(payload.given_name, 100) ?? '',
    ...(payload.email_verified !== false && str(payload.email, 200) ? { email: str(payload.email, 200) } : {}),
    ...(picture?.startsWith('https://') ? { picture } : {}),
  };
}
