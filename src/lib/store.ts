import { type Change, encodeValue, incomingWins, isValidEntry, isValidTimestamp, type KvValue } from './kv';

export const STORAGE_KEY = 'nirvana:v1:kv';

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

  constructor(private storage: Storage | null) {}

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
        const [k, v, u, d] = row;
        if (typeof k !== 'string' || !isValidEntry(k, v) || !isValidTimestamp(u, Date.now() + 365 * 86_400_000)) continue;
        out.push([k, v, u, d === 1 ? 1 : 0]);
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Sets values locally (marks dirty). Timestamps are monotonic per key. */
  setMany(pairs: ReadonlyArray<readonly [string, KvValue]>): void {
    if (!pairs.length) return;
    const now = Date.now();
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
    const horizon = Date.now() + 365 * 86_400_000;
    for (const change of changes) {
      if (!Array.isArray(change)) continue;
      const [k, v, u] = change;
      if (typeof k !== 'string' || !isValidEntry(k, v) || !isValidTimestamp(u, horizon)) continue;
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
