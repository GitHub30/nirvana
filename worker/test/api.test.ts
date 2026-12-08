import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareCodePoints, encodeValue, incomingWins } from '../../src/lib/kv';
import { b64urlEncode, utf8 } from '../src/b64';
import {
  DAILY_READ_LIMIT,
  DAILY_WRITE_LIMIT,
  DELETE_AT_ONCE,
  deleteUser,
  housekeeping,
  MAX_BOOKKEEPING_WRITES,
  MAX_BYTES,
  MAX_KEYS,
  nextUtcDay,
  PULL_LIMIT,
  PURGE_PER_RUN,
  push,
  READ_CHARGE_MIN,
  SIGN_OUT_RESERVE,
} from '../src/db';
import { GOOGLE_JWKS_URL, resetGoogleKeyCache, verifyGoogleIdToken } from '../src/google';
import worker, { handle } from '../src/index';
import { accountTag, newClaims, renewClaims, SESSION_MAX_AGE_S, signSession, verifySession } from '../src/session';
import type { Env, RateLimiter } from '../src/types';
import { applyMigrations, createTestD1, MIGRATION_FILES } from './d1';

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
    expect(claims.sid).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newClaims('abc', 7, NOW).sid).not.toBe(claims.sid);
    const token = await signSession(claims, SECRET);
    expect(await verifySession(token, SECRET, NOW)).toEqual(claims);
    expect(await verifySession(token, 'y'.repeat(48), NOW)).toBeNull();
    const [v, payload, sig] = token.split('.');
    const forged = b64urlEncode(utf8.encode(JSON.stringify({ ...claims, sub: 'victim' })));
    expect(await verifySession(`${v}.${forged}.${sig}`, SECRET, NOW)).toBeNull();
    expect(await verifySession(`${v}.${payload}.`, SECRET, NOW)).toBeNull();
    expect(await verifySession(token, SECRET, claims.exp * 1000 + 1)).toBeNull();
  });

  it('does not accept tokens without a session id (they could not be signed out)', async () => {
    const { sid: _sid, auth: _auth, ...legacy } = newClaims('abc', 7, NOW);
    expect(await verifySession(await signSession(legacy as never, SECRET), SECRET, NOW)).toBeNull();
  });

  it('renews with the same id but never beyond 90 days after signing in', async () => {
    const first = newClaims('abc', 7, NOW);
    const renewed = renewClaims(first, NOW + 10 * 86_400_000);
    expect(renewed).toMatchObject({ sid: first.sid, auth: first.auth, exp: first.iat + 40 * 86_400 });
    const late = renewClaims(first, NOW + 80 * 86_400_000);
    expect(late.exp).toBe(first.auth + SESSION_MAX_AGE_S);
    expect(await verifySession(await signSession(late, SECRET), SECRET, NOW + 80 * 86_400_000)).toEqual(late);
    // a token claiming a longer life than that is refused even with a valid signature
    const stretched = { ...late, exp: late.exp + 1 };
    expect(await verifySession(await signSession(stretched, SECRET), SECRET, NOW + 80 * 86_400_000)).toBeNull();
  });
});

// ---------------------------------------------------------------- API

function makeEnv(db = createTestD1()): Env & { DB: ReturnType<typeof createTestD1> } {
  return { DB: db, SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: CLIENT_ID, ALLOWED_ORIGINS: `${ORIGIN},http://localhost:4173` };
}

/** Rows written to the database so far (what D1 bills, minus index entries). */
const totalChanges = (env: ReturnType<typeof makeEnv>) => (env.DB.raw.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
const userRow = (env: ReturnType<typeof makeEnv>, sub = '1234567890') => env.DB.raw.prepare('SELECT * FROM users WHERE sub = ?').get(sub) as Record<string, number | string>;
/** The account as push() and deleteUser() take it. */
const account = (env: ReturnType<typeof makeEnv>, sub = '1234567890') => {
  const u = userRow(env, sub);
  return { sub, gen: Number(u.gen), owner: String(u.owner) };
};
const count = (env: ReturnType<typeof makeEnv>, sql: string, ...params: (string | number)[]) =>
  (env.DB.raw.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...params) as { n: number }).n;

function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://nirvana-api.example.workers.dev${path}`, {
    method,
    headers: { Origin: ORIGIN, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function signIn(env: Env, sub = '1234567890', now = NOW): Promise<{ token: string; exp: number; sub: string }> {
  const t = Math.floor(now / 1000);
  const res = await handle(req('POST', '/api/auth/google', { credential: await jwt(idClaims({ sub, iat: t - 10, exp: t + 3600 })) }), env, now);
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; exp: number; sub: string };
}

interface SyncBody {
  cursor: [number, string];
  changes: [string, unknown, number][];
  more: boolean;
  epoch: number;
  now: number;
  rejected: string[] | number;
  full?: string[];
  reset?: boolean;
  deferred?: string[];
  quotaResetAt?: number;
  token?: string;
  exp?: number;
  error?: string;
}

/** A sync request as the app sends it (`legacy`: as the app did before protocol 2). */
async function sync(
  env: Env,
  token: string,
  cursor: unknown,
  changes: unknown[],
  now = NOW,
  opts: { epoch?: number; legacy?: boolean } = {},
): Promise<{ status: number; body: SyncBody }> {
  const body = { ...(opts.legacy ? {} : { v: 2 }), cursor, ...(opts.epoch !== undefined ? { epoch: opts.epoch } : {}), changes };
  const res = await handle(req('POST', '/api/sync', body, { Authorization: `Bearer ${token}` }), env, now);
  return { status: res.status, body: (await res.json()) as SyncBody };
}

const dayKey = (start: number, i: number) => new Date(start + i * 86_400_000).toISOString().slice(0, 10);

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
    expect(r.body.rejected).toEqual([]);
    expect(r.body.changes).toEqual([]); // the device has its own writes: they are not sent back
    expect(r.body).toMatchObject({ more: false, now: NOW, epoch: expect.any(Number) });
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
    expect(r.body.changes).toEqual([]);
    r = await sync(env, a.token, cursorA, [['i:x1', { t: '古い編集' }, t + 100]]);
    expect(r.body.changes).toEqual([['i:x1', { t: '6時に起きる' }, t + 500]]);

    // nothing new: empty pull, cursor unchanged
    const again = await sync(env, a.token, r.body.cursor, []);
    expect(again.body.changes).toEqual([]);
    expect(again.body.cursor).toEqual(r.body.cursor);
  });

  it('skips invalid entries instead of failing the batch, and names them', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const changes = [
      ['c:2026-02-30:d01', 1, NOW], // no such date
      ['c:2026-12-06:d01', 2, NOW], // not 0/1
      ['i:BAD', { t: 'x' }, NOW], // invalid id
      ['i:x1', { t: '   ' }, NOW], // blank text
      ['i:x2', { t: 'x'.repeat(501) }, NOW], // too long
      ['i:x3', { t: 'ok', extra: 1 }, NOW], // unexpected field
      ['i:x4', { t: '\ud800'.repeat(500) }, NOW], // broken surrogate pairs (stored as 6-byte escapes)
      ['i:x5', { t: 'a\u0000b' }, NOW], // control character
      ['o', ['a', 'a'], NOW], // duplicate ids
      ['zzz', 1, NOW], // unknown key
      ['c:2026-12-06:d02', 1, NOW + 2 * 86_400_000], // too far in the future
      ['c:2026-12-06:d03', 1, 0], // invalid timestamp
      'garbage',
      ['c:2026-12-06:d04', 1, NOW], // the only valid one
    ];
    let r = await sync(env, a.token, null, changes);
    expect(r.status).toBe(200);
    expect(r.body.rejected).toEqual(changes.filter((c) => Array.isArray(c) && c[0] !== 'c:2026-12-06:d04').map((c) => c[0]));
    expect(env.DB.raw.prepare('SELECT k FROM kv').all()).toEqual([{ k: 'c:2026-12-06:d04' }]);
    // apps from before protocol 2 get the number
    r = await sync(env, a.token, null, changes, NOW, { legacy: true });
    expect(r.body.rejected).toBe(13);
  });

  it('tells a device whose clock runs fast what time it is', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const r = await sync(env, a.token, null, [['c:2026-12-06:d01', 1, NOW + 25 * 3_600_000]]);
    expect(r.body).toMatchObject({ rejected: ['c:2026-12-06:d01'], now: NOW });
    expect(totalChanges(env)).toBe(1); // only the sign-in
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

  it('enforces the daily write budget: writes what fits, defers the rest, keeps pulling', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const b = await signIn(env);
    const batch = (n: number) => Array.from({ length: 1000 }, (_, i) => [`c:${dayKey(Date.UTC(2020, 0, 1), i)}:x${n}`, 1, NOW - 1000]);
    let deferred: string[] = [];
    let n = 0;
    for (; !deferred.length; n++) {
      const r = await sync(env, a.token, null, batch(n));
      expect(r.status).toBe(200);
      deferred = r.body.deferred ?? [];
      if (deferred.length) expect(r.body.quotaResetAt).toBe(nextUtcDay(NOW));
    }
    // budget = account row + 2 rows (entry and index) per entry and batch
    const stored = (env.DB.raw.prepare('SELECT count(*) AS n FROM kv').get() as { n: number }).n;
    expect(stored + deferred.length).toBe(n * 1000);
    expect(stored * 2 + n).toBeLessThanOrEqual(DAILY_WRITE_LIMIT);
    // plus one row per request that recorded reads (each push here also pulled the earlier batches)
    expect(Number(userRow(env).quota_used)).toBeGreaterThanOrEqual(stored * 2 + n);
    expect(Number(userRow(env).quota_used)).toBeLessThanOrEqual(stored * 2 + 2 * n);
    const notStored = env.DB.raw.prepare('SELECT count(*) AS n FROM kv WHERE k IN (SELECT value FROM json_each(?))').get(JSON.stringify(deferred)) as { n: number };
    expect(notStored.n).toBe(0);

    // over budget: a push writes nothing at all, but the device still gets what others wrote
    const before = totalChanges(env);
    const over = await sync(env, a.token, null, [['n:2026-12-06', 5, NOW]]);
    expect(over.status).toBe(200);
    expect(over.body.deferred).toEqual(['n:2026-12-06']);
    expect(over.body.changes.length).toBeGreaterThan(0);
    expect(totalChanges(env) - before).toBeLessThanOrEqual(1); // at most the read bookkeeping
    expect((await sync(env, b.token, null, [])).body.changes).toHaveLength(PULL_LIMIT);
    // re-sending what the server already has costs nothing
    const same = await sync(env, a.token, null, batch(0).slice(0, 10));
    expect(same.body.deferred).toBeUndefined();
    // apps from before protocol 2 would drop deferred entries: they get the old answer
    expect((await sync(env, a.token, null, [['n:2026-12-06', 5, NOW]], NOW, { legacy: true })).status).toBe(429);

    // a new UTC day resets the budget
    const next = await sync(env, a.token, null, deferred.map((k) => [k, 1, NOW - 1000]), NOW + 86_400_000);
    expect(next.body.deferred).toBeUndefined();
    expect((env.DB.raw.prepare('SELECT count(*) AS n FROM kv').get() as { n: number }).n).toBe(n * 1000);
  });

  it('a write batch that no longer fits the budget writes nothing (not even the account row)', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    env.DB.raw.prepare("UPDATE users SET quota_day = '2026-12-06', quota_used = ?").run(DAILY_WRITE_LIMIT - 2);
    const before = totalChanges(env);
    const rev = await push(env.DB, account(env), { rows: [['n:2026-12-06', '3', NOW]], reads: 0 }, NOW);
    expect(rev).toBeNull();
    expect(totalChanges(env)).toBe(before);
    expect(userRow(env).rev).toBe(0);
    expect(a.token).toBeTruthy();
  });

  it('caps what one account can store', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    env.DB.raw.prepare('UPDATE users SET key_count = ?').run(MAX_KEYS - 1);
    let r = await sync(env, a.token, null, [['c:2026-12-01:d01', 1, NOW], ['c:2026-12-02:d01', 1, NOW]]);
    // reported apart from invalid entries: the device keeps it and says that the storage is full
    expect(r.body.full).toEqual(['c:2026-12-02:d01']);
    expect(r.body.rejected).toEqual([]);
    // changing a stored entry still works when the account is full
    r = await sync(env, a.token, null, [['c:2026-12-01:d01', 0, NOW + 1]]);
    expect(r.body.full).toBeUndefined();
    expect(env.DB.raw.prepare("SELECT v FROM kv WHERE k = 'c:2026-12-01:d01'").get()).toEqual({ v: '0' });
    // an app from before sees it among the refused entries, as it always did
    r = await sync(env, a.token, null, [['c:2026-12-03:d01', 1, NOW]], NOW, { legacy: true });
    expect(r.body).toMatchObject({ rejected: 1 });
    expect(r.body.full).toBeUndefined();

    env.DB.raw.prepare('UPDATE users SET key_count = 0, bytes_used = ?').run(MAX_BYTES - 100);
    const long = { t: '涅'.repeat(400) }; // 1.2 kB
    r = await sync(env, a.token, null, [['i:big', long, NOW]]);
    expect(r.body.full).toEqual(['i:big']);
    expect(Number(userRow(env).bytes_used)).toBe(MAX_BYTES - 100);
  });

  it('keeps count of stored keys and bytes', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    await sync(env, a.token, null, [['i:x1', { t: 'abc' }, NOW], ['c:2026-12-06:x1', 1, NOW]]);
    await sync(env, a.token, null, [['i:x1', { t: 'abcdef' }, NOW + 1], ['i:x1', { t: 'older' }, NOW]]);
    const actual = env.DB.raw.prepare('SELECT count(*) AS n, sum(length(CAST(k AS BLOB)) + length(CAST(v AS BLOB))) AS bytes FROM kv').get() as { n: number; bytes: number };
    expect(userRow(env)).toMatchObject({ key_count: actual.n, bytes_used: actual.bytes });
  });

  it('enforces a daily read budget; small pulls with nothing new cost nothing', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    await sync(env, a.token, null, Array.from({ length: 1000 }, (_, i) => [`n:${dayKey(Date.UTC(2020, 0, 1), i)}`, 3, NOW - 1000]));
    const quiet = totalChanges(env);
    const tip = (await sync(env, a.token, null, [])).body.cursor; // 1000 rows: charged
    expect(Number(userRow(env).read_used)).toBeGreaterThanOrEqual(2 * PULL_LIMIT);
    const charged = totalChanges(env);
    expect(charged - quiet).toBe(1);
    for (let i = 0; i < 5; i++) await sync(env, a.token, tip, []);
    expect(totalChanges(env)).toBe(charged); // nothing new: no bookkeeping either

    let status = 200;
    let calls = 0;
    while (status === 200 && calls < 1000) {
      const r = await sync(env, a.token, null, []);
      status = r.status;
      calls++;
      if (status === 429) expect(r.body).toMatchObject({ error: 'quota_exceeded', quotaResetAt: nextUtcDay(NOW) });
    }
    expect(status).toBe(429);
    expect(calls).toBeLessThanOrEqual(Math.ceil(DAILY_READ_LIMIT / (2 * PULL_LIMIT + READ_CHARGE_MIN)) + 1);
    expect((await sync(env, a.token, null, [], NOW + 86_400_000)).status).toBe(200);
  });

  it('signing in again to an existing account writes nothing, and is rate limited per account', async () => {
    const env = makeEnv();
    const counts = new Map<string, number>();
    env.RATE_LIMITER = {
      limit: async ({ key }) => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return { success: (counts.get(key) ?? 0) <= 3 };
      },
    } satisfies RateLimiter;
    const credential = await jwt(idClaims());
    const signInWith = (ip: string) =>
      handle(req('POST', '/api/auth/google', { credential }, { 'CF-Connecting-IP': ip }), env, NOW);
    expect((await signInWith('192.0.2.1')).status).toBe(200);
    const after = totalChanges(env);
    expect((await signInWith('192.0.2.2')).status).toBe(200);
    expect((await signInWith('192.0.2.3')).status).toBe(200);
    expect(totalChanges(env)).toBe(after);
    // the same credential from yet another address: the account's own limit applies
    expect((await signInWith('192.0.2.4')).status).toBe(429);
    expect(counts.get('auth-sub:1234567890')).toBe(4);
  });

  it('refreshes old session tokens, up to 90 days after signing in', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    expect((await sync(env, a.token, null, [])).body.token).toBeUndefined();
    const later = NOW + 2 * 86_400_000;
    const r = await sync(env, a.token, null, [], later);
    expect(typeof r.body.token).toBe('string');
    expect(r.body.exp).toBe((Math.floor(later / 1000) + 30 * 86400) * 1000);
    expect((await sync(env, r.body.token!, null, [], later)).status).toBe(200);

    // renewing every 29 days does not keep a session alive for ever
    let token = a.token;
    let t = NOW;
    for (;;) {
      t += 29 * 86_400_000;
      const res = await sync(env, token, null, [], t);
      if (res.status !== 200) break;
      if (res.body.token) token = res.body.token;
    }
    expect(t).toBeLessThanOrEqual(NOW + (SESSION_MAX_AGE_S + 29 * 86_400) * 1000);
    expect((await sync(env, token, null, [], NOW + SESSION_MAX_AGE_S * 1000)).status).toBe(401);
  });

  it('signing out ends that session (and only that one)', async () => {
    const env = makeEnv();
    const DAY = 86_400_000;
    const a = await signIn(env);
    const b = await signIn(env);
    const logout = (token: string, now = NOW) => handle(req('POST', '/api/logout', undefined, { Authorization: `Bearer ${token}` }), env, now);
    // someone else holds a copy of a's token, renewed before the sign-out: it expires later than a's own
    const copy = (await sync(env, a.token, null, [], NOW + 2 * DAY)).body.token!;
    expect(copy).toBeTruthy();
    expect((await logout(a.token, NOW + 3 * DAY)).status).toBe(200);
    expect((await sync(env, a.token, null, [], NOW + 3 * DAY)).status).toBe(401);
    expect((await sync(env, copy, null, [], NOW + 3 * DAY)).status).toBe(401);
    expect((await sync(env, b.token, null, [], NOW + 3 * DAY)).status).toBe(200);
    // signing out twice is fine and records nothing more
    const before = totalChanges(env);
    expect((await logout(a.token, NOW + 3 * DAY)).status).toBe(200);
    expect(totalChanges(env)).toBe(before);
    // a renewed token of the ended session does not bring it back
    const renewedA = await signSession(renewClaims((await verifySession(a.token, SECRET, NOW))!, NOW + 4 * DAY), SECRET);
    expect((await sync(env, renewedA, null, [], NOW + 4 * DAY)).status).toBe(401);

    // a's own token has expired (NOW + 30 days) and other sign-outs clean up: the copy is still refused
    const renewedB = (await sync(env, b.token, null, [], NOW + 29 * DAY)).body.token!;
    expect((await logout(renewedB, NOW + 31 * DAY)).status).toBe(200);
    expect((await sync(env, copy, null, [], NOW + 31 * DAY)).status).toBe(401);
    const sids = () => (env.DB.raw.prepare('SELECT sid FROM revoked ORDER BY sid').all() as { sid: string }[]).map((r) => r.sid);
    const sidOf = async (token: string, now: number) => (await verifySession(token, SECRET, now))!.sid;
    expect(sids()).toEqual([await sidOf(a.token, NOW), await sidOf(renewedB, NOW + 31 * DAY)].sort());

    // dropped once no token of the session can be valid any more: 90 days after signing in (a and b both)
    const c = await signIn(env, '1234567890', NOW + 89 * DAY);
    expect((await logout(c.token, NOW + 89 * DAY)).status).toBe(200);
    expect(sids()).toHaveLength(3);
    const d = await signIn(env, '1234567890', NOW + 91 * DAY);
    expect((await logout(d.token, NOW + 91 * DAY)).status).toBe(200);
    expect(sids()).toEqual([await sidOf(c.token, NOW + 89 * DAY), await sidOf(d.token, NOW + 91 * DAY)].sort());
  });

  it('a session can always be ended: neither the write budget nor syncing at the rate limit block signing out', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const b = await signIn(env);
    const logout = (token: string) => handle(req('POST', '/api/logout', undefined, { Authorization: `Bearer ${token}` }), env, NOW);
    // the write budget is used up (what requests read is recorded outside it: see the bookkeeping test)
    env.DB.raw.prepare("UPDATE users SET quota_day = '2026-12-06', quota_used = ?").run(DAILY_WRITE_LIMIT);
    expect((await sync(env, a.token, null, [['c:2026-12-06:d01', 1, NOW]])).body.deferred).toEqual(['c:2026-12-06:d01']);
    const used = Number(userRow(env).quota_used);
    expect((await logout(a.token)).status).toBe(200);
    expect(await sync(env, a.token, null, [])).toMatchObject({ status: 401, body: { error: 'unauthorized' } });
    expect(Number(userRow(env).quota_used)).toBe(used + 3);

    // someone syncs with the account as fast as the limit allows
    env.RATE_LIMITER = { limit: async ({ key }) => ({ success: !key.startsWith('sync:') }) };
    expect((await sync(env, b.token, null, [])).status).toBe(429);
    expect((await logout(b.token)).status).toBe(200);
    env.RATE_LIMITER = undefined;
    expect((await sync(env, b.token, null, [])).status).toBe(401);

    // only sign-outs beyond the reserve, which nothing else uses, are refused
    const c = await signIn(env);
    env.DB.raw.prepare('UPDATE users SET quota_used = ?').run(DAILY_WRITE_LIMIT + SIGN_OUT_RESERVE - 2);
    const r = await logout(c.token);
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: 'quota_exceeded', quotaResetAt: nextUtcDay(NOW) });
  });

  it('deleting the account does not renew its budgets for the day, and keeps no readable account id', async () => {
    const env = makeEnv();
    let a = await signIn(env);
    const entries = (n: number, from = 0) => Array.from({ length: n }, (_, i) => [`n:${dayKey(Date.UTC(2020, 0, 1), from + i)}`, 3, NOW - 1000]);
    await sync(env, a.token, null, entries(1000));
    await sync(env, a.token, null, entries(1000, 1000));
    const spent = { quota: Number(userRow(env).quota_used), read: Number(userRow(env).read_used), keys: Number(userRow(env).key_count) };
    expect(spent.keys).toBe(2000);

    expect((await handle(req('DELETE', '/api/account', undefined, { Authorization: `Bearer ${a.token}` }), env, NOW)).status).toBe(200);
    // what is kept until the day is over: a keyed hash, the day and two counters
    const kept = env.DB.raw.prepare('SELECT * FROM spent').all() as Record<string, unknown>[];
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept)).not.toContain('1234567890');
    // charged: two rows per entry removed, and the account, spent and purge rows
    const charged = spent.quota + 2 * spent.keys + 6;
    expect(kept[0]).toMatchObject({ day: '2026-12-06', quota_used: charged, read_used: spent.read });
    expect(count(env, 'kv')).toBe(0);
    expect(count(env, 'purge')).toBe(0);

    // signing in again the same day: the account starts with what it spent, deletion and creation included
    const del = (token: string, at: number) => handle(req('DELETE', '/api/account', undefined, { Authorization: `Bearer ${token}` }), env, at);
    a = await signIn(env, '1234567890', NOW + 1000);
    expect(userRow(env)).toMatchObject({ quota_day: '2026-12-06', quota_used: charged + 2, read_used: spent.read });
    // the read budget is carried over too
    env.DB.raw.prepare('UPDATE users SET read_used = ?').run(DAILY_READ_LIMIT);
    expect((await del(a.token, NOW + 2000)).status).toBe(200);
    a = await signIn(env, '1234567890', NOW + 3000);
    expect((await sync(env, a.token, null, [], NOW + 4000)).status).toBe(429);
    env.DB.raw.prepare('UPDATE users SET read_used = 0').run();
    // what is left of the write budget is all it can write
    const left = DAILY_WRITE_LIMIT - Number(userRow(env).quota_used);
    expect(left).toBe(DAILY_WRITE_LIMIT - charged - 2 - 6 - 2);
    expect((await sync(env, a.token, null, entries(1000), NOW + 5000)).body.deferred).toHaveLength(1000 - Math.floor((left - 1) / 2));
    // and once that is used up, deleting it does not let it start over
    expect((await del(a.token, NOW + 6000)).status).toBe(200);
    const t = Math.floor(NOW / 1000);
    const again = await handle(req('POST', '/api/auth/google', { credential: await jwt(idClaims({ iat: t - 10, exp: t + 3600 })) }), env, NOW + 7000);
    expect(again.status).toBe(429);
    expect(await again.json()).toMatchObject({ error: 'quota_exceeded', quotaResetAt: nextUtcDay(NOW) });

    // the hourly job clears the record away once the day is over, and the next UTC day starts afresh
    const tomorrow = NOW + 86_400_000;
    await housekeeping(env.DB, nextUtcDay(NOW) - 1);
    expect(env.DB.raw.prepare('SELECT day FROM spent').all()).toEqual([{ day: '2026-12-06' }]);
    await housekeeping(env.DB, nextUtcDay(NOW));
    expect(count(env, 'spent')).toBe(0);
    a = await signIn(env, '1234567890', tomorrow + 1000);
    expect(Number(userRow(env).quota_used)).toBe(2);
    expect((await sync(env, a.token, null, entries(1000), tomorrow + 2000)).body.deferred).toBeUndefined();
  });

  it('deleting the account and creating it again in a loop stops within the write budget', async () => {
    const env = makeEnv();
    const t = Math.floor(NOW / 1000);
    const credential = await jwt(idClaims({ iat: t - 10, exp: t + 3600 }));
    const before = totalChanges(env);
    let cycles = 0;
    for (;;) {
      const res = await handle(req('POST', '/api/auth/google', { credential }), env, NOW);
      if (res.status !== 200) {
        expect(res.status).toBe(429);
        expect(await res.json()).toMatchObject({ error: 'quota_exceeded', quotaResetAt: nextUtcDay(NOW) });
        break;
      }
      const { token } = (await res.json()) as { token: string };
      expect((await handle(req('DELETE', '/api/account', undefined, { Authorization: `Bearer ${token}` }), env, NOW)).status).toBe(200);
      if (++cycles > DAILY_WRITE_LIMIT) throw new Error('never refused');
    }
    // each cycle is charged what it writes, index entries included: 2 to create, 6 to delete
    expect(cycles).toBe(Math.floor((DAILY_WRITE_LIMIT - 2) / 8) + 1);
    expect(totalChanges(env) - before).toBeLessThanOrEqual(DAILY_WRITE_LIMIT);
    // a refused sign-in writes nothing
    const refused = totalChanges(env);
    expect((await handle(req('POST', '/api/auth/google', { credential }), env, NOW)).status).toBe(429);
    expect(totalChanges(env)).toBe(refused);
    // the next UTC day it can be created again
    await signIn(env, '1234567890', nextUtcDay(NOW) + 1000);
  });

  it('an account created again the same day can always sign out', async () => {
    const env = makeEnv();
    const tag = await accountTag('1234567890', SECRET);
    const logout = (token: string) => handle(req('POST', '/api/logout', undefined, { Authorization: `Bearer ${token}` }), env, NOW);
    // what was spent before the deletion leaves exactly room for creating it again
    env.DB.raw.prepare("INSERT INTO spent (id, day, quota_used, read_used) VALUES (?, '2026-12-06', ?, 0)").run(tag, DAILY_WRITE_LIMIT - 2);
    const a = await signIn(env);
    expect(Number(userRow(env).quota_used)).toBe(DAILY_WRITE_LIMIT);
    expect((await logout(a.token)).status).toBe(200);
    // one row more and it is not created at all (so there is no session to end)
    env.DB.raw.prepare('DELETE FROM users').run();
    env.DB.raw.prepare('UPDATE spent SET quota_used = ?').run(DAILY_WRITE_LIMIT - 1);
    const t = Math.floor(NOW / 1000);
    const res = await handle(req('POST', '/api/auth/google', { credential: await jwt(idClaims({ iat: t - 10, exp: t + 3600 })) }), env, NOW);
    expect(res.status).toBe(429);
    expect(count(env, 'users')).toBe(0);
  });

  it('a large account is gone for every device at once; the hourly job removes the rest of its entries', async () => {
    const env = makeEnv();
    const day = 86_400_000;
    let a = await signIn(env, 'big', NOW - 2 * day);
    const entries = (n: number, from: number, at: number) => Array.from({ length: n }, (_, i) => [`n:${dayKey(Date.UTC(2020, 0, 1), from + i)}`, 3, at]);
    // stored on earlier days (a day's budget fits about 5,000 new entries)
    for (let i = 0; i < 4; i++) {
      const at = NOW - (i < 2 ? 2 : 1) * day;
      expect((await sync(env, a.token, null, entries(1000, i * 1000, at), at)).body.deferred).toBeUndefined();
    }
    const old = account(env, 'big');
    expect(count(env, 'kv WHERE owner = ?', old.owner)).toBe(4000);
    expect(JSON.stringify(env.DB.raw.prepare('SELECT * FROM kv LIMIT 5').all())).not.toContain('big');

    expect((await handle(req('DELETE', '/api/account', undefined, { Authorization: `Bearer ${a.token}` }), env, NOW)).status).toBe(200);
    // told apart from a session that ended: the other devices of the account are not signed in again by themselves
    expect(await sync(env, a.token, null, [])).toMatchObject({ status: 401, body: { error: 'account_deleted' } });
    expect(count(env, 'kv WHERE owner = ?', old.owner)).toBe(4000 - DELETE_AT_ONCE);
    expect(env.DB.raw.prepare('SELECT owner, since FROM purge').all()).toEqual([{ owner: old.owner, since: NOW }]);

    // created again right away: an empty account under a new owner
    a = await signIn(env, 'big', NOW + 1000);
    const fresh = account(env, 'big');
    expect(fresh.owner).not.toBe(old.owner);
    expect(Number(userRow(env, 'big').quota_used)).toBe(2 * DELETE_AT_ONCE + 6 + 2);
    expect((await sync(env, a.token, null, [], NOW + 1000)).body.changes).toEqual([]);
    await sync(env, a.token, null, [['n:2020-01-01', 5, NOW + 2000]], NOW + 2000);

    // each run removes PURGE_PER_RUN entries (oldest deletion first), then the purge row; the new account is untouched
    const runs: number[] = [];
    for (let run = 1; run <= 5; run++) runs.push(await housekeeping(env.DB, NOW + run * 3_600_000));
    expect(runs).toEqual([PURGE_PER_RUN, PURGE_PER_RUN, PURGE_PER_RUN, 0, 0]);
    expect(count(env, 'kv WHERE owner = ?', old.owner)).toBe(0);
    expect(count(env, 'purge')).toBe(0);
    expect((await sync(env, a.token, null, [], NOW + 5 * 3_600_000)).body.changes).toEqual([['n:2020-01-01', 5, NOW + 2000]]);
  });

  it('requests that delete the account at the same time remove DELETE_AT_ONCE entries in all, charged once', async () => {
    const env = makeEnv();
    const day = 86_400_000;
    const fill = async (sub: string) => {
      const a = await signIn(env, sub, NOW - day);
      for (let i = 0; i < 3; i++) {
        const rows = Array.from({ length: 1000 }, (_, j) => [`n:${dayKey(Date.UTC(2020, 0, 1), i * 1000 + j)}`, 3, NOW - day]);
        expect((await sync(env, a.token, null, rows, NOW - day)).body.deferred).toBeUndefined();
      }
      return a;
    };
    const charged = () => (env.DB.raw.prepare('SELECT quota_used FROM spent ORDER BY id').all() as { quota_used: number }[]).map((r) => r.quota_used);

    // two batches that both run after their requests found the account: the second one changes nothing
    await fill('first');
    const first = account(env, 'first');
    const tag = await accountTag('first', SECRET);
    await deleteUser(env.DB, first, tag, NOW);
    const written = totalChanges(env);
    await deleteUser(env.DB, first, tag, NOW);
    expect(totalChanges(env)).toBe(written);
    expect(count(env, 'kv WHERE owner = ?', first.owner)).toBe(3000 - DELETE_AT_ONCE);
    expect(env.DB.raw.prepare('SELECT owner FROM purge').all()).toEqual([{ owner: first.owner }]);
    expect(charged()).toEqual([2 * DELETE_AT_ONCE + 6]);

    // through the API: several requests with the same token at once
    const b = await fill('second');
    const second = account(env, 'second');
    const auth = { Authorization: `Bearer ${b.token}` };
    const answers = await Promise.all(Array.from({ length: 4 }, () => handle(req('DELETE', '/api/account', undefined, auth), env, NOW)));
    expect(answers.map((r) => r.status)).toContain(200);
    expect(count(env, 'kv WHERE owner = ?', second.owner)).toBe(3000 - DELETE_AT_ONCE);
    expect(count(env, 'purge WHERE owner = ?', second.owner)).toBe(1);
    expect(charged()).toEqual([2 * DELETE_AT_ONCE + 6, 2 * DELETE_AT_ONCE + 6]);
  });

  it('the hourly job also drops usage records of past days and sign-outs whose tokens have all expired', async () => {
    const env = makeEnv();
    const s = Math.floor(NOW / 1000);
    env.DB.raw.exec(`INSERT INTO spent (id, day, quota_used, read_used) VALUES ('old', '2026-12-05', 1, 1), ('today', '2026-12-06', 1, 1)`);
    env.DB.raw.exec(`INSERT INTO revoked (sid, exp) VALUES ('expired', ${s - 1}), ('live', ${s + 60})`);
    const waiting: Promise<unknown>[] = [];
    vi.setSystemTime(NOW);
    worker.scheduled({}, env, { waitUntil: (p) => void waiting.push(p) });
    vi.useRealTimers();
    await Promise.all(waiting);
    expect(env.DB.raw.prepare('SELECT id FROM spent').all()).toEqual([{ id: 'today' }]);
    expect(env.DB.raw.prepare('SELECT sid FROM revoked').all()).toEqual([{ sid: 'live' }]);
  });

  it('requests refused over the write budget still pay for what they read (older apps included)', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    const stored = Array.from({ length: 1000 }, (_, i) => [`n:${dayKey(Date.UTC(2020, 0, 1), i)}`, 3, NOW - 1000]);
    await sync(env, a.token, null, stored);
    env.DB.raw.prepare("UPDATE users SET quota_day = '2026-12-06', quota_used = ?").run(DAILY_WRITE_LIMIT);
    const newer = stored.map(([k]) => [k, 4, NOW]);
    const read = () => Number(userRow(env).read_used);
    let before = read();
    const legacy = await sync(env, a.token, null, newer, NOW, { legacy: true });
    expect(legacy.status).toBe(429);
    expect(read() - before).toBe(READ_CHARGE_MIN + 2 * newer.length);
    before = read();
    const current = await sync(env, a.token, null, newer);
    expect(current.body.deferred).toHaveLength(1000);
    expect(read() - before).toBeGreaterThanOrEqual(READ_CHARGE_MIN + 2 * newer.length);
    // so refused requests run into the read budget like any other
    let calls = 0;
    while ((await sync(env, a.token, null, newer, NOW, { legacy: true })).status !== 429 || read() < DAILY_READ_LIMIT) {
      if (++calls > 200) break;
    }
    expect(calls).toBeLessThanOrEqual(Math.ceil(DAILY_READ_LIMIT / (READ_CHARGE_MIN + 2000)) + 1);
    expect(read()).toBeGreaterThanOrEqual(DAILY_READ_LIMIT);
  });

  it('counts stored keys and bytes, and charges writes, by what a batch really changes (requests that overlap)', async () => {
    const env = makeEnv();
    await signIn(env);
    const acct = account(env);
    const actual = () => env.DB.raw.prepare('SELECT count(*) AS n, coalesce(sum(length(CAST(k AS BLOB)) + length(CAST(v AS BLOB))), 0) AS bytes FROM kv').get() as { n: number; bytes: number };
    const counters = () => ({ n: Number(userRow(env).key_count), bytes: Number(userRow(env).bytes_used) });
    const big = JSON.stringify(Array.from({ length: 1200 }, (_, i) => `x${String(i).padStart(23, '0')}`));
    expect(await push(env.DB, acct, { rows: [['o', big, NOW]], reads: 0 }, NOW)).not.toBeNull();
    // ten requests each planned against the 32 kB order and shrink it: only the newest one wins
    for (let i = 1; i <= 10; i++) await push(env.DB, acct, { rows: [['o', `["x${i}"]`, NOW + i]], reads: 0 }, NOW);
    expect(counters()).toEqual(actual());
    // two requests carrying the same 1000 new keys: the second writes, and is charged for, nothing but the account row
    const rows: [string, string, number][] = Array.from({ length: 1000 }, (_, i) => [`n:${dayKey(Date.UTC(2020, 0, 1), i)}`, '3', NOW]);
    expect(await push(env.DB, acct, { rows, reads: 0 }, NOW)).not.toBeNull();
    const quota = Number(userRow(env).quota_used);
    const written = totalChanges(env);
    expect(await push(env.DB, acct, { rows, reads: 0 }, NOW)).not.toBeNull();
    expect(Number(userRow(env).quota_used) - quota).toBe(1);
    expect(totalChanges(env) - written).toBe(1);
    expect(counters()).toEqual(actual());
    expect(counters().n).toBe(1001);
    // the caps are checked against the true numbers
    env.DB.raw.prepare('UPDATE users SET bytes_used = ?').run(MAX_BYTES - actual().bytes + actual().bytes - 10);
    expect(await push(env.DB, acct, { rows: [['i:new', '{"t":"0123456789"}', NOW]], reads: 0 }, NOW)).toBeNull();
  });

  it('bookkeeping past the write budget is one row per request that read something', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    await sync(env, a.token, null, [['c:2026-12-05:d01', 1, NOW - 1000], ['c:2026-12-05:d02', 1, NOW - 1000]]);
    const tip = (await sync(env, a.token, null, [])).body.cursor;
    env.DB.raw.prepare("UPDATE users SET quota_day = '2026-12-06', quota_used = ?, read_day = '2026-12-06', read_used = ?").run(DAILY_WRITE_LIMIT, DAILY_READ_LIMIT - 30 * (READ_CHARGE_MIN + 2));
    const oneRow: [number, string] = [tip[0], 'c:2026-12-05:d01']; // a pull of the last row only
    let ok = 0;
    for (;;) {
      const before = totalChanges(env);
      const r = await sync(env, a.token, oneRow, []);
      if (r.status !== 200) {
        expect(r.status).toBe(429);
        break;
      }
      expect(r.body.changes).toHaveLength(1);
      expect(totalChanges(env) - before).toBe(1);
      ok++;
    }
    expect(ok).toBe(30);
    // not counted in the write budget: it never takes the room kept for signing out
    expect(Number(userRow(env).quota_used)).toBe(DAILY_WRITE_LIMIT);
    expect((await handle(req('POST', '/api/logout', undefined, { Authorization: `Bearer ${a.token}` }), env, NOW)).status).toBe(200);
    expect(MAX_BOOKKEEPING_WRITES).toBe(Math.ceil(DAILY_READ_LIMIT / (READ_CHARGE_MIN + 2)));
  });

  it('starts over when the account was deleted and created again since the device synced', async () => {
    const env = makeEnv();
    const a = await signIn(env);
    for (let i = 0; i < 5; i++) await sync(env, a.token, null, [[`c:2026-12-0${i + 1}:d01`, 1, NOW]]);
    const old = await sync(env, a.token, null, []);
    const { cursor: oldCursor, epoch: oldEpoch } = old.body;
    expect(oldCursor[0]).toBe(5);

    await handle(req('DELETE', '/api/account', undefined, { Authorization: `Bearer ${a.token}` }), env, NOW);
    const again = await signIn(env, '1234567890', NOW + 1000);
    await sync(env, again.token, null, [['c:2026-12-06:d02', 1, NOW + 1000]], NOW + 1000);

    // a device that synced with the deleted account sends its old epoch and cursor
    const r = await sync(env, again.token, oldCursor, [], NOW + 2000, { epoch: oldEpoch });
    expect(r.body.reset).toBe(true);
    expect(r.body.epoch).not.toBe(oldEpoch);
    expect(r.body.changes.map((c) => c[0])).toEqual(['c:2026-12-06:d02']);
    expect((await sync(env, again.token, r.body.cursor, [], NOW + 2000, { epoch: r.body.epoch })).body.reset).toBeUndefined();
    // without an epoch (an app from before), a cursor the account never reached gives it away
    expect((await sync(env, again.token, oldCursor, [], NOW + 2000)).body.reset).toBe(true);
  });

  it('deletes every row of the account and revokes its sessions', async () => {
    const env = makeEnv();
    const a = await signIn(env, 'user-a');
    const other = await signIn(env, 'user-b');
    await sync(env, a.token, null, [['c:2026-12-06:d01', 1, NOW]]);
    await sync(env, other.token, null, [['c:2026-12-06:d01', 1, NOW]]);
    const { owner } = account(env, 'user-a');
    expect(count(env, 'kv WHERE owner = ?', owner)).toBe(1);

    const res = await handle(req('DELETE', '/api/account', undefined, { Authorization: `Bearer ${a.token}` }), env, NOW);
    expect(res.status).toBe(200);
    // a small account is removed at once: nothing is left for the hourly job
    expect(count(env, 'kv WHERE owner = ?', owner)).toBe(0);
    expect(count(env, 'purge')).toBe(0);
    expect(count(env, "users WHERE sub = 'user-a'")).toBe(0);
    expect((await sync(env, a.token, null, [])).status).toBe(401);
    // other accounts are untouched
    expect((await sync(env, other.token, null, [])).body.changes).toHaveLength(1);

    // signing in again creates a fresh account; the old token stays revoked
    const again = await signIn(env, 'user-a', NOW + 1000);
    expect((await sync(env, again.token, null, [], NOW + 1000)).body.changes).toEqual([]);
    expect((await sync(env, a.token, null, [], NOW + 1000)).status).toBe(401);
  });
});

describe('migrations', () => {
  it('0004 moves the entries of existing accounts under a random owner id', () => {
    expect(MIGRATION_FILES[3]).toBe('0004_owner_purge.sql');
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, 0, 3);
    db.exec(`INSERT INTO users (sub, gen, created_at, updated_at, key_count) VALUES ('sub-a', 1, 1, 1, 2), ('sub-b', 2, 2, 2, 1)`);
    db.exec(`INSERT INTO kv (sub, k, v, u, rev) VALUES ('sub-a', 'o', '[]', 1, 1), ('sub-a', 'n:2026-12-06', '3', 1, 1), ('sub-b', 'o', '[]', 1, 1), ('gone', 'o', '[]', 1, 1)`);
    applyMigrations(db, 3, 4);
    const users = db.prepare('SELECT sub, owner FROM users ORDER BY sub').all() as { sub: string; owner: string }[];
    expect(users.map((u) => u.owner)).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[0-9a-f]{32}$/)]);
    expect(users[0]!.owner).not.toBe(users[1]!.owner);
    const rows = db.prepare('SELECT sub, k FROM kv ORDER BY sub, k').all() as { sub: string; k: string }[];
    expect(rows).toEqual(
      [
        { sub: users[0]!.owner, k: 'n:2026-12-06' },
        { sub: users[0]!.owner, k: 'o' },
        { sub: users[1]!.owner, k: 'o' },
      ].sort((x, y) => (x.sub + x.k < y.sub + y.k ? -1 : 1)),
    );
  });
});

describe('migration 0005', () => {
  it('is the last one, and renames the column that holds the owner of an entry', () => {
    expect(MIGRATION_FILES.at(-1)).toBe('0005_kv_owner.sql');
    const db = createTestD1().raw;
    const columns = (db.prepare("SELECT name FROM pragma_table_info('kv')").all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(['owner', 'k', 'v', 'u', 'rev']);
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'kv_sub_rev'").get()).toEqual({ sql: 'CREATE INDEX kv_sub_rev ON kv (owner, rev, k)' });
  });

  it('Workers from before it write nothing on the new schema', () => {
    const db = createTestD1().raw;
    db.exec(`INSERT INTO users (sub, gen, created_at, updated_at, owner) VALUES ('sub-a', 1, 1, 1, 'owner-a')`);
    const before = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    // the Worker that 0005 replaces keeps entries under kv.sub
    expect(() => db.prepare('SELECT k, v, u FROM kv WHERE sub = ?1 AND k IN (SELECT value FROM json_each(?2))').all('owner-a', '["o"]')).toThrow(/no such column: sub/);
    expect(() => db.prepare("INSERT INTO kv (sub, k, v, u, rev) VALUES ('owner-a', 'o', '[]', 1, 1)").run()).toThrow(/sub/);
    expect(() => db.prepare("DELETE FROM kv WHERE sub = 'owner-a'").run()).toThrow(/no such column: sub/);
    // one from before 0004 creates accounts without an owner
    expect(() =>
      db
        .prepare(
          `INSERT INTO users (sub, gen, rev, created_at, updated_at, quota_day, quota_used, read_day, read_used)
           SELECT 'sub-b', 2, 0, 2, 2, '', 0, '', 0 FROM (SELECT 1) WHERE true ON CONFLICT (sub) DO NOTHING`,
        )
        .run(),
    ).toThrow(/users.owner is required/);
    expect((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n).toBe(before);
  });

  it('this Worker writes nothing on the schema from before it', async () => {
    const env = makeEnv(createTestD1(4));
    const a = await signIn(env);
    env.DB.raw.exec(`INSERT INTO purge (owner, since) VALUES ('gone', 1)`);
    env.DB.raw.exec(`INSERT INTO kv (sub, k, v, u, rev) VALUES ('gone', 'o', '[]', 1, 1)`);
    // (total_changes() also counts what a failed batch rolled back: compare the tables instead)
    const tables = () => ['users', 'kv', 'purge', 'spent', 'revoked'].map((t) => env.DB.raw.prepare(`SELECT * FROM ${t}`).all());
    const before = JSON.stringify(tables());
    expect((await sync(env, a.token, null, [['c:2026-12-06:d01', 1, NOW]])).status).toBe(500);
    expect((await sync(env, a.token, null, [])).status).toBe(500);
    expect((await handle(req('DELETE', '/api/account', undefined, { Authorization: `Bearer ${a.token}` }), env, NOW)).status).toBe(500);
    await expect(housekeeping(env.DB, NOW)).rejects.toThrow(/owner/);
    expect(JSON.stringify(tables())).toBe(before);
    // once it is applied, the same requests work
    applyMigrations(env.DB.raw, 4);
    expect((await sync(env, a.token, null, [['c:2026-12-06:d01', 1, NOW]])).body.changes).toEqual([]);
    expect(await housekeeping(env.DB, NOW)).toBe(1);
  });

  it('repairs what a Worker from before 0004 could do while 0004 was deployed, and nothing else', async () => {
    const env = makeEnv(createTestD1(4));
    const db = env.DB.raw;
    // sub-a pushed through the old Worker (an entry under its Google id, counted as a new key);
    // sub-c was created by it (no owner) and then stored entries under ''; an account deleted by it
    // left its entries without a purge row; sub-d was not touched
    db.exec(`INSERT INTO users (sub, gen, created_at, updated_at, owner, key_count, bytes_used) VALUES
      ('sub-a', 1, 100, 100, 'owner-a', 3, 999), ('sub-c', 2, 200, 200, '', 1, 50), ('sub-d', 3, 300, 300, 'owner-d', 1, 3)`);
    db.exec(`INSERT INTO kv (sub, k, v, u, rev) VALUES
      ('owner-a', 'o', '[]', 1, 1), ('owner-a', 'i:x1', '{"t":"a"}', 1, 1), ('sub-a', 'i:x1', '{"t":"b"}', 2, 2),
      ('', 'o', '["x"]', 1, 1), ('owner-gone', 'o', '[]', 1, 1), ('owner-d', 'o', '[]', 1, 1)`);
    db.exec(`INSERT INTO purge (owner, since) VALUES ('owner-gone', 5)`);
    applyMigrations(db, 4);

    const users = db.prepare('SELECT sub, owner, created_at, key_count, bytes_used FROM users ORDER BY sub').all();
    expect(users).toEqual([
      // a new epoch: its devices start over and send their records again, under its owner
      { sub: 'sub-a', owner: 'owner-a', created_at: 101, key_count: 2, bytes_used: 'o[]i:x1{"t":"a"}'.length },
      { sub: 'sub-c', owner: expect.stringMatching(/^[0-9a-f]{32}$/), created_at: 201, key_count: 0, bytes_used: 0 },
      { sub: 'sub-d', owner: 'owner-d', created_at: 300, key_count: 1, bytes_used: 3 },
    ]);
    // entries of no account are queued for the hourly job (a deletion already queued keeps its place)
    const purge = db.prepare('SELECT owner, since FROM purge ORDER BY owner').all() as { owner: string; since: number }[];
    expect(purge.map((p) => p.owner)).toEqual(['', 'owner-gone', 'sub-a']);
    expect(purge[1]!.since).toBe(5);
    expect(await housekeeping(env.DB, NOW)).toBe(3);
    expect(db.prepare('SELECT owner, k FROM kv ORDER BY owner, k').all()).toEqual([
      { owner: 'owner-a', k: 'i:x1' },
      { owner: 'owner-a', k: 'o' },
      { owner: 'owner-d', k: 'o' },
    ]);
    expect(count(env, 'purge')).toBe(0);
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
