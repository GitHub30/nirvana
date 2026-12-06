/**
 * Shared data model for the local store and the sync API (Cloudflare Worker).
 *
 * Everything the user owns is a flat key/value map. Every entry carries a
 * timestamp `u` and conflicts are resolved per key with last-writer-wins
 * (ties broken by comparing the JSON text, so every replica converges).
 *
 *   o                 → string[]            order of item ids
 *   i:<id>            → {t} | {k} | null     item text (custom) / default key / tombstone
 *   c:<date>:<id>     → 0 | 1                checked state of an item on a day
 *   n:<date>          → number               number of items on that day (denominator)
 */

export type KvValue = null | boolean | number | string | KvValue[] | { [key: string]: KvValue };
/** [key, value, updatedAt(ms)] */
export type Change = [key: string, value: KvValue, updatedAt: number];

export const MAX_TEXT = 500;
export const MAX_ITEMS = 300;
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

export const ID_PATTERN = '[a-z0-9]{1,24}';
const DATE_PATTERN = '\\d{4}-\\d{2}-\\d{2}';
export const ID_RE = new RegExp(`^${ID_PATTERN}$`);
export const DEFAULT_KEY_RE = /^d\d{2}$/;
export const KEY_RE = new RegExp(`^(?:o|i:${ID_PATTERN}|c:${DATE_PATTERN}:${ID_PATTERN}|n:${DATE_PATTERN})$`);

/** True for a real calendar date between 2000-01-01 and 2199-12-31. */
export function isValidDateKey(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2199 || mo < 1 || mo > 12 || d < 1) return false;
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return d <= dim;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validates a key/value pair against the schema above. */
export function isValidEntry(key: string, value: unknown): value is KvValue {
  if (typeof key !== 'string' || key.length > 64 || !KEY_RE.test(key)) return false;
  const type = key[0];
  if (type === 'c' || type === 'n') {
    if (!isValidDateKey(key.slice(2, 12))) return false;
  }
  switch (type) {
    case 'o':
      return (
        Array.isArray(value) &&
        value.length <= MAX_ITEMS * 4 &&
        value.every((x) => typeof x === 'string' && ID_RE.test(x)) &&
        new Set(value).size === value.length
      );
    case 'i': {
      if (value === null) return true;
      if (!isPlainObject(value)) return false;
      const keys = Object.keys(value);
      if (keys.length !== 1) return false;
      if (keys[0] === 't') {
        const t = value.t;
        return typeof t === 'string' && t.trim().length > 0 && t.length <= MAX_TEXT;
      }
      if (keys[0] === 'k') return typeof value.k === 'string' && DEFAULT_KEY_RE.test(value.k);
      return false;
    }
    case 'c':
      return value === 0 || value === 1;
    case 'n':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_ITEMS;
    default:
      return false;
  }
}

export function isValidTimestamp(u: unknown, now = Date.now()): u is number {
  return typeof u === 'number' && Number.isSafeInteger(u) && u >= 1 && u <= now + MAX_FUTURE_SKEW_MS;
}

/** Compares strings by Unicode code point, which matches SQLite's BINARY (UTF-8 byte) order. */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done) return y.done ? 0 : -1;
    if (y.done) return 1;
    const cx = x.value.codePointAt(0)!;
    const cy = y.value.codePointAt(0)!;
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
}

export function encodeValue(v: KvValue): string {
  return JSON.stringify(v);
}

/**
 * Last-writer-wins: does the incoming version beat the current one?
 * Must stay identical to the SQL in worker/src/sync.ts.
 */
export function incomingWins(inU: number, inV: string, curU: number, curV: string): boolean {
  if (inU !== curU) return inU > curU;
  return compareCodePoints(inV, curV) > 0;
}
