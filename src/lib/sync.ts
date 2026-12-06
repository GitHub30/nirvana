import { ApiError, type Session } from './auth';
import { API_BASE, PREF_SYNC } from './config';
import { type Change, MAX_FUTURE_SKEW_MS } from './kv';
import { readJson, writeJson } from './storage';
import type { Store } from './store';

export type SyncStatus = 'off' | 'idle' | 'syncing' | 'offline' | 'error';

export interface SyncState {
  status: SyncStatus;
  lastSync: number | null;
}

type Cursor = [rev: number, key: string];

interface Persisted {
  sub: string;
  /** identifies the server-side copy of the account; it changes when the cloud data was deleted and re-created */
  epoch?: number;
  cursor: Cursor;
  lastSync: number | null;
  /** server clock minus device clock (ms) */
  offset?: number;
  /** the daily write budget is used up: push nothing before this time (ms), keep pulling */
  pausedUntil?: number;
}

interface SyncResponse {
  cursor: Cursor;
  changes: Change[];
  more: boolean;
  epoch?: number;
  /** the account was re-created since this device last synced: the pull restarted from the beginning */
  reset?: boolean;
  /** keys the server refused (future timestamps, invalid entries) */
  rejected?: unknown;
  /** keys not written because of the daily budget; send them again after quotaResetAt */
  deferred?: unknown;
  quotaResetAt?: number;
  /** server clock (ms) */
  now?: number;
  token?: string;
  exp?: number;
}

const PROTOCOL = 2;
const MAX_PUSH = 1000;
const MAX_ROUNDS = 50;
/** clock differences below this are network noise: keep the device clock */
const MIN_OFFSET_MS = 60_000;

/** The server asked for no requests before a given time (rate limit, daily budget). */
class RetryLater extends Error {
  constructor(public delay: number) {
    super('retry_later');
  }
}

export interface SyncHooks {
  getSession(): Session | null;
  onSession(session: Session): void;
  /** the server rejected the session (expired / revoked) */
  onUnauthorized(): void;
}

function isCursor(c: unknown): c is Cursor {
  return Array.isArray(c) && c.length === 2 && Number.isSafeInteger(c[0]) && typeof c[1] === 'string';
}

function keySet(v: unknown): Set<string> {
  return new Set(Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []);
}

/**
 * Delta sync with the Worker: push dirty entries, pull everything newer than the cursor.
 * The server resolves conflicts with the same LWW rule as the local store.
 */
export class SyncEngine {
  state: SyncState = { status: 'off', lastSync: null };
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | null = null;
  private again = false;
  private failures = 0;
  /** bumped by start()/stop(): a response that arrives for an older generation is dropped */
  private generation = 0;
  private abort: AbortController | null = null;
  private persisted: Persisted | null = readJson<Persisted>(PREF_SYNC);

  constructor(
    private store: Store,
    private hooks: SyncHooks,
  ) {
    if (this.persisted && (!isCursor(this.persisted.cursor) || typeof this.persisted.sub !== 'string')) this.persisted = null;
    if (typeof this.persisted?.offset === 'number') store.setClockOffset(this.persisted.offset);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(status: SyncStatus, lastSync = this.state.lastSync): void {
    if (status === this.state.status && lastSync === this.state.lastSync) return;
    this.state = { status, lastSync };
    for (const fn of this.listeners) fn();
  }

  /** Account the local copy was last synced with (null if never). */
  get lastSub(): string | null {
    return this.persisted?.sub ?? null;
  }

  private save(p: Persisted | null): void {
    this.persisted = p;
    writeJson(PREF_SYNC, p);
  }

  /** Drops whatever is in flight: its response must not touch the new state. */
  private cancel(): void {
    this.generation++;
    this.abort?.abort();
    this.abort = null;
    clearTimeout(this.timer);
  }

  /** Called after sign-in. Switching accounts restarts from an empty cursor. */
  start(session: Session): void {
    this.cancel();
    if (!this.persisted || this.persisted.sub !== session.sub) {
      this.save({ sub: session.sub, cursor: [0, ''], lastSync: null, ...(this.persisted?.offset !== undefined ? { offset: this.persisted.offset } : {}) });
    }
    this.state = { status: 'idle', lastSync: this.persisted!.lastSync };
    this.failures = 0;
    for (const fn of this.listeners) fn();
    void this.syncNow();
  }

  /** Called on sign-out / cloud deletion. */
  stop(forget: boolean): void {
    this.cancel();
    if (forget) this.save(null);
    this.set('off', null);
  }

  schedule(delay = 1500): void {
    if (!this.hooks.getSession()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.syncNow(), delay);
  }

  /** Runs a sync now (coalesces concurrent calls). */
  syncNow(opts: { keepalive?: boolean } = {}): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    clearTimeout(this.timer);
    const run = this.run(opts).finally(() => {
      if (this.running === run) this.running = null;
      if (this.again) {
        this.again = false;
        this.schedule(300);
      }
    });
    this.running = run;
    return run;
  }

  private async run(opts: { keepalive?: boolean }): Promise<void> {
    if (!this.hooks.getSession() || !this.persisted) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.set('offline');
      return;
    }
    const gen = this.generation;
    const live = () => gen === this.generation;
    const abort = new AbortController();
    this.abort = abort;
    this.set('syncing');
    let done = false;
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const session = this.hooks.getSession();
        const p = this.persisted;
        if (!live() || !session || !p || p.sub !== session.sub) return;
        // server times are compared with the device clock corrected by the learned offset
        const paused = (p.pausedUntil ?? 0) > this.store.now();
        const changes = paused ? [] : this.store.dirtyChanges(MAX_PUSH);
        const body = JSON.stringify({ v: PROTOCOL, cursor: p.cursor, ...(p.epoch !== undefined ? { epoch: p.epoch } : {}), changes });
        const sent = Date.now();
        const res = await fetch(`${API_BASE}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
          body,
          keepalive: !!opts.keepalive && body.length < 60_000,
          signal: abort.signal,
        });
        if (!live()) return;
        if (res.status === 401) {
          this.hooks.onUnauthorized();
          return;
        }
        const data = (await res.json().catch(() => null)) as SyncResponse | { error?: string; quotaResetAt?: unknown } | null;
        if (!live()) return;
        if (res.status === 429) {
          const at = data && 'quotaResetAt' in data && typeof data.quotaResetAt === 'number' ? data.quotaResetAt - this.store.now() : 0;
          throw new RetryLater(Math.min(Math.max(at, 60_000), 86_400_000));
        }
        if (!res.ok || !data || !('cursor' in data) || !isCursor(data.cursor) || !Array.isArray(data.changes)) {
          throw new ApiError(res.status, (data && 'error' in data && data.error) || 'bad_response');
        }

        const next: Persisted = { ...p, cursor: data.cursor, lastSync: Date.now() };
        if (typeof data.epoch === 'number') next.epoch = data.epoch;
        if (typeof data.now === 'number') {
          const offset = data.now - (sent + Date.now()) / 2;
          next.offset = Math.abs(offset) >= MIN_OFFSET_MS ? Math.round(offset) : 0;
          this.store.setClockOffset(next.offset);
        }
        // the cloud copy was deleted and re-created: it needs everything this device has
        if (data.reset) this.store.markAllDirty();

        const rejected = keySet(data.rejected);
        const deferred = keySet(data.deferred);
        this.store.markClean(changes.filter(([k]) => !rejected.has(k) && !deferred.has(k)));
        if (rejected.size) {
          // stamps beyond what the server accepts (a fast clock, an imported file): re-stamp with server time and send again
          const rebased = typeof data.now === 'number' ? this.store.rebaseFuture(data.now + MAX_FUTURE_SKEW_MS, data.now) : new Set<string>();
          // anything else it refused can never be accepted: stop sending it
          this.store.markClean(changes.filter(([k]) => rejected.has(k) && !rebased.has(k)));
        }
        if (deferred.size) next.pausedUntil = typeof data.quotaResetAt === 'number' ? data.quotaResetAt : this.store.now() + 3_600_000;
        else if (!paused) delete next.pausedUntil;

        this.store.applyRemote(data.changes);
        // the pulled data must be on disk before the cursor that says this device has it
        if (this.store.pendingSave) this.store.flush();
        this.save(next);
        if (data.token && typeof data.exp === 'number') this.hooks.onSession({ ...session, token: data.token, exp: data.exp });
        const blocked = (next.pausedUntil ?? 0) > this.store.now();
        if (!data.more && (blocked || !this.store.hasDirty())) {
          done = true;
          break;
        }
      }
      this.failures = 0;
      this.set('idle', this.persisted?.lastSync ?? null);
      // more than one run's worth: carry on shortly
      if (!done) this.schedule(2000);
    } catch (e) {
      if (!live()) return;
      if (e instanceof RetryLater) {
        this.set('error');
        this.schedule(e.delay);
        return;
      }
      this.failures++;
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      this.set(offline ? 'offline' : 'error');
      if (!offline) this.schedule(Math.min(5 * 60_000, 5000 * 2 ** Math.min(this.failures, 6)));
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }
}
