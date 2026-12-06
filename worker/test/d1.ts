import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1PreparedStatement, D1Result } from '../src/types';

/** Minimal in-memory D1 stand-in on node:sqlite (same SQLite dialect as D1). */
export function createTestD1(): D1Database & { raw: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));

  const exec = (sql: string, params: unknown[]): Record<string, unknown>[] =>
    db
      .prepare(sql)
      .all(...(params as never[]))
      .map((r) => ({ ...(r as Record<string, unknown>) }));

  const statement = (sql: string, params: unknown[] = []): D1PreparedStatement & { exec(): D1Result } => ({
    bind: (...values: unknown[]) => statement(sql, values),
    exec: () => ({ results: exec(sql, params), success: true }),
    first: async <T>() => (exec(sql, params)[0] as T | undefined) ?? null,
    all: async <T>() => ({ results: exec(sql, params) as T[], success: true }),
    run: async () => ({ results: exec(sql, params), success: true }),
  });

  return {
    raw: db,
    prepare: (sql: string) => statement(sql),
    batch: async <T>(stmts: D1PreparedStatement[]) => {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => (s as ReturnType<typeof statement>).exec());
        db.exec('COMMIT');
        return out as D1Result<T>[];
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}
