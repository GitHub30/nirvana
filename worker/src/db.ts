import type { D1Database } from './types';

/** All SQL of the sync API. The LWW rule here must match `incomingWins` in src/lib/kv.ts. */

export const PULL_LIMIT = 1000;

/*
 * Per-account limits. They keep a single account from using up the database's free allowance
 * (100k rows written and 5M rows read per day, 500 MB). Units are rows as D1 counts them:
 * storing or removing an entry writes two rows (the kv row and its index entry), and each write
 * batch also updates the account row; returning an entry reads about two rows.
 *
 * What one account can write in a UTC day, all of it counted in users.quota_used (carried over
 * to an account created again the same day, see deleteUser) except the bookkeeping of reads:
 *   DAILY_WRITE_LIMIT     write batches and creating the account (refused once it does not fit)
 *   SIGN_OUT_RESERVE      signing out, which still works this far past the limit
 *   DELETE_AT_ONCE        deleting the account: what one deletion removes at once (2 rows each),
 *                         after which the account cannot be created again that day if the limit is used up
 *   MAX_BOOKKEEPING_WRITES  the one-row record of what a request read (bounded by the read budget)
 * so at most DAILY_WRITE_LIMIT + SIGN_OUT_RESERVE + 2 * DELETE_AT_ONCE + MAX_BOOKKEEPING_WRITES
 * (+ a few rows of the deletion itself), about 20,000 rows. The rest of a deleted account is
 * removed by the hourly job, PURGE_PER_RUN entries at a time for all accounts together.
 */
/** Rows written per account per UTC day by write batches and account creation: what does not fit writes nothing. */
export const DAILY_WRITE_LIMIT = 10_000;
/** rows read per account per UTC day */
export const DAILY_READ_LIMIT = 200_000;
/** the least a request that reads entries is charged (the account row, lookups, bookkeeping) */
export const READ_CHARGE_MIN = 50;
/** each request that reads something records it with one row, and is charged at least READ_CHARGE_MIN + 2 reads */
export const MAX_BOOKKEEPING_WRITES = Math.ceil(DAILY_READ_LIMIT / (READ_CHARGE_MIN + 2));
/** how far past the write budget signing out still works (nothing else can use it up) */
export const SIGN_OUT_RESERVE = 1_000;
/** entries a deletion removes at once; the hourly job removes the rest */
export const DELETE_AT_ONCE = 2_500;
/** entries of deleted accounts the hourly job removes per run (all accounts together) */
export const PURGE_PER_RUN = 500;
/** what one account may store */
export const MAX_KEYS = 50_000;
export const MAX_BYTES = 8 * 1024 * 1024;

/** [key, JSON text of the value, timestamp] */
export type Row = [k: string, v: string, u: number];
export type Cursor = [rev: number, key: string];

export interface User {
  gen: number;
  /** the id the account's entries are stored under (kv.owner) */
  owner: string;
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

/** what creating an account writes: the account row and its index entry */
const CREATE_COST = 2;

/**
 * Returns the account's session generation, creating the account on its first sign-in, or null
 * when it cannot be created today. Signing in to an existing account writes nothing. An account
 * created again on the day it was deleted starts with what was spent that day (`tag`: see
 * accountTag), so deleting it does not renew its budgets; creating it is charged to the write
 * budget too, and refused once that is used up, so deleting and creating it again in a loop
 * cannot write without limit.
 */
export async function upsertUser(db: D1Database, sub: string, tag: string, nowMs: number): Promise<number | null> {
  const found = await db.prepare('SELECT gen FROM users WHERE sub = ?1').bind(sub).first<{ gen: number }>();
  if (found) return found.gen;
  const day = utcDay(nowMs);
  const [, , created] = await db.batch<{ gen: number }>([
    db
      .prepare(
        `INSERT INTO users (sub, gen, rev, created_at, updated_at, quota_day, quota_used, read_day, read_used, owner)
         SELECT ?1, ?2, 0, ?2, ?2, ?4, coalesce(s.quota_used, 0) + ?6, ?4, coalesce(s.read_used, 0), ?5
         FROM (SELECT 1) LEFT JOIN spent AS s ON s.id = ?3 AND s.day = ?4
         WHERE coalesce(s.quota_used, 0) + ?6 <= ?7
         ON CONFLICT (sub) DO NOTHING`,
      )
      .bind(sub, nowMs, tag, day, crypto.randomUUID(), CREATE_COST, DAILY_WRITE_LIMIT),
    db.prepare('DELETE FROM spent WHERE day < ?1').bind(day),
    db.prepare('SELECT gen FROM users WHERE sub = ?1').bind(sub),
  ]);
  const gen = created?.results[0]?.gen;
  return typeof gen === 'number' ? gen : null;
}

/** The account, its budgets, and whether the session `sid` was ended. */
export function getUser(db: D1Database, sub: string, sid: string): Promise<User | null> {
  return db
    .prepare(
      `SELECT gen, owner, rev, created_at AS epoch, quota_day, quota_used, read_day, read_used, key_count, bytes_used,
         EXISTS (SELECT 1 FROM revoked WHERE sid = ?2) AS revoked
       FROM users WHERE sub = ?1`,
    )
    .bind(sub, sid)
    .first<User>();
}

/** What the server currently stores for these keys (`owner`: User.owner). */
export async function currentRows(db: D1Database, owner: string, keys: string[]): Promise<Map<string, { v: string; u: number }>> {
  if (!keys.length) return new Map();
  const { results } = await db
    .prepare('SELECT k, v, u FROM kv WHERE owner = ?1 AND k IN (SELECT value FROM json_each(?2))')
    .bind(owner, JSON.stringify(keys))
    .all<{ k: string; v: string; u: number }>();
  return new Map(results.map((r) => [r.k, { v: r.v, u: r.u }]));
}

export interface WritePlan {
  rows: Row[];
  /** rows read so far by this request */
  reads: number;
}

/**
 * Writes a batch in one transaction: the account's rev is bumped once and every row that still
 * wins last-writer-wins is stored with it. What the batch writes, and how it changes the stored
 * keys and bytes, is worked out inside the transaction from the rows it will really change (other
 * requests of the account may have written some of them since this one looked). The UPDATE only
 * runs while the account stays within its budget and storage caps, and it stamps the batch with a
 * fresh id that the INSERT requires, so a batch that does not fit writes nothing at all.
 * Returns the rev of the batch, or null when nothing was written.
 */
export async function push(db: D1Database, user: { sub: string; gen: number; owner: string }, plan: WritePlan, nowMs: number): Promise<number | null> {
  if (!plan.rows.length) return null;
  const day = utcDay(nowMs);
  const id = crypto.randomUUID();
  const [update] = await db.batch<{ rev: number }>([
    db
      .prepare(
        // d: the rows of the batch that win last-writer-wins (the same rule as the INSERT below):
        // n rows written (two rows each: the entry and its index entry), new keys, change in bytes
        `UPDATE users SET
           rev = rev + 1,
           quota_used = (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + 1 + 2 * d.n,
           quota_day = ?2,
           read_used = (CASE WHEN read_day = ?2 THEN read_used ELSE 0 END) + ?3,
           read_day = ?2,
           key_count = key_count + d.keys,
           bytes_used = bytes_used + d.bytes,
           push_id = ?5,
           updated_at = ?6
         FROM (
           SELECT count(*) AS n, count(*) - count(kv.k) AS keys,
             coalesce(sum(length(CAST(j.value ->> 1 AS BLOB))
               + CASE WHEN kv.k IS NULL THEN length(CAST(j.value ->> 0 AS BLOB)) ELSE -length(CAST(kv.v AS BLOB)) END), 0) AS bytes
           FROM json_each(?4) AS j
           LEFT JOIN kv ON kv.owner = ?11 AND kv.k = j.value ->> 0
           WHERE kv.k IS NULL OR j.value ->> 2 > kv.u OR (j.value ->> 2 = kv.u AND j.value ->> 1 > kv.v)
         ) AS d
         WHERE users.sub = ?1 AND users.gen = ?7 AND users.owner = ?11
           AND (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + 1 + 2 * d.n <= ?8
           AND (d.keys <= 0 OR key_count + d.keys <= ?9)
           AND (d.bytes <= 0 OR bytes_used + d.bytes <= ?10)
         RETURNING rev`,
      )
      .bind(user.sub, day, plan.reads, JSON.stringify(plan.rows), id, nowMs, user.gen, DAILY_WRITE_LIMIT, MAX_KEYS, MAX_BYTES, user.owner),
    db
      .prepare(
        `INSERT INTO kv (owner, k, v, u, rev)
         SELECT users.owner, j.value ->> 0, j.value ->> 1, j.value ->> 2, users.rev
         FROM json_each(?2) AS j, users
         WHERE users.sub = ?1 AND users.push_id = ?3
         ON CONFLICT (owner, k) DO UPDATE SET v = excluded.v, u = excluded.u, rev = excluded.rev
         WHERE excluded.u > kv.u OR (excluded.u = kv.u AND excluded.v > kv.v)`,
      )
      .bind(user.sub, JSON.stringify(plan.rows), id),
  ]);
  const rev = update?.results[0]?.rev;
  return typeof rev === 'number' ? rev : null;
}

/**
 * Records reads that no write batch recorded (one row written). It has no budget guard and is not
 * counted in the write budget, so receiving keeps working once that is used up and never takes
 * the room kept for signing out; the read budget bounds it (MAX_BOOKKEEPING_WRITES).
 */
export async function chargeReads(db: D1Database, sub: string, reads: number, nowMs: number): Promise<void> {
  const day = utcDay(nowMs);
  await db
    .prepare(
      `UPDATE users SET
         read_used = (CASE WHEN read_day = ?2 THEN read_used ELSE 0 END) + ?3,
         read_day = ?2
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
  owner: string,
  cursor: Cursor,
  below = Number.MAX_SAFE_INTEGER,
): Promise<{ rows: { k: string; v: string; u: number; rev: number }[]; more: boolean }> {
  const { results } = await db
    .prepare('SELECT k, v, u, rev FROM kv WHERE owner = ?1 AND (rev, k) > (?2, ?3) AND rev < ?5 ORDER BY rev, k LIMIT ?4')
    .bind(owner, cursor[0], cursor[1], PULL_LIMIT + 1, below)
    .all<{ k: string; v: string; u: number; rev: number }>();
  const more = results.length > PULL_LIMIT;
  return { rows: more ? results.slice(0, PULL_LIMIT) : results, more };
}

/**
 * Ends one session (signing out) until every token of it has expired (`exp`: the latest expiry
 * any renewal of it can have). It is charged to the account's write budget, and allowed past it
 * by SIGN_OUT_RESERVE, which nothing else can use up: so whoever else holds a copy of the token
 * cannot keep it alive by using up the budget.
 * Returns 'ended', 'gone' (the account was deleted or re-created: the session is over anyway)
 * or 'over' (the reserve is used up too).
 */
export async function revokeSession(
  db: D1Database,
  sub: string,
  gen: number,
  sid: string,
  exp: number,
  nowMs: number,
): Promise<'ended' | 'gone' | 'over'> {
  const day = utcDay(nowMs);
  const id = crypto.randomUUID();
  // the account row, the revoked row and its index entry
  const cost = 3;
  const [update, , , account] = await db.batch<{ gen: number }>([
    db
      .prepare(
        `UPDATE users SET
           quota_used = (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + ?3,
           quota_day = ?2,
           push_id = ?4
         WHERE sub = ?1 AND gen = ?5 AND (CASE WHEN quota_day = ?2 THEN quota_used ELSE 0 END) + ?3 <= ?6
         RETURNING gen`,
      )
      .bind(sub, day, cost, id, gen, DAILY_WRITE_LIMIT + SIGN_OUT_RESERVE),
    db
      .prepare('INSERT INTO revoked (sid, exp) SELECT ?1, ?2 FROM users WHERE sub = ?3 AND push_id = ?4 ON CONFLICT (sid) DO NOTHING')
      .bind(sid, exp, sub, id),
    // forget sessions that have expired by now (cheap: the exp index finds them)
    db.prepare('DELETE FROM revoked WHERE exp < ?1').bind(Math.floor(nowMs / 1000)),
    db.prepare('SELECT gen FROM users WHERE sub = ?1').bind(sub),
  ]);
  if (update?.results.length) return 'ended';
  return account?.results[0]?.gen === gen ? 'over' : 'gone';
}

/**
 * Deletes the account (and with it, every session): its entries can no longer be reached at
 * once, DELETE_AT_ONCE of them are removed now and the hourly job removes the rest (`purge`).
 * What the account spent today, plus what the deletion writes now, is kept under `tag` until the
 * day is over, so an account created again the same day starts from there (see upsertUser).
 * Every statement only acts while the account row is there, so of requests that delete the
 * account at the same time only one removes (and is charged for) anything.
 */
export async function deleteUser(db: D1Database, user: { sub: string; gen: number; owner: string }, tag: string, nowMs: number): Promise<void> {
  const day = utcDay(nowMs);
  await db.batch([
    // written now: two rows per entry removed, the account row, the spent row and the purge row
    // (each of the last three with its index entry, at most)
    db
      .prepare(
        `INSERT INTO spent (id, day, quota_used, read_used)
         SELECT ?2, ?3, (CASE WHEN quota_day = ?3 THEN quota_used ELSE 0 END) + 2 * min(key_count, ?5) + 6,
           CASE WHEN read_day = ?3 THEN read_used ELSE 0 END
         FROM users WHERE sub = ?1 AND gen = ?4
         ON CONFLICT (id) DO UPDATE SET day = excluded.day, quota_used = excluded.quota_used, read_used = excluded.read_used`,
      )
      .bind(user.sub, tag, day, user.gen, DELETE_AT_ONCE),
    db
      .prepare('INSERT INTO purge (owner, since) SELECT owner, ?3 FROM users WHERE sub = ?1 AND gen = ?2 ON CONFLICT (owner) DO NOTHING')
      .bind(user.sub, user.gen, nowMs),
    db
      .prepare(
        `DELETE FROM kv WHERE owner = ?1 AND k IN (SELECT k FROM kv WHERE owner = ?1 LIMIT ?2)
           AND EXISTS (SELECT 1 FROM users WHERE sub = ?3 AND gen = ?4 AND owner = ?1)`,
      )
      .bind(user.owner, DELETE_AT_ONCE, user.sub, user.gen),
    db.prepare('DELETE FROM users WHERE sub = ?1 AND gen = ?2').bind(user.sub, user.gen),
    purgeDone(db, user.owner),
    db.prepare('DELETE FROM spent WHERE day < ?1').bind(day),
  ]);
}

/** Drops the purge row of a deleted account once none of its entries are left. */
const purgeDone = (db: D1Database, owner: string) =>
  db.prepare('DELETE FROM purge WHERE owner = ?1 AND NOT EXISTS (SELECT 1 FROM kv WHERE owner = ?1)').bind(owner);

/**
 * The hourly job: removes up to PURGE_PER_RUN entries of deleted accounts (oldest deletion
 * first), what deleted accounts spent on past days, and signed-out sessions whose tokens have
 * all expired. Returns how many entries it removed.
 */
export async function housekeeping(db: D1Database, nowMs: number): Promise<number> {
  await db.batch([
    db.prepare('DELETE FROM spent WHERE day < ?1').bind(utcDay(nowMs)),
    db.prepare('DELETE FROM revoked WHERE exp < ?1').bind(Math.floor(nowMs / 1000)),
  ]);
  let removed = 0;
  // (bounded: every round removes entries or a purge row, and only PURGE_PER_RUN entries are removed)
  for (let round = 0; round < 100 && removed < PURGE_PER_RUN; round++) {
    const next = await db.prepare('SELECT owner FROM purge ORDER BY since, owner LIMIT 1').first<{ owner: string }>();
    if (!next) break;
    const [gone] = await db.batch<{ k: string }>([
      db
        .prepare('DELETE FROM kv WHERE owner = ?1 AND k IN (SELECT k FROM kv WHERE owner = ?1 LIMIT ?2) RETURNING k')
        .bind(next.owner, PURGE_PER_RUN - removed),
      purgeDone(db, next.owner),
    ]);
    removed += gone?.results.length ?? 0;
  }
  return removed;
}
