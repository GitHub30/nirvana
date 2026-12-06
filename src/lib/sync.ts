import { ApiError, type Session } from './auth';
import { API_BASE, PREF_SYNC } from './config';
import type { Change } from './kv';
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
  cursor: Cursor;
  lastSync: number | null;
}

interface SyncResponse {
  cursor: Cursor;
  changes: Change[];
  more: boolean;
  token?: string;
  exp?: number;
}

const MAX_PUSH = 1000;
const MAX_ROUNDS = 50;

export interface SyncHooks {
  getSession(): Session | null;
  onSession(session: Session): void;
  /** the server rejected the session (expired / revoked) */
  onUnauthorized(): void;
}

function isCursor(c: unknown): c is Cursor {
  return Array.isArray(c) && c.length === 2 && Number.isSafeInteger(c[0]) && typeof c[1] === 'string';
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
  private persisted: Persisted | null = readJson<Persisted>(PREF_SYNC);

  constructor(
    private store: Store,
    private hooks: SyncHooks,
  ) {
    if (this.persisted && !isCursor(this.persisted.cursor)) this.persisted = null;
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

  /** Called after sign-in. Switching accounts restarts from an empty cursor. */
  start(session: Session): void {
    if (!this.persisted || this.persisted.sub !== session.sub) {
      this.persisted = { sub: session.sub, cursor: [0, ''], lastSync: null };
      writeJson(PREF_SYNC, this.persisted);
    }
    this.state = { status: 'idle', lastSync: this.persisted.lastSync };
    this.failures = 0;
    for (const fn of this.listeners) fn();
    void this.syncNow();
  }

  /** Called on sign-out / cloud deletion. */
  stop(forget: boolean): void {
    clearTimeout(this.timer);
    if (forget) {
      this.persisted = null;
      writeJson(PREF_SYNC, null);
    }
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
    this.running = this.run(opts).finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        this.schedule(300);
      }
    });
    return this.running;
  }

  private async run(opts: { keepalive?: boolean }): Promise<void> {
    if (!this.hooks.getSession() || !this.persisted) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.set('offline');
      return;
    }
    this.set('syncing');
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const session = this.hooks.getSession();
        if (!session || !this.persisted || this.persisted.sub !== session.sub) return;
        const changes = this.store.dirtyChanges(MAX_PUSH);
        const body = JSON.stringify({ cursor: this.persisted.cursor, changes });
        const res = await fetch(`${API_BASE}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
          body,
          keepalive: !!opts.keepalive && body.length < 60_000,
        });
        if (res.status === 401) {
          this.hooks.onUnauthorized();
          return;
        }
        const data = (await res.json().catch(() => null)) as SyncResponse | { error?: string } | null;
        if (!res.ok || !data || !('cursor' in data) || !isCursor(data.cursor) || !Array.isArray(data.changes)) {
          throw new ApiError(res.status, (data && 'error' in data && data.error) || 'bad_response');
        }
        this.store.markClean(changes);
        this.store.applyRemote(data.changes);
        this.persisted = { sub: this.persisted.sub, cursor: data.cursor, lastSync: Date.now() };
        writeJson(PREF_SYNC, this.persisted);
        if (data.token && typeof data.exp === 'number') this.hooks.onSession({ ...session, token: data.token, exp: data.exp });
        if (!data.more && !this.store.hasDirty()) break;
      }
      this.failures = 0;
      this.set('idle', this.persisted?.lastSync ?? null);
    } catch {
      this.failures++;
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      this.set(offline ? 'offline' : 'error');
      if (!offline) this.schedule(Math.min(5 * 60_000, 5000 * 2 ** Math.min(this.failures, 6)));
    }
  }
}
