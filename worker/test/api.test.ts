import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareCodePoints, encodeValue, incomingWins } from '../../src/lib/kv';
import { b64urlEncode, utf8 } from '../src/b64';
import { DAILY_WRITE_LIMIT, PULL_LIMIT } from '../src/db';
import { GOOGLE_JWKS_URL, resetGoogleKeyCache, verifyGoogleIdToken } from '../src/google';
import { handle } from '../src/index';
import { newClaims, signSession, verifySession } from '../src/session';
import type { Env } from '../src/types';
import { createTestD1 } from './d1';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const SECRET = 'x'.repeat(48);
const ORIGIN = 'https://github30.github.io';
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

let googleKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;

async function rsaPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
}

async function jwt(claims: Record<string, unknown>, opts: { kid?: string; alg?: string; key?: CryptoKey } = {}): Promise<string> {
  const header = b64urlEncode(utf8.encode(JSON.stringify({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' })));
  const payload = b64urlEncode(utf8.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', opts.key ?? googleKey.privateKey, utf8.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64urlEncode(new Uint8Array(sig))}`;
}

function idClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(NOW / 1000);
  return {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    azp: CLIENT_ID,
    sub: '1234567890',
    email: 'someone@example.com',
    email_verified: true,
    name: 'Test User',
    picture: 'https://lh3.googleusercontent.com/a/test',
    iat: now - 10,
    exp: now + 3600,
    ...over,
  };
}

let jwksFetches = 0;

beforeAll(async () => {
  googleKey = await rsaPair();
  otherKey = await rsaPair();
});

beforeEach(() => {
  resetGoogleKeyCache();
  jwksFetches = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== GOOGLE_JWKS_URL) throw new Error(`unexpected fetch ${url}`);
    jwksFetches++;
    const jwk = await crypto.subtle.exportKey('jwk', googleKey.publicKey);
    return new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=20000' },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Google ID token verification', () => {
  it('accepts a valid token and returns the profile', async () => {
    const p = await verifyGoogleIdToken(await jwt(idClaims()), CLIENT_ID, NOW);
    expect(p).toEqual({ sub: '1234567890', name: 'Test User', email: 'someone@example.com', picture: 'https://lh3.googleusercontent.com/a/test' });
  });

  it('caches the JWKS', async () => {
    await verifyGoogleIdToken(await jwt(idClaims()), CLIENT_ID, NOW);
    await verifyGoogleIdToken(await jwt(idClaims()), CLIENT_ID, NOW);
    expect(jwksFetches).toBe(1);
  });

  it.each([
    ['wrong audience', { aud: 'someone-else' }],
    ['audience array', { aud: [CLIENT_ID] }],
    ['wrong issuer', { iss: 'https://evil.example.com' }],
    ['expired', { exp: Math.floor(NOW / 1000) - 3600 }],
    ['issued in the future', { iat: Math.floor(NOW / 1000) + 3600 }],
    ['not yet valid', { nbf: Math.floor(NOW / 1000) + 3600 }],
    ['missing sub', { sub: undefined }],
    ['odd sub', { sub: '../../etc' }],
  ])('rejects %s', async (_name, over) => {
    await expect(verifyGoogleIdToken(await jwt(idClaims(over)), CLIENT_ID, NOW)).rejects.toThrow();
  });

  it('rejects a token signed by another key', async () => {
    await expect(verifyGoogleIdToken(await jwt(idClaims(), { key: otherKey.privateKey }), CLIENT_ID, NOW)).rejects.toThrow();
  });

  it('rejects other algorithms and unknown key ids', async () => {
    await expect(verifyGoogleIdToken(await jwt(idClaims(), { alg: 'HS256' }), CLIENT_ID, NOW)).rejects.toThrow();
    await expect(verifyGoogleIdToken(await jwt(idClaims(), { alg: 'none' }), CLIENT_ID, NOW)).rejects.toThrow();
    await expect(verifyGoogleIdToken(await jwt(idClaims(), { kid: 'nope' }), CLIENT_ID, NOW)).rejects.toThrow();
  });

  it('rejects malformed input', async () => {
    for (const t of [undefined, '', 'a.b', 'a.b.c', 'x'.repeat(5000), 123]) {
      await expect(verifyGoogleIdToken(t, CLIENT_ID, NOW)).rejects.toThrow();
    }
  });

  it('drops a non-https picture and unverified e-mail', async () => {
    const p = await verifyGoogleIdToken(await jwt(idClaims({ picture: 'javascript:alert(1)', email_verified: false })), CLIENT_ID, NOW);
    expect(p.picture).toBeUndefined();
    expect(p.email).toBeUndefined();
  });
});

describe('session tokens', () => {
  it('round-trips and rejects tampering, other secrets and expiry', async () => {
    const claims = newClaims('abc', 7, NOW);
    const token = await signSession(claims, SECRET);
    expect(await verifySession(token, SECRET, NOW)).toEqual(claims);
    expect(await verifySession(token, 'y'.repeat(48), NOW)).toBeNull();
    const [v, payload, sig] = token.split('.');
    const forged = b64urlEncode(utf8.encode(JSON.stringify({ ...claims, sub: 'victim' })));
    expect(await verifySession(`${v}.${forged}.${sig}`, SECRET, NOW)).toBeNull();
    expect(await verifySession(`${v}.${payload}.`, SECRET, NOW)).toBeNull();
    expect(await verifySession(token, SECRET, claims.exp * 1000 + 1)).toBeNull();
  });
});

// ---------------------------------------------------------------- API

function makeEnv(): Env & { DB: ReturnType<typeof createTestD1> } {
  return { DB: createTestD1(), SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: CLIENT_ID, ALLOWED_ORIGINS: `${ORIGIN},http://localhost:4173` };
}

function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://nirvana-api.example.workers.dev${path}`, {
    method,
    headers: { Origin: ORIGIN, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function signIn(env: Env, sub = '1234567890', now = NOW): Promise<{ token: string; exp: number; sub: string }> {
  const res = await handle(req('POST', '/api/auth/google', { credential: await jwt(idClaims({ sub })) }), env, now);
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; exp: number; sub: string };
}

interface SyncBody {
  cursor: [number, string];
  changes: [string, unknown, number][];
  more: boolean;
  rejected: number;
  token?: string;
  exp?: number;
  error?: string;
}

async function sync(env: Env, token: string, cursor: unknown, changes: unknown[], now = NOW): Promise<{ status: number; body: SyncBody }> {
  const res = await handle(req('POST', '/api/sync', { cursor, changes }, { Authorization: `Bearer ${token}` }), env, now);
  return { status: res.status, body: (await res.json()) as SyncBody };
}

describe('API', () => {
  it('signs in with a Google credential and stores only the account id', async () => {
    const env = makeEnv();
    const res = await handle(req('POST', '/api/auth/google', { credential: await jwt(idClaims()) }), env, NOW);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ sub: '1234567890', user: { name: 'Test User', email: 'someone@example.com' } });
    expect(body.exp).toBe((Math.floor(NOW / 1000) + 30 * 86400) * 1000);
    const users = env.DB.raw.prepare('SELECT * FROM users').all();
    expect(users).toHaveLength(1);
    expect(JSON.stringify(users)).not.toContain('example.com');
    expect(JSON.stringify(users)).not.toContain('Test User');
  });

  it('rejects invalid credentials, foreign origins and bad requests', async () => {
    const env = makeEnv();
    let res = await handle(req('POST', '/api/auth/google', { credential: await jwt(idClaims({ aud: 'x' })) }), env, NOW);
    expect(res.status).toBe(401);
    res = await handle(req('POST', '/api/auth/google', { credential: 'x' }, { Origin: 'https://evil.example' }), env, NOW);
    expect(res.status).toBe(403);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    res = await handle(req('POST', '/api/auth/google', 'credential=x', { 'Content-Type': 'text/plain' }), env, NOW);
    expect(res.status).toBe(415);
    res = await handle(req('POST', '/api/auth/google', '{bad json'), env, NOW);
    expect(res.status).toBe(400);
    res = await handle(req('POST', '/api/auth/google', { credential: 'x'.repeat(20000) }), env, NOW);
    expect(res.status).toBe(413);
    res = await handle(req('GET', '/api/sync'), env, NOW);
    expect(res.status).toBe(405);
    res = await handle(req('GET', '/nope'), env, NOW);
    expect(res.status).toBe(404);
  });

  it('answers CORS preflight only for allowed origins', async () => {
    const env = makeEnv();
    let res = await handle(req('OPTIONS', '/api/sync', undefined, { 'Access-Control-Request-Method': 'POST' }), env, NOW);
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    res = await handle(req('OPTIONS', '/api/sync', undefined, { Origin: 'https://evil.example' }), env, NOW);
    expect(res.status).toBe(403);
  });

  it('requires a valid session for sync', async () => {
    const env = makeEnv();
    expect((await sync(env, 'garbage', null, [])).status).toBe(401);
    const forged = await signSession(newClaims('1234567890', 1, NOW), 'z'.repeat(40));
    expect((await sync(env, forged, null, [])).status).toBe(401);
    // a correctly signed token for an account that does not exist
    const ghost = await signSession(newClaims('999', 1, NOW), SECRET);
    expect((await sync(env, ghost, null, [])).status).toBe(401);
  });

  it('syncs changes between devices with last-writer-wins', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const b = await signIn(env);

    const t = NOW - 1000;
    let r = await sync(env, a.token, null, [
      ['o', ['d01', 'x1'], t],
      ['i:x1', { t: '早起きする' }, t],
      ['c:2026-12-06:d01', 1, t],
      ['n:2026-12-06', 2, t],
    ]);
    expect(r.status).toBe(200);
    expect(r.body.rejected).toBe(0);
    expect(r.body.changes).toHaveLength(4); // own writes come back once
    const cursorA = r.body.cursor;

    r = await sync(env, b.token, null, []);
    expect(new Map(r.body.changes.map(([k, v]) => [k, v]))).toEqual(
      new Map<string, unknown>([
        ['c:2026-12-06:d01', 1],
        ['i:x1', { t: '早起きする' }],
        ['n:2026-12-06', 2],
        ['o', ['d01', 'x1']],
      ]),
    );
    const cursorB = r.body.cursor;

    // B edits (newer), A sends an older edit of the same key: B wins
    r = await sync(env, b.token, cursorB, [['i:x1', { t: '6時に起きる' }, t + 500]]);
    expect(r.body.changes).toEqual([['i:x1', { t: '6時に起きる' }, t + 500]]);
    r = await sync(env, a.token, cursorA, [['i:x1', { t: '古い編集' }, t + 100]]);
    expect(r.body.changes).toEqual([['i:x1', { t: '6時に起きる' }, t + 500]]);

    // nothing new: empty pull, cursor unchanged
    const again = await sync(env, a.token, r.body.cursor, []);
    expect(again.body.changes).toEqual([]);
    expect(again.body.cursor).toEqual(r.body.cursor);
  });

  it('skips invalid entries instead of failing the batch', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const r = await sync(env, a.token, null, [
      ['c:2026-02-30:d01', 1, NOW], // no such date
      ['c:2026-12-06:d01', 2, NOW], // not 0/1
      ['i:BAD', { t: 'x' }, NOW], // invalid id
      ['i:x1', { t: '   ' }, NOW], // blank text
      ['i:x2', { t: 'x'.repeat(501) }, NOW], // too long
      ['i:x3', { t: 'ok', extra: 1 }, NOW], // unexpected field
      ['o', ['a', 'a'], NOW], // duplicate ids
      ['zzz', 1, NOW], // unknown key
      ['c:2026-12-06:d02', 1, NOW + 2 * 86_400_000], // too far in the future
      ['c:2026-12-06:d03', 1, 0], // invalid timestamp
      'garbage',
      ['c:2026-12-06:d04', 1, NOW], // the only valid one
    ]);
    expect(r.status).toBe(200);
    expect(r.body.rejected).toBe(11);
    expect(r.body.changes.map((c) => c[0])).toEqual(['c:2026-12-06:d04']);
  });

  it('rejects malformed sync bodies', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    expect((await sync(env, a.token, 'x', [])).status).toBe(400);
    expect((await sync(env, a.token, [-1, ''], [])).status).toBe(400);
    expect((await sync(env, a.token, null, Array.from({ length: 1001 }, () => ['o', [], NOW]))).status).toBe(400);
  });

  it('pages through large pulls with the (rev, key) cursor', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const changes = (start: number) =>
      Array.from({ length: 1000 }, (_, i) => {
        const day = new Date(Date.UTC(2025, 0, 1) + (start + i) * 86_400_000).toISOString().slice(0, 10);
        return [`n:${day}`, 5, NOW - 1000] as const;
      });
    await sync(env, a.token, null, changes(0));
    await sync(env, a.token, null, changes(1000));
    await sync(env, a.token, null, changes(2000).slice(0, 500));

    const b = await signIn(env);
    const seen = new Set<string>();
    let cursor: unknown = null;
    let rounds = 0;
    for (;;) {
      const r = await sync(env, b.token, cursor, []);
      rounds++;
      for (const [k] of r.body.changes) seen.add(k);
      cursor = r.body.cursor;
      if (!r.body.more) break;
    }
    expect(seen.size).toBe(2500);
    expect(rounds).toBe(Math.ceil(2500 / PULL_LIMIT));
  });

  it('enforces the daily write budget', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const batch = (n: number) =>
      Array.from({ length: 1000 }, (_, i) => {
        const day = new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
        return [`c:${day}:x${n}`, 1, NOW - 1000];
      });
    for (let n = 0; n < DAILY_WRITE_LIMIT / 1000; n++) expect((await sync(env, a.token, null, batch(n))).status).toBe(200);
    const over = await sync(env, a.token, null, batch(99));
    expect(over.status).toBe(429);
    expect(env.DB.raw.prepare("SELECT count(*) AS n FROM kv WHERE k LIKE '%:x99'").get()).toEqual(expect.objectContaining({ n: 0 }));
    // a new UTC day resets the budget
    expect((await sync(env, a.token, null, batch(99), NOW + 86_400_000)).status).toBe(200);
  });

  it('refreshes old session tokens', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    expect((await sync(env, a.token, null, [])).body.token).toBeUndefined();
    const later = NOW + 2 * 86_400_000;
    const r = await sync(env, a.token, null, [], later);
    expect(typeof r.body.token).toBe('string');
    expect(r.body.exp).toBe((Math.floor(later / 1000) + 30 * 86400) * 1000);
    expect((await sync(env, r.body.token!, null, [], later)).status).toBe(200);
  });

  it('deletes every row of the account and revokes its sessions', async () => {
    const env = makeEnv();
    const a = await signIn(env, 'user-a');
    const other = await signIn(env, 'user-b');
    await sync(env, a.token, null, [['c:2026-12-06:d01', 1, NOW]]);
    await sync(env, other.token, null, [['c:2026-12-06:d01', 1, NOW]]);

    const res = await handle(req('DELETE', '/api/account', undefined, { Authorization: `Bearer ${a.token}` }), env, NOW);
    expect(res.status).toBe(200);
    expect(env.DB.raw.prepare("SELECT count(*) AS n FROM kv WHERE sub = 'user-a'").get()).toEqual(expect.objectContaining({ n: 0 }));
    expect(env.DB.raw.prepare("SELECT count(*) AS n FROM users WHERE sub = 'user-a'").get()).toEqual(expect.objectContaining({ n: 0 }));
    expect((await sync(env, a.token, null, [])).status).toBe(401);
    // other accounts are untouched
    expect((await sync(env, other.token, null, [])).body.changes).toHaveLength(1);

    // signing in again creates a fresh account; the old token stays revoked
    const again = await signIn(env, 'user-a', NOW + 1000);
    expect((await sync(env, again.token, null, [], NOW + 1000)).body.changes).toEqual([]);
    expect((await sync(env, a.token, null, [], NOW + 1000)).status).toBe(401);
  });
});

describe('LWW in SQL matches the client rule', () => {
  const samples = ['{"t":"a"}', '{"t":"b"}', '{"t":"ｚ"}', '{"t":"😀"}', '{"t":"！"}', 'null', '{"k":"d01"}', '{"t":"é"}', '{"t":"é"}'];

  it('agrees with incomingWins for random histories', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    let rng = 42;
    const rand = (n: number) => {
      rng = (rng * 1103515245 + 12345) % 2147483648;
      return rng % n;
    };
    let expected: { u: number; v: string } | null = null;
    for (let i = 0; i < 300; i++) {
      const v = samples[rand(samples.length)]!;
      const u = NOW - 10_000 + rand(5);
      await sync(env, a.token, null, [['i:x1', JSON.parse(v), u]]);
      if (!expected || incomingWins(u, encodeValue(JSON.parse(v)), expected.u, expected.v)) expected = { u, v: encodeValue(JSON.parse(v)) };
      const row = env.DB.raw.prepare("SELECT u, v FROM kv WHERE k = 'i:x1'").get() as { u: number; v: string };
      expect({ u: row.u, v: row.v }).toEqual(expected);
    }
  });

  it('orders strings by code point like SQLite', () => {
    const db = createTestD1().raw;
    for (const x of samples) {
      for (const y of samples) {
        const sql = (db.prepare('SELECT ?1 > ?2 AS gt, ?1 < ?2 AS lt').get(x, y) as { gt: number; lt: number });
        const js = compareCodePoints(x, y);
        expect(sql.gt).toBe(js > 0 ? 1 : 0);
        expect(sql.lt).toBe(js < 0 ? 1 : 0);
      }
    }
  });
});
