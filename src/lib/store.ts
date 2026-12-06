import { type Change, encodeValue, incomingWins, isValidEntry, isValidStamp, type KvValue, repairValue } from './kv';

export const STORAGE_KEY = 'nirvana:v1:kv';

/** a device clock that moves this much against the monotonic clock was set (or the device slept) */
const CLOCK_JUMP_MS = 60_000;
const hasMonotonicClock = () => typeof performance !== 'undefined' && typeof performance.now === 'function';

interface Entry {
  v: KvValue;
  /** last-writer-wins timestamp (ms) */
  u: number;
  /** canonical JSON of v (tie-breaker, cached) */
  s: string;
  /** dirty: changed locally and not yet acknowledged by the server */
  d?: 1;
}

type PersistedEntry = [key: string, value: KvValue, updatedAt: number, dirty: 0 | 1];
interface Persisted {
  v: 1;
  e: PersistedEntry[];
}

export type StoreErrorHandler = (error: unknown) => void;

/**
 * Local-first key/value store persisted to localStorage.
 * All mutations go through `set` (local, marks dirty) or `applyRemote` (from the server).
 */
export class Store {
  private map = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Increments on every change; used to memoize derived data. */
  version = 0;
  onError: StoreErrorHandler = () => {};
  /** server clock minus device clock (ms), learned while syncing; local edits are stamped with server time */
  private clockOffset = 0;
  /** device clock minus the monotonic clock when the offset was learned: if that changes, the device clock was set */
  private clockBase = 0;

  constructor(private storage: Storage | null) {}

  /** The time used to stamp local edits. */
  now(): number {
    const t = Date.now();
    // the offset was measured against the old device time: until the next sync measures again, trust the device
    if (this.clockOffset && hasMonotonicClock() && Math.abs(t - performance.now() - this.clockBase) > CLOCK_JUMP_MS) this.clockOffset = 0;
    return t + this.clockOffset;
  }

  setClockOffset(ms: number): void {
    this.clockOffset = Number.isFinite(ms) ? Math.round(ms) : 0;
    this.clockBase = hasMonotonicClock() ? Date.now() - performance.now() : 0;
  }

  get size(): number {
    return this.map.size;
  }

  get(key: string): KvValue | undefined {
    return this.map.get(key)?.v;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Iterates over all entries (read-only). */
  *entries(): IterableIterator<[string, KvValue, number]> {
    for (const [k, e] of this.map) yield [k, e.v, e.u];
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Loads persisted data (invalid entries are dropped). */
  load(): void {
    this.map.clear();
    for (const [k, v, u, d] of this.readPersisted()) {
      this.map.set(k, { v, u, s: encodeValue(v), ...(d ? { d: 1 as const } : {}) });
    }
    this.version++;
  }

  /**
   * Merges what another tab persisted (storage event) using LWW,
   * so pending changes of this tab are not lost.
   */
  mergeFromStorage(): void {
    let changed = false;
    for (const [k, v, u, d] of this.readPersisted()) {
      const s = encodeValue(v);
      const cur = this.map.get(k);
      if (!cur || incomingWins(u, s, cur.u, cur.s)) {
        this.map.set(k, { v, u, s, ...(d ? { d: 1 as const } : {}) });
        changed = true;
      } else if (d && !cur.d && cur.u === u && cur.s === s) {
        // the same version, still waiting to be pushed in the other tab: keep it pending here too
        cur.d = 1;
      }
    }
    if (changed) this.emit(false);
  }

  private readPersisted(): PersistedEntry[] {
    if (!this.storage) return [];
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(STORAGE_KEY);
    } catch (e) {
      this.onError(e);
      return [];
    }
    if (!raw) return [];
    try {
      const data = JSON.parse(raw) as Persisted;
      if (!data || data.v !== 1 || !Array.isArray(data.e)) return [];
      const out: PersistedEntry[] = [];
      for (const row of data.e) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const [k, raw, u, d] = row;
        if (typeof k !== 'string') continue;
        // no upper bound on u: a device clock that is far behind must never make saved data disappear
        const v = repairValue(k, raw);
        if (!isValidEntry(k, v) || !isValidStamp(u)) continue;
        out.push([k, v, u, d === 1 || v !== raw ? 1 : 0]);
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Sets values locally (marks dirty). Timestamps are monotonic per key. */
  setMany(pairs: ReadonlyArray<readonly [string, KvValue]>): void {
    if (!pairs.length) return;
    const now = this.now();
    for (const [k, v] of pairs) {
      if (!isValidEntry(k, v)) throw new Error(`invalid entry ${k}`);
      const cur = this.map.get(k);
      const u = Math.max(now, (cur?.u ?? 0) + 1);
      this.map.set(k, { v, u, s: encodeValue(v), d: 1 });
    }
    this.emit(true);
  }

  set(key: string, value: KvValue): void {
    this.setMany([[key, value]]);
  }

  /** Inserts values only where the key is absent (used for default seeding, not dirty). */
  setDefaults(pairs: ReadonlyArray<readonly [string, KvValue]>, u = 1): void {
    let changed = false;
    for (const [k, v] of pairs) {
      if (this.map.has(k) || !isValidEntry(k, v)) continue;
      this.map.set(k, { v, u, s: encodeValue(v) });
      changed = true;
    }
    if (changed) this.emit(true);
  }

  /**
   * Applies changes coming from the server or an import (LWW per key).
   * Returns the number of entries that changed.
   */
  applyRemote(changes: ReadonlyArray<Change>, opts: { markDirty?: boolean } = {}): number {
    let n = 0;
    for (const change of changes) {
      if (!Array.isArray(change)) continue;
      const [k, raw, u] = change;
      if (typeof k !== 'string') continue;
      // the server already bounded u by its clock; this device's clock is not a reliable judge
      const v = repairValue(k, raw);
      if (!isValidEntry(k, v) || !isValidStamp(u)) continue;
      const s = encodeValue(v);
      const cur = this.map.get(k);
      if (!cur || incomingWins(u, s, cur.u, cur.s)) {
        this.map.set(k, { v, u, s, ...(opts.markDirty ? { d: 1 as const } : {}) });
        n++;
      }
    }
    if (n) this.emit(true);
    return n;
  }

  /** Local changes not yet acknowledged by the server. */
  dirtyChanges(limit = Infinity): Change[] {
    const out: Change[] = [];
    for (const [k, e] of this.map) {
      if (!e.d) continue;
      out.push([k, e.v, e.u]);
      if (out.length >= limit) break;
    }
    return out;
  }

  hasDirty(): boolean {
    for (const e of this.map.values()) if (e.d) return true;
    return false;
  }

  /** Clears the dirty flag of entries that were pushed and not modified since. */
  markClean(sent: ReadonlyArray<Change>): void {
    let changed = false;
    for (const [k, v, u] of sent) {
      const cur = this.map.get(k);
      if (cur?.d && cur.u === u && cur.s === encodeValue(v)) {
        delete cur.d;
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  /** Marks every entry dirty (e.g. after the cloud copy was deleted and the user signs in again). */
  markAllDirty(): void {
    for (const e of this.map.values()) e.d = 1;
    this.scheduleSave();
  }

  /**
   * Re-stamps entries dated after `limit` (the server refuses them) with `to`, and marks them
   * pending. Such stamps come from a device clock that ran fast, or from an imported file.
   * Returns the keys that were re-stamped.
   */
  rebaseFuture(limit: number, to: number): Set<string> {
    const keys = new Set<string>();
    for (const [k, e] of this.map) {
      if (e.u <= limit) continue;
      e.u = to;
      e.d = 1;
      keys.add(k);
    }
    if (keys.size) this.emit(true);
    return keys;
  }

  exportAll(): Change[] {
    return [...this.map].map(([k, e]) => [k, e.v, e.u]);
  }

  private emit(persist: boolean): void {
    this.version++;
    if (persist) this.scheduleSave();
    for (const fn of this.listeners) fn();
  }

  private scheduleSave(): void {
    if (!this.storage) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 200);
  }

  /** Writes pending changes to localStorage immediately. */
  flush(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.storage) return;
    // Another tab may have saved since our last read (its storage event can still be queued):
    // merge first so its changes are never overwritten.
    this.mergeFromStorage();
    const data: Persisted = { v: 1, e: [] };
    for (const [k, e] of this.map) data.e.push([k, e.v, e.u, e.d ? 1 : 0]);
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      this.onError(e);
    }
  }

  get pendingSave(): boolean {
    return this.saveTimer !== undefined;
  }
}
