import type { D1Database } from './types';

/** All SQL of the sync API. The LWW rule here must match `incomingWins` in src/lib/kv.ts. */

export const PULL_LIMIT = 1000;
/** rows a single account may write per UTC day (protects the free D1 quota from abuse) */
export const DAILY_WRITE_LIMIT = 20_000;

/** [key, JSON text of the value, timestamp] */
export type Row = [k: string, v: string, u: number];
export type Cursor = [rev: number, key: string];

/** Creates the user on first sign-in and returns its session generation. */
export async function upsertUser(db: D1Database, sub: string, nowMs: number): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO users (sub, gen, rev, created_at, updated_at) VALUES (?1, ?2, 0, ?2, ?2)
       ON CONFLICT (sub) DO UPDATE SET updated_at = excluded.updated_at
       RETURNING gen`,
    )
    .bind(sub, nowMs)
    .first<{ gen: number }>();
  if (!row) throw new Error('user upsert failed');
  return row.gen;
}

export function getUser(db: D1Database, sub: string): Promise<{ gen: number; rev: number } | null> {
  return db.prepare('SELECT gen, rev FROM users WHERE sub = ?1').bind(sub).first<{ gen: number; rev: number }>();
}

/**
 * Writes a batch in one transaction: the account's rev is bumped once and every row that wins
 * last-writer-wins is stored with it. Returns false (and writes nothing) when the daily budget is used up.
 */
export async function push(db: D1Database, sub: string, rows: Row[], nowMs: number): Promise<boolean> {
  if (!rows.length) return true;
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const [quota] = await db.batch<{ quota_used: number }>([
    db
      .prepare(
        `UPDATE users SET
           rev = rev + 1,
           quota_used = CASE WHEN quota_day = ?2 THEN quota_used + ?3 ELSE ?3 END,
           quota_day = ?2,
           updated_at = ?4
         WHERE sub = ?1
         RETURNING quota_used`,
      )
      .bind(sub, day, rows.length, nowMs),
    db
      .prepare(
        `INSERT INTO kv (sub, k, v, u, rev)
         SELECT ?1, j.value ->> 0, j.value ->> 1, j.value ->> 2, (SELECT rev FROM users WHERE sub = ?1)
         FROM json_each(?2) AS j
         WHERE (SELECT quota_used FROM users WHERE sub = ?1) <= ?3
         ON CONFLICT (sub, k) DO UPDATE SET v = excluded.v, u = excluded.u, rev = excluded.rev
         WHERE excluded.u > kv.u OR (excluded.u = kv.u AND excluded.v > kv.v)`,
      )
      .bind(sub, JSON.stringify(rows), DAILY_WRITE_LIMIT),
  ]);
  const used = quota?.results[0]?.quota_used;
  return typeof used === 'number' && used <= DAILY_WRITE_LIMIT;
}

/** Everything written after `cursor`, in (rev, key) order. */
export async function pull(
  db: D1Database,
  sub: string,
  cursor: Cursor,
): Promise<{ rows: { k: string; v: string; u: number; rev: number }[]; more: boolean }> {
  const { results } = await db
    .prepare('SELECT k, v, u, rev FROM kv WHERE sub = ?1 AND (rev, k) > (?2, ?3) ORDER BY rev, k LIMIT ?4')
    .bind(sub, cursor[0], cursor[1], PULL_LIMIT + 1)
    .all<{ k: string; v: string; u: number; rev: number }>();
  const more = results.length > PULL_LIMIT;
  return { rows: more ? results.slice(0, PULL_LIMIT) : results, more };
}

/** Removes everything stored for the account (and with it, every session). */
export async function deleteUser(db: D1Database, sub: string): Promise<void> {
  await db.batch([db.prepare('DELETE FROM kv WHERE sub = ?1').bind(sub), db.prepare('DELETE FROM users WHERE sub = ?1').bind(sub)]);
}
