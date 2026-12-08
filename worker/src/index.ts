import { type Change, encodeValue, incomingWins, isValidEntry, isValidTimestamp } from '../../src/lib/kv';
import {
  byteLength,
  chargeReads,
  currentRows,
  type Cursor,
  DAILY_READ_LIMIT,
  DAILY_WRITE_LIMIT,
  deleteUser,
  getUser,
  housekeeping,
  MAX_BYTES,
  MAX_KEYS,
  nextUtcDay,
  pull,
  push,
  READ_CHARGE_MIN,
  revokeSession,
  type Row,
  type User,
  upsertUser,
  usedToday,
  utcDay,
} from './db';
import { AuthError, verifyGoogleIdToken } from './google';
import {
  accountTag,
  assertSecret,
  newClaims,
  renewClaims,
  SESSION_MAX_AGE_S,
  SESSION_REFRESH_AFTER_S,
  type SessionClaims,
  signSession,
  verifySession,
} from './session';
import type { Env } from './types';

/**
 * 涅槃 Nirvana sync API (Cloudflare Workers + D1)
 *
 *   POST   /api/auth/google  {credential}                 → {token, exp, sub, user}
 *   POST   /api/sync         {v: 2, cursor, epoch?, changes}
 *                            → {cursor, changes, more, epoch, now, rejected, reset?, deferred?, full?, quotaResetAt?, token?, exp?}
 *   POST   /api/logout                                    → {ok}
 *   DELETE /api/account                                   → {ok}
 *   GET    /api/health                                    → {ok}
 *   (hourly) scheduled                                    removes what deleted accounts left (see housekeeping)
 *
 * Sync: the device pushes its pending changes and pulls everything written after its cursor.
 *   rejected  keys the server refuses (invalid, or dated too far ahead)
 *   deferred  keys not written because the daily budget is used up; send them again after quotaResetAt
 *   full      keys not stored because the account's storage is full (older clients get them in rejected)
 *   reset     the account was deleted and created again since `epoch`: the pull started over
 *   now       the server clock (ms), so a device whose clock is off can stamp its edits correctly
 */

const MAX_AUTH_BODY = 8 * 1024;
const MAX_SYNC_BODY = 2 * 1024 * 1024;
const MAX_PUSH = 1000;

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

const quotaExceeded = (nowMs: number) => new HttpError(429, 'quota_exceeded', { quotaResetAt: nextUtcDay(nowMs) });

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

/** The account of a live session: not deleted since the token was issued, not signed out. */
async function authorize(env: Env, claims: SessionClaims): Promise<User> {
  const user = await getUser(env.DB, claims.sub, claims.sid);
  // deleted (and maybe created again) since the session began: said apart from a session that ended, so
  // the other devices of the account do not sign in again by themselves (only the session's holder sees it)
  if (!user || user.gen !== claims.gen) throw new HttpError(401, 'account_deleted');
  if (user.revoked) throw new HttpError(401, 'unauthorized');
  return user;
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
  // one Google credential stays valid for an hour: replaying it must not mint sessions without limit
  await rateLimit(env, `auth-sub:${profile.sub}`);
  const gen = await upsertUser(env.DB, profile.sub, await accountTag(profile.sub, env.SESSION_SECRET), nowMs);
  // the account was deleted today and its write budget is used up: it can be created again tomorrow
  if (gen === null) throw quotaExceeded(nowMs);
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
  const body = (await readJson(req, MAX_SYNC_BODY)) as { v?: unknown; cursor?: unknown; epoch?: unknown; changes?: unknown } | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_request');
  let cursor = parseCursor(body.cursor);
  const changes = body.changes ?? [];
  if (!Array.isArray(changes) || changes.length > MAX_PUSH) throw new HttpError(400, 'bad_changes');
  if (body.epoch !== undefined && !Number.isSafeInteger(body.epoch)) throw new HttpError(400, 'bad_epoch');
  // clients from before deferred writes existed would drop what the server does not take
  const legacy = body.v !== 2;

  const user = await authorize(env, claims);
  const today = utcDay(nowMs);
  if (usedToday(user.read_day, user.read_used, today) >= DAILY_READ_LIMIT) throw quotaExceeded(nowMs);

  // the account was deleted and created again since this device synced: its cursor means nothing now
  const reset = body.epoch !== undefined ? body.epoch !== user.epoch : cursor[0] > user.rev;
  if (reset) cursor = [0, ''];

  // invalid entries are refused one by one rather than failing the whole batch,
  // so one bad entry can never block a device from syncing
  const incoming = new Map<string, Row>();
  const rejected: string[] = [];
  let rejectedCount = 0;
  for (const c of changes as unknown[]) {
    if (Array.isArray(c) && c.length === 3) {
      const [k, v, u] = c as [unknown, unknown, unknown];
      if (typeof k === 'string' && isValidEntry(k, v) && isValidTimestamp(u, nowMs)) {
        const s = encodeValue(v);
        const prev = incoming.get(k);
        if (!prev || incomingWins(u, s, prev[2], prev[1])) incoming.set(k, [k, s, u]);
        continue;
      }
      if (typeof k === 'string' && k.length <= 64) rejected.push(k);
    }
    rejectedCount++;
  }

  // only entries that win last-writer-wins are written, and only they count against the budget
  let reads = 0;
  const deferred: string[] = [];
  const full: string[] = [];
  let written: { rev: number; lastKey: string } | null = null;
  // a 429 still records what the request read: refusing must not make reading free
  const overBudget = async () => {
    if (reads) await chargeReads(env.DB, claims.sub, reads, nowMs);
    reads = 0;
    return quotaExceeded(nowMs);
  };
  if (incoming.size) {
    const current = await currentRows(env.DB, user.owner, [...incoming.keys()]);
    reads += READ_CHARGE_MIN + 2 * incoming.size;
    const budget = DAILY_WRITE_LIMIT - usedToday(user.quota_day, user.quota_used, today);
    const rows: Row[] = [];
    let keys = 0;
    let bytes = 0;
    for (const row of incoming.values()) {
      const [k, s, u] = row;
      const cur = current.get(k);
      if (cur && !incomingWins(u, s, cur.u, cur.v)) continue; // the server has this version or a newer one
      const newKeys = cur ? 0 : 1;
      const newBytes = cur ? byteLength(s) - byteLength(cur.v) : byteLength(k) + byteLength(s);
      // (an estimate: push() checks the caps again, exactly, inside its transaction)
      if ((newKeys && user.key_count + keys + newKeys > MAX_KEYS) || (newBytes > 0 && user.bytes_used + bytes + newBytes > MAX_BYTES)) {
        if (legacy) rejected.push(k);
        else full.push(k);
        rejectedCount++;
        continue;
      }
      // the account row once per batch, then two rows (entry and index) per entry
      if (1 + 2 * (rows.length + 1) > budget) {
        deferred.push(k);
        continue;
      }
      rows.push(row);
      keys += newKeys;
      bytes += newBytes;
    }
    if (legacy && deferred.length) throw await overBudget();
    if (rows.length) {
      const rev = await push(env.DB, { sub: claims.sub, gen: user.gen, owner: user.owner }, { rows, reads }, nowMs);
      if (rev === null) {
        // the budget or the storage ran out meanwhile (another device of the account pushed at the same time)
        if (legacy) throw await overBudget();
        deferred.push(...rows.map(([k]) => k));
      } else {
        reads = 0; // recorded with the batch
        written = { rev, lastKey: rows.reduce((max, [k]) => (k > max ? k : max), '') };
      }
    }
  }

  const { rows: newer, more } = await pull(env.DB, user.owner, cursor, written?.rev);
  if (newer.length) reads += READ_CHARGE_MIN + 2 * newer.length;
  if (reads) await chargeReads(env.DB, claims.sub, reads, nowMs);
  const out: Change[] = [];
  for (const r of newer) out.push([r.k, JSON.parse(r.v), r.u]);
  const last = newer[newer.length - 1];
  let next: Cursor = last ? [last.rev, last.k] : cursor;
  // everything before this batch has been sent: the batch itself is what the device just pushed
  if (written && !more) next = [written.rev, written.lastKey];

  const res: Record<string, unknown> = {
    cursor: next,
    changes: out,
    more,
    epoch: user.epoch,
    now: nowMs,
    rejected: legacy ? rejectedCount : rejected,
  };
  if (reset) res.reset = true;
  if (deferred.length) {
    res.deferred = deferred;
    res.quotaResetAt = nextUtcDay(nowMs);
  }
  if (full.length) res.full = full;
  if (Math.floor(nowMs / 1000) - claims.iat > SESSION_REFRESH_AFTER_S) {
    const renewed = renewClaims(claims, nowMs);
    if (renewed.exp > claims.exp) {
      res.token = await signSession(renewed, env.SESSION_SECRET);
      res.exp = renewed.exp * 1000;
    }
  }
  return json(res);
}

async function handleLogout(req: Request, env: Env, nowMs: number): Promise<Response> {
  const claims = await authenticate(req, env, nowMs);
  // its own limit: syncing as fast as the limit allows must not keep a session from being ended
  await rateLimit(env, `logout:${claims.sub}`);
  const user = await getUser(env.DB, claims.sub, claims.sid);
  // a session of a deleted account, or one already ended, is over anyway
  if (user && user.gen === claims.gen && !user.revoked) {
    // listed until every token of the session has expired: renewed copies of it expire later than this one
    const ended = await revokeSession(env.DB, claims.sub, claims.gen, claims.sid, claims.auth + SESSION_MAX_AGE_S, nowMs);
    if (ended === 'over') throw quotaExceeded(nowMs);
  }
  return json({ ok: true });
}

async function handleDelete(req: Request, env: Env, nowMs: number): Promise<Response> {
  const claims = await authenticate(req, env, nowMs);
  await rateLimit(env, `sync:${claims.sub}`);
  const user = await authorize(env, claims);
  await deleteUser(env.DB, { sub: claims.sub, gen: user.gen, owner: user.owner }, await accountTag(claims.sub, env.SESSION_SECRET), nowMs);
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
    else if (pathname === '/api/logout' && req.method === 'POST') res = await handleLogout(req, env, nowMs);
    else if (pathname === '/api/account' && req.method === 'DELETE') res = await handleDelete(req, env, nowMs);
    else if (['/api/health', '/api/auth/google', '/api/sync', '/api/logout', '/api/account'].includes(pathname)) res = json({ error: 'method_not_allowed' }, 405);
    else res = json({ error: 'not_found' }, 404);
  } catch (e) {
    if (e instanceof HttpError) res = json({ error: e.code, ...e.extra }, e.status);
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
  // the hourly Cron Trigger (wrangler.toml)
  scheduled(_controller: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): void {
    ctx.waitUntil(housekeeping(env.DB, Date.now()));
  },
};
