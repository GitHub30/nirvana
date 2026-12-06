/** The parts of the Workers runtime this API uses (kept local so tests can run on Node). */

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: Record<string, unknown>;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  /** HMAC key for session tokens (wrangler secret, ≥ 32 characters) */
  SESSION_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  /** comma-separated list of browser origins allowed to call the API */
  ALLOWED_ORIGINS: string;
  /** optional Workers rate limiting binding */
  RATE_LIMITER?: RateLimiter;
}
