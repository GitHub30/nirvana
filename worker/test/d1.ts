import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1PreparedStatement, D1Result } from '../src/types';

const MIGRATIONS = new URL('../migrations/', import.meta.url);

export const MIGRATION_FILES = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

/** Applies migrations [from, to) in order. */
export function applyMigrations(db: DatabaseSync, from = 0, to = MIGRATION_FILES.length): void {
  for (const file of MIGRATION_FILES.slice(from, to)) db.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
}

/**
 * Minimal in-memory D1 stand-in on node:sqlite (same SQLite dialect as D1), with the migrations
 * applied in order (`migrations`: how many of them; all by default).
 */
export function createTestD1(migrations = MIGRATION_FILES.length): D1Database & { raw: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  applyMigrations(db, 0, migrations);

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
