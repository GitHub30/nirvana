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

// C0/C1 control characters (tab and newline included: item text is a single line)
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_RE_G = /[\u0000-\u001f\u007f-\u009f]/g;

/** Index of the first UTF-16 surrogate that is not part of a pair, or -1. */
function loneSurrogateAt(s: string): number {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    if (c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        i++;
        continue;
      }
    }
    return i;
  }
  return -1;
}

/** Item text: one trimmed line of 1–MAX_TEXT UTF-16 units, no control characters or broken surrogate pairs. */
export function isValidText(t: unknown): t is string {
  return typeof t === 'string' && t.length <= MAX_TEXT && t.length > 0 && t.trim() === t && !CONTROL_RE.test(t) && loneSurrogateAt(t) < 0;
}

/** Turns any input into valid item text (or '' when nothing is left). */
export function cleanText(text: string): string {
  let t = text;
  for (let i = loneSurrogateAt(t); i >= 0; i = loneSurrogateAt(t)) t = t.slice(0, i) + t.slice(i + 1);
  t = t.replace(CONTROL_RE_G, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > MAX_TEXT) {
    t = t.slice(0, MAX_TEXT);
    const last = t.charCodeAt(t.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) t = t.slice(0, -1); // never cut a pair in half
    t = t.trimEnd();
  }
  return t;
}

/**
 * Brings an entry written under older, looser rules up to the current schema where that is
 * possible without guessing (item text is cleaned); anything else is returned unchanged.
 */
export function repairValue(key: string, value: unknown): unknown {
  if (key[0] === 'i' && isPlainObject(value) && typeof value.t === 'string' && Object.keys(value).length === 1 && !isValidText(value.t)) {
    const t = cleanText(value.t);
    return t ? { t } : value;
  }
  return value;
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
      if (keys[0] === 't') return isValidText(value.t);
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

/** Any stored timestamp: a positive safe integer (the device clock may be far off, so no upper bound). */
export function isValidStamp(u: unknown): u is number {
  return typeof u === 'number' && Number.isSafeInteger(u) && u >= 1;
}

/** What the server accepts: no further ahead of its own clock than MAX_FUTURE_SKEW_MS. */
export function isValidTimestamp(u: unknown, now = Date.now()): u is number {
  return isValidStamp(u) && u <= now + MAX_FUTURE_SKEW_MS;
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
 * Must stay identical to the SQL in `push` (worker/src/db.ts): both conditions there.
 */
export function incomingWins(inU: number, inV: string, curU: number, curV: string): boolean {
  if (inU !== curU) return inU > curU;
  return compareCodePoints(inV, curV) > 0;
}
