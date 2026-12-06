import { type Change, encodeValue, isValidEntry, isValidTimestamp } from '../../src/lib/kv';
import { type Cursor, deleteUser, getUser, pull, push, type Row, upsertUser } from './db';
import { AuthError, verifyGoogleIdToken } from './google';
import { assertSecret, newClaims, SESSION_REFRESH_AFTER_S, type SessionClaims, signSession, verifySession } from './session';
import type { Env } from './types';

/**
 * 涅槃 Nirvana sync API (Cloudflare Workers + D1)
 *
 *   POST   /api/auth/google  {credential}           → {token, exp, sub, user}
 *   POST   /api/sync         {cursor, changes}      → {cursor, changes, more, rejected, token?, exp?}
 *   DELETE /api/account                             → {ok}
 *   GET    /api/health                              → {ok}
 */

const MAX_AUTH_BODY = 8 * 1024;
const MAX_SYNC_BODY = 2 * 1024 * 1024;
const MAX_PUSH = 1000;

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...extra } });
}

function allowedOrigins(env: Env): Set<string> {
  return new Set(
    (env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** Reads a JSON body of at most `max` bytes. */
async function readJson(req: Request, max: number): Promise<unknown> {
  const type = req.headers.get('Content-Type') ?? '';
  if (!/^application\/json\b/i.test(type)) throw new HttpError(415, 'unsupported_media_type');
  const declared = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, 'too_large');
  if (!req.body) throw new HttpError(400, 'bad_request');
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new HttpError(413, 'too_large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, 'bad_json');
  }
}

async function rateLimit(env: Env, key: string): Promise<void> {
  if (!env.RATE_LIMITER) return;
  try {
    const { success } = await env.RATE_LIMITER.limit({ key });
    if (!success) throw new HttpError(429, 'rate_limited');
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // the limiter is best effort: never fail a request because it is unavailable
  }
}

async function authenticate(req: Request, env: Env, nowMs: number): Promise<SessionClaims> {
  const header = req.headers.get('Authorization') ?? '';
  const m = /^Bearer ([A-Za-z0-9._-]{1,1024})$/.exec(header);
  if (!m) throw new HttpError(401, 'unauthorized');
  const claims = await verifySession(m[1]!, env.SESSION_SECRET, nowMs);
  if (!claims) throw new HttpError(401, 'unauthorized');
  return claims;
}

// ---------------------------------------------------------------- handlers

async function handleAuth(req: Request, env: Env, nowMs: number): Promise<Response> {
  await rateLimit(env, `auth:${req.headers.get('CF-Connecting-IP') ?? 'unknown'}`);
  const body = (await readJson(req, MAX_AUTH_BODY)) as { credential?: unknown } | null;
  let profile;
  try {
    profile = await verifyGoogleIdToken(body?.credential, env.GOOGLE_CLIENT_ID, nowMs);
  } catch (e) {
    if (e instanceof AuthError) {
      throw e.code === 'jwks_unavailable' ? new HttpError(503, 'auth_unavailable') : new HttpError(401, e.code);
    }
    throw e;
  }
  const gen = await upsertUser(env.DB, profile.sub, nowMs);
  const claims = newClaims(profile.sub, gen, nowMs);
  return json({
    token: await signSession(claims, env.SESSION_SECRET),
    exp: claims.exp * 1000,
    sub: profile.sub,
    user: { name: profile.name, ...(profile.email ? { email: profile.email } : {}), ...(profile.picture ? { picture: profile.picture } : {}) },
  });
}

function parseCursor(c: unknown): Cursor {
  if (c === null || c === undefined) return [0, ''];
  if (!Array.isArray(c) || c.length !== 2 || !Number.isSafeInteger(c[0]) || c[0] < 0 || typeof c[1] !== 'string' || c[1].length > 64) {
    throw new HttpError(400, 'bad_cursor');
  }
  return [c[0], c[1]];
}

async function handleSync(req: Request, env: Env, nowMs: number): Promise<Response> {
  const claims = await authenticate(req, env, nowMs);
  await rateLimit(env, `sync:${claims.sub}`);
  const user = await getUser(env.DB, claims.sub);
  if (!user || user.gen !== claims.gen) throw new HttpError(401, 'unauthorized');

  const body = (await readJson(req, MAX_SYNC_BODY)) as { cursor?: unknown; changes?: unknown } | null;
  if (!body || typeof body !== 'object') throw new HttpError(400, 'bad_request');
  const cursor = parseCursor(body.cursor);
  const changes = body.changes ?? [];
  if (!Array.isArray(changes) || changes.length > MAX_PUSH) throw new HttpError(400, 'bad_changes');

  // invalid entries are skipped (and counted) rather than failing the whole batch,
  // so one bad entry can never block a device from syncing
  const rows: Row[] = [];
  let rejected = 0;
  for (const c of changes as unknown[]) {
    if (Array.isArray(c) && c.length === 3) {
      const [k, v, u] = c as [unknown, unknown, unknown];
      if (typeof k === 'string' && isValidEntry(k, v) && isValidTimestamp(u, nowMs)) {
        rows.push([k, encodeValue(v), u]);
        continue;
      }
    }
    rejected++;
  }

  if (!(await push(env.DB, claims.sub, rows, nowMs))) throw new HttpError(429, 'quota_exceeded');

  const { rows: newer, more } = await pull(env.DB, claims.sub, cursor);
  const out: Change[] = [];
  for (const r of newer) out.push([r.k, JSON.parse(r.v), r.u]);
  const last = newer[newer.length - 1];

  const res: Record<string, unknown> = { cursor: last ? [last.rev, last.k] : cursor, changes: out, more, rejected };
  if (Math.floor(nowMs / 1000) - claims.iat > SESSION_REFRESH_AFTER_S) {
    const fresh = newClaims(claims.sub, claims.gen, nowMs);
    res.token = await signSession(fresh, env.SESSION_SECRET);
    res.exp = fresh.exp * 1000;
  }
  return json(res);
}

async function handleDelete(req: Request, env: Env, nowMs: number): Promise<Response> {
  const claims = await authenticate(req, env, nowMs);
  await rateLimit(env, `sync:${claims.sub}`);
  const user = await getUser(env.DB, claims.sub);
  if (!user || user.gen !== claims.gen) throw new HttpError(401, 'unauthorized');
  await deleteUser(env.DB, claims.sub);
  return json({ ok: true });
}

// ---------------------------------------------------------------- entry

export async function handle(req: Request, env: Env, nowMs = Date.now()): Promise<Response> {
  const origin = req.headers.get('Origin');
  const allowed = allowedOrigins(env);
  // browsers always send Origin on cross-origin calls; other sites may not use this API
  if (origin !== null && !allowed.has(origin)) return json({ error: 'origin_not_allowed' }, 403, { Vary: 'Origin' });
  const cors = origin ? corsHeaders(origin) : {};

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Cache-Control': 'no-store' } });

  const { pathname } = new URL(req.url);
  let res: Response;
  try {
    assertSecret(env.SESSION_SECRET);
    if (pathname === '/api/health' && req.method === 'GET') res = json({ ok: true });
    else if (pathname === '/api/auth/google' && req.method === 'POST') res = await handleAuth(req, env, nowMs);
    else if (pathname === '/api/sync' && req.method === 'POST') res = await handleSync(req, env, nowMs);
    else if (pathname === '/api/account' && req.method === 'DELETE') res = await handleDelete(req, env, nowMs);
    else if (['/api/health', '/api/auth/google', '/api/sync', '/api/account'].includes(pathname)) res = json({ error: 'method_not_allowed' }, 405);
    else res = json({ error: 'not_found' }, 404);
  } catch (e) {
    if (e instanceof HttpError) res = json({ error: e.code }, e.status);
    else {
      console.error('unhandled error', e instanceof Error ? e.message : String(e));
      res = json({ error: 'internal' }, 500);
    }
  }
  for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
  return res;
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env);
  },
};
