import { ApiError, type Session } from './auth';
import { API_BASE, PREF_SYNC } from './config';
import { type Change, MAX_FUTURE_SKEW_MS } from './kv';
import { readJson, writeJson } from './storage';
import type { Store } from './store';

/**
 * limited: the account's sync budget for today is used up; changes wait on this device until `resumeAt`.
 * full: the account's cloud storage is full; new entries stay on this device.
 */
export type SyncStatus = 'off' | 'idle' | 'syncing' | 'offline' | 'error' | 'limited' | 'full';

export interface SyncState {
  status: SyncStatus;
  lastSync: number | null;
  /** status 'limited': when sending starts again (ms) */
  resumeAt?: number;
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
  /** the daily write budget is used up: push nothing before this time (ms, server clock), keep pulling */
  pausedUntil?: number;
  /** keys the server did not store because the account's storage is full: not sent again before heldUntil */
  held?: string[];
  heldUntil?: number;
  /**
   * Everything this device has is still to be sent to this account (it was never synced with it, or
   * the cloud copy was deleted). Saved with the account, and dropped only by a state saved after the
   * store's pending marks reached disk: a full storage cannot lose them.
   */
  resend?: true;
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
  /** keys not stored because the account's storage is full */
  full?: unknown;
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
/**
 * The server's clock is read off a response as if it had been sent half-way through the round trip.
 * A longer round trip (a page frozen in the background, a stalled upload) says too little about it.
 */
const MAX_OFFSET_RTT_MS = 10_000;
/** keys refused because the account's storage is full are tried again after this long */
const HOLD_MS = 86_400_000;
/** a wait the server asked for is never longer than this (a device clock set back must not stall syncing) */
const MAX_WAIT_MS = 86_400_000;

/** The server asked for no requests before a given time (rate limit, daily budget). */
class RetryLater extends Error {
  constructor(
    public delay: number,
    /** the account's daily budget, rather than the request rate */
    public budget: boolean,
  ) {
    super('retry_later');
  }
}

export interface SyncHooks {
  getSession(): Session | null;
  onSession(session: Session): void;
  /** the server rejected the session (expired / revoked) */
  /** `code`: 'account_deleted' when the account was deleted (on another device) since this session began */
  onUnauthorized(code: string): void;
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
  /** no request before this time (device clock), as the server asked */
  private retryAt = 0;
  /**
   * The sync state of this tab. On disk it never says more than the data on disk: when this device
   * cannot save (storage full), it moves on in memory only, so this tab does not pull again what it
   * holds, and a reload pulls it again from the state on disk.
   */
  private persisted: Persisted | null = readJson<Persisted>(PREF_SYNC);
  /** everything is to be marked pending before the next request (see `resend` and the constructor) */
  private resendAll = false;

  constructor(
    private store: Store,
    private hooks: SyncHooks,
  ) {
    const p = this.persisted;
    if (p && (!isCursor(p.cursor) || typeof p.sub !== 'string')) this.persisted = null;
    // saved before the server sent epochs: whether the account was re-created since cannot be told,
    // so pull it all once and send everything once (what the server already has writes nothing)
    else if (p && p.epoch === undefined && p.cursor[0] > 0) {
      this.persisted = { ...p, cursor: [0, ''] };
      this.resendAll = true;
    } else if (p?.resend) this.resendAll = true;
    if (typeof this.persisted?.offset === 'number') store.setClockOffset(this.persisted.offset);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(status: SyncStatus, lastSync = this.state.lastSync, resumeAt?: number): void {
    if (status === this.state.status && lastSync === this.state.lastSync && resumeAt === this.state.resumeAt) return;
    this.state = resumeAt === undefined ? { status, lastSync } : { status, lastSync, resumeAt };
    for (const fn of this.listeners) fn();
  }

  /** Account the local copy was last synced with (null if never). */
  get lastSub(): string | null {
    return this.persisted?.sub ?? null;
  }

  /** `onDisk` false: the store could not save, so the state moves on in this tab only (see `persisted`). */
  private save(p: Persisted | null, onDisk = true): void {
    this.persisted = p;
    if (onDisk) writeJson(PREF_SYNC, p);
  }

  private dropResendOnDisk(next: Persisted): void {
    const disk = readJson<Persisted>(PREF_SYNC);
    if (!disk?.resend || disk.sub !== next.sub) return;
    delete disk.resend;
    if (next.epoch !== undefined) disk.epoch = next.epoch;
    writeJson(PREF_SYNC, disk);
  }

  /** Drops whatever is in flight: its response must not touch the new state. */
  private cancel(): void {
    this.generation++;
    this.abort?.abort();
    this.abort = null;
    clearTimeout(this.timer);
  }

  /**
   * Called after sign-in. An account this device has not synced with (another one, or none since
   * the cloud data was deleted) gets everything this device has, from an empty cursor.
   */
  start(session: Session): void {
    this.cancel();
    if (!this.persisted || this.persisted.sub !== session.sub) {
      this.retryAt = 0;
      this.resendAll = false;
      this.store.markAllDirty();
      const offset = this.persisted?.offset;
      this.save({ sub: session.sub, cursor: [0, ''], lastSync: null, resend: true, ...(offset !== undefined ? { offset } : {}) });
    } else if (this.persisted.resend) this.resendAll = true; // the cloud copy was deleted (stop(true))
    this.state = { status: 'idle', lastSync: this.persisted!.lastSync };
    this.failures = 0;
    for (const fn of this.listeners) fn();
    void this.syncNow();
  }

  /**
   * Called on sign-out / cloud deletion. `forget`: the account no longer has this device's records. The
   * account is still remembered (signing in with another one asks before merging into it), and the next
   * sign-in to it sends everything from an empty cursor.
   */
  stop(forget: boolean): void {
    this.cancel();
    const p = this.persisted;
    if (forget) {
      this.resendAll = false;
      this.save(p ? { sub: p.sub, cursor: [0, ''], lastSync: null, resend: true, ...(p.offset !== undefined ? { offset: p.offset } : {}) } : null);
    }
    this.set('off', null);
  }

  /** How long the server asked this device to wait from now (0: no wait). */
  private waiting(): number {
    const wait = this.retryAt - Date.now();
    return wait > 0 && wait <= MAX_WAIT_MS ? wait : 0;
  }

  /** Syncs after `delay` ms, or later if the server asked to wait. */
  schedule(delay = 1500): void {
    if (!this.hooks.getSession()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.syncNow(), Math.max(delay, this.waiting()));
  }

  /** Keys that are not sent for now because the account's storage is full. */
  private held(p: Persisted | null = this.persisted): Set<string> {
    return new Set(p && (p.heldUntil ?? 0) > this.store.now() ? (p.held ?? []) : []);
  }

  /** Whether this device has changes it can send now (not held back, not paused for the day). */
  hasPending(): boolean {
    const p = this.persisted;
    if (!p || (p.pausedUntil ?? 0) > this.store.now()) return false;
    return this.resendAll || this.store.hasDirty(this.held(p));
  }

  /**
   * Runs a sync now (coalesces concurrent calls). `force` (the user asked) ignores a wait the
   * server asked for; `keepalive` lets the request finish while the page is being hidden.
   */
  syncNow(opts: { keepalive?: boolean; force?: boolean } = {}): Promise<void> {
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

  private async run(opts: { keepalive?: boolean; force?: boolean }): Promise<void> {
    if (!this.hooks.getSession() || !this.persisted) return;
    if (!opts.force && this.waiting()) {
      this.schedule(0);
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.set('offline');
      return;
    }
    const gen = this.generation;
    const live = () => gen === this.generation;
    const abort = new AbortController();
    this.abort = abort;
    if (this.resendAll) {
      this.resendAll = false;
      this.store.markAllDirty();
    }
    this.set('syncing');
    let done = false;
    let lastSent = '';
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const session = this.hooks.getSession();
        const p = this.persisted;
        if (!live() || !session || !p || p.sub !== session.sub) return;
        // server times are compared with the device clock corrected by the learned offset
        const paused = (p.pausedUntil ?? 0) > this.store.now();
        const holding = (p.heldUntil ?? 0) > this.store.now();
        const held = this.held(p);
        const changes = paused ? [] : this.store.dirtyChanges(MAX_PUSH, held);
        // the very versions the server just took are pending again: never resend them in a loop
        const sending = changes.map(([k, , u]) => `${k}\u0000${u}`).join('\u0001');
        if (sending && sending === lastSent) throw new Error('no_progress');
        lastSent = sending;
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
          const err = (await res.json().catch(() => null)) as { error?: unknown } | null;
          if (!live()) return;
          this.hooks.onUnauthorized(typeof err?.error === 'string' ? err.error : 'unauthorized');
          return;
        }
        const data = (await res.json().catch(() => null)) as SyncResponse | { error?: string; quotaResetAt?: unknown } | null;
        if (!live()) return;
        if (res.status === 429) {
          const budget = !!data && 'error' in data && data.error === 'quota_exceeded';
          const at = data && 'quotaResetAt' in data && typeof data.quotaResetAt === 'number' ? data.quotaResetAt - this.store.now() : 0;
          throw new RetryLater(Math.min(Math.max(at, 60_000), MAX_WAIT_MS), budget);
        }
        if (!res.ok || !data || !('cursor' in data) || !isCursor(data.cursor) || !Array.isArray(data.changes)) {
          throw new ApiError(res.status, (data && 'error' in data && data.error) || 'bad_response');
        }

        const next: Persisted = { ...p, cursor: data.cursor, lastSync: Date.now() };
        // reaches disk only with the store's marks (below): from then on the marks say what is left to send
        delete next.resend;
        if (typeof data.epoch === 'number') next.epoch = data.epoch;
        const rtt = Date.now() - sent;
        if (typeof data.now === 'number' && rtt >= 0 && rtt <= MAX_OFFSET_RTT_MS) {
          const offset = data.now - (sent + rtt / 2);
          next.offset = Math.abs(offset) >= MIN_OFFSET_MS ? Math.round(offset) : 0;
          this.store.setClockOffset(next.offset);
        }
        // the cloud copy was deleted and re-created: it needs everything this device has
        if (data.reset) this.store.markAllDirty();

        const rejected = keySet(data.rejected);
        const deferred = keySet(data.deferred);
        const full = keySet(data.full);
        this.store.markClean(changes.filter(([k]) => !rejected.has(k) && !deferred.has(k) && !full.has(k)));
        if (rejected.size) {
          // stamps beyond what the server accepts (a fast clock, an imported file): re-stamp with server time and send again
          const rebased = typeof data.now === 'number' ? this.store.rebaseFuture(data.now + MAX_FUTURE_SKEW_MS, data.now) : new Set<string>();
          // anything else it refused can never be accepted: stop sending it
          this.store.markClean(changes.filter(([k]) => rejected.has(k) && !rebased.has(k)));
        }
        if (deferred.size) next.pausedUntil = typeof data.quotaResetAt === 'number' ? data.quotaResetAt : this.store.now() + 3_600_000;
        else if (!paused) delete next.pausedUntil;
        if (full.size) {
          // kept pending on this device, and not sent again for a while
          for (const k of full) held.add(k);
          next.held = [...held];
          next.heldUntil = this.store.now() + HOLD_MS;
        } else if (!holding) {
          delete next.held;
          delete next.heldUntil;
        }

        this.store.applyRemote(data.changes);
        // the pulled data must be on disk before the cursor that says this device has it (see `persisted`)
        const onDisk = !this.store.pendingSave || this.store.flush();
        this.save(next, onDisk);
        // the store cannot be saved, but everything this tab has (all that is on disk, and more) has reached
        // the account: a reload need not send it all again (the cursor on disk still pulls what the disk lacks)
        if (!onDisk && !this.store.hasDirty()) this.dropResendOnDisk(next);
        if (data.token && typeof data.exp === 'number') this.hooks.onSession({ ...session, token: data.token, exp: data.exp });
        const blocked = (next.pausedUntil ?? 0) > this.store.now();
        if (!data.more && (blocked || !this.store.hasDirty(this.held(next)))) {
          done = true;
          break;
        }
      }
      this.failures = 0;
      const p = this.persisted;
      const lastSync = p?.lastSync ?? null;
      if (p && (p.pausedUntil ?? 0) > this.store.now() && this.store.hasDirty()) this.set('limited', lastSync, p.pausedUntil);
      else if (p && this.store.hasDirty() && !this.store.hasDirty(this.held(p))) this.set('full', lastSync);
      else this.set('idle', lastSync);
      // more than one run's worth: carry on shortly
      if (!done) this.schedule(2000);
    } catch (e) {
      if (!live()) return;
      if (e instanceof RetryLater) {
        this.retryAt = Date.now() + e.delay;
        if (e.budget) this.set('limited', this.state.lastSync, this.store.now() + e.delay);
        else this.set('error');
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
