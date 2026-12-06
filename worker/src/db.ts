import type { D1Database } from './types';

/** All SQL of the sync API. The LWW rule here must match `incomingWins` in src/lib/kv.ts. */

export const PULL_LIMIT = 1000;

/*
 * Per-account limits. They keep a single account from using up the database's free allowance
 * (100k rows written and 5M rows read per day, 500 MB). Units are rows as D1 counts them:
 * storing an entry writes two rows (the kv row and its index entry) and each write batch also
 * updates the account row; returning an entry reads about two rows.
 */
/** rows written per account per UTC day */
export const DAILY_WRITE_LIMIT = 10_000;
/** rows read per account per UTC day */
export const DAILY_READ_LIMIT = 200_000;
/** the least a request that reads entries is charged (the account row, lookups, bookkeeping) */
export const READ_CHARGE_MIN = 50;
/** what one account may store */
export const MAX_KEYS = 50_000;
export const MAX_BYTES = 8 * 1024 * 1024;

/** [key, JSON text of the value, timestamp] */
export type Row = [k: string, v: string, u: number];
export type Cursor = [rev: number, key: string];

export interface User {
  gen: number;
  rev: number;
  /** identifies this incarnation of the account: it changes when the account is deleted and created again */
  epoch: number;
  quota_day: string;
  quota_used: number;
  read_day: string;
  read_used: number;
  key_count: number;
  bytes_used: number;
  /** 1 when the session asked about was ended by signing out */
  revoked: number;
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
/** start of the next UTC day (ms): when the daily budgets reset */
export const nextUtcDay = (ms: number): number => (Math.floor(ms / 86_400_000) + 1) * 86_400_000;
/** what a daily budget has used today */
export const usedToday = (day: string, used: number, today: string): number => (day === today ? used : 0);

const utf8 = new TextEncoder();
export const byteLength = (s: string): number => utf8.encode(s).length;

/**
 * Returns the account's session generation, creating the account on its first sign-in.
 * Signing in to an existing account writes nothing.
 */
export async function upsertUser(db: D1Database, sub: string, nowMs: number): Promise<number> {
  const found = await db.prepare('SELECT gen FROM users WHERE sub = ?1').bind(sub).first<{ gen: number }>();
  if (found) return found.gen;
  const [, created] = await db.batch<{ gen: number }>([
    db.prepare('INSERT INTO users (sub, gen, rev, created_at, updated_at) VALUES (?1, ?2, 0, ?2, ?2) ON CONFLICT (sub) DO NOTHING').bind(sub, nowMs),
    db.prepare('SELECT gen FROM users WHERE sub = ?1').bind(sub),
  ]);
  const gen = created?.results[0]?.gen;
  if (typeof gen !== 'number') throw new Error('user upsert failed');
  return gen;
}

/** The account, its budgets, and whether the session `sid` was ended. */
export function getUser(db: D1Database, sub: string, sid: string): Promise<User | null> {
  return db
    .prepare(
      `SELECT gen, rev, created_at AS epoch, quota_day, quota_used, read_day, read_used, key_count, bytes_used,
         EXISTS (SELECT 1 FROM revoked WHERE sid = ?2) AS revoked
       FROM users WHERE sub = ?1`,
    )
    .bind(sub, sid)
    .first<User>();
}

/** What the server currently stores for these keys. */
export async function currentRows(db: D1Database, sub: string, keys: string[]): Promise<Map<string, { v: string; u: number }>> {
  if (!keys.length) return new Map();
  const { results } = await db
    .prepare('SELECT k, v, u FROM kv WHERE sub = ?1 AND k IN (SELECT value FROM json_each(?2))')
    .bind(sub, JSON.stringify(keys))
    .all<{ k: string; v: string; u: number }>();
  return new Map(results.map((r) => [r.k, { v: r.v, u: r.u }]));
}

export interface WritePlan {
  rows: Row[];
  /** rows written, as charged to the daily budget */
  writes: number;
  /** rows read so far by this request */
  reads: number;
  /** new keys, and the change in stored bytes */
  keys: number;
  bytes: number;
}

/**
 * Writes a batch in one transaction: the account's rev is bumped once and every row that still
 * wins last-writer-wins is stored with it. The UPDATE only runs while the account is within its
 * budgets, and it stamps the batch with a fresh id that the INSERT requires, so a batch over
 * budget writes nothing at all. Returns the rev of the batch, or null when nothing was written.
 */
export async function push(db: D1Database, sub: string, gen: number, plan: WritePlan, nowMs: number): Promise<number | null> {
  if (!plan.rows.length) return null;
  const day = utcDay(nowMs);
  const id = crypto.randomUUID();
  const [update] = await db.batch<{ rev: number }>([
    db
      .prepare(
        `UPDATE users SET
           rev = rev + 1,
           quota_used = (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + ?3,
           quota_day = ?2,
           read_used = (CASE WHEN read_day = ?2 THEN read_used ELSE 0 END) + ?4,
           read_day = ?2,
           key_count = key_count + ?5,
           bytes_used = bytes_used + ?6,
           push_id = ?7,
           updated_at = ?8
         WHERE sub = ?1 AND gen = ?9
           AND (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + ?3 <= ?10
           AND (?5 <= 0 OR key_count + ?5 <= ?11)
           AND (?6 <= 0 OR bytes_used + ?6 <= ?12)
         RETURNING rev`,
      )
      .bind(sub, day, plan.writes, plan.reads, plan.keys, plan.bytes, id, nowMs, gen, DAILY_WRITE_LIMIT, MAX_KEYS, MAX_BYTES),
    db
      .prepare(
        `INSERT INTO kv (sub, k, v, u, rev)
         SELECT ?1, j.value ->> 0, j.value ->> 1, j.value ->> 2, users.rev
         FROM json_each(?2) AS j, users
         WHERE users.sub = ?1 AND users.push_id = ?3
         ON CONFLICT (sub, k) DO UPDATE SET v = excluded.v, u = excluded.u, rev = excluded.rev
         WHERE excluded.u > kv.u OR (excluded.u = kv.u AND excluded.v > kv.v)`,
      )
      .bind(sub, JSON.stringify(plan.rows), id),
  ]);
  const rev = update?.results[0]?.rev;
  return typeof rev === 'number' ? rev : null;
}

/** Records reads that no write batch recorded (one row written, also charged). */
export async function chargeReads(db: D1Database, sub: string, reads: number, nowMs: number): Promise<void> {
  const day = utcDay(nowMs);
  await db
    .prepare(
      `UPDATE users SET
         read_used = (CASE WHEN read_day = ?2 THEN read_used ELSE 0 END) + ?3,
         read_day = ?2,
         quota_used = (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + 1,
         quota_day = ?2
       WHERE sub = ?1`,
    )
    .bind(sub, day, reads)
    .run();
}

/**
 * Everything written after `cursor`, in (rev, key) order. `below` leaves out the rows of revs
 * from that one on (the batch this request just wrote: the device has those already).
 */
export async function pull(
  db: D1Database,
  sub: string,
  cursor: Cursor,
  below = Number.MAX_SAFE_INTEGER,
): Promise<{ rows: { k: string; v: string; u: number; rev: number }[]; more: boolean }> {
  const { results } = await db
    .prepare('SELECT k, v, u, rev FROM kv WHERE sub = ?1 AND (rev, k) > (?2, ?3) AND rev < ?5 ORDER BY rev, k LIMIT ?4')
    .bind(sub, cursor[0], cursor[1], PULL_LIMIT + 1, below)
    .all<{ k: string; v: string; u: number; rev: number }>();
  const more = results.length > PULL_LIMIT;
  return { rows: more ? results.slice(0, PULL_LIMIT) : results, more };
}

/**
 * Ends one session (signing out) until it would have expired anyway. It costs writes like any
 * other request, so it is charged to the account's budget; over budget it does nothing.
 */
export async function revokeSession(db: D1Database, sub: string, gen: number, sid: string, exp: number, nowMs: number): Promise<boolean> {
  const day = utcDay(nowMs);
  const id = crypto.randomUUID();
  // the account row, the revoked row and its index entry
  const cost = 3;
  const [update] = await db.batch([
    db
      .prepare(
        `UPDATE users SET
           quota_used = (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + ?3,
           quota_day = ?2,
           push_id = ?4
         WHERE sub = ?1 AND gen = ?5 AND (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + ?3 <= ?6
         RETURNING 1 AS ok`,
      )
      .bind(sub, day, cost, id, gen, DAILY_WRITE_LIMIT),
    db
      .prepare('INSERT INTO revoked (sid, exp) SELECT ?1, ?2 FROM users WHERE sub = ?3 AND push_id = ?4 ON CONFLICT (sid) DO NOTHING')
      .bind(sid, exp, sub, id),
    // forget sessions that have expired by now (cheap: the exp index finds them)
    db.prepare('DELETE FROM revoked WHERE exp < ?1').bind(Math.floor(nowMs / 1000)),
  ]);
  return !!update?.results.length;
}

/** Removes everything stored for the account (and with it, every session). */
export async function deleteUser(db: D1Database, sub: string): Promise<void> {
  await db.batch([db.prepare('DELETE FROM kv WHERE sub = ?1').bind(sub), db.prepare('DELETE FROM users WHERE sub = ?1').bind(sub)]);
}
