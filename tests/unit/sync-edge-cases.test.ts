import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DICTS } from '../../src/i18n';
import type { Session } from '../../src/lib/auth';
import { API_BASE } from '../../src/lib/config';
import { encodeValue, incomingWins, isValidEntry, type KvValue } from '../../src/lib/kv';
import { addItem, buildModel, DEFAULT_IDS, moveItem, seedDefaults, toggleCheck } from '../../src/lib/model';
import { STORAGE_KEY, Store } from '../../src/lib/store';
import { SyncEngine } from '../../src/lib/sync';
import { DAILY_READ_LIMIT, MAX_KEYS, upsertUser } from '../../worker/src/db';
import { handle } from '../../worker/src/index';
import { newClaims, signSession } from '../../worker/src/session';
import type { Env } from '../../worker/src/types';
import { createTestD1 } from '../../worker/test/d1';
import { MemoryStorage } from './memory-storage';

/**
 * Sync edge cases found in review: wrong device clocks, deleted and re-created accounts,
 * responses that arrive after the user moved on, and the daily budget.
 * Client SyncEngine ⇄ real Worker code (in-process, SQLite via node:sqlite).
 */

const SECRET = 's'.repeat(40);
const REAL = Date.UTC(2026, 11, 6, 3, 0, 0); // the right time (the server's clock)
const DAY = 86_400_000;
const TODAY = '2026-12-06';

let env: Env & { DB: ReturnType<typeof createTestD1> };
let serverNow = REAL;
/** while set, responses reach the client only once it resolves (the server has already answered) */
let hold: Promise<void> | null = null;
let requests: { path: string; status: number; sent: { changes?: unknown[] } | null }[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(REAL);
  serverNow = REAL;
  hold = null;
  requests = [];
  env = { DB: createTestD1(), SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: 'unused', ALLOWED_ORIGINS: '' };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(API_BASE)) throw new Error(`unexpected fetch ${url}`);
    const sent = typeof init?.body === 'string' ? (JSON.parse(init.body) as { changes?: unknown[] }) : null;
    const res = await handle(new Request(url, { ...init, signal: undefined }), env, serverNow);
    const text = await res.text();
    requests.push({ path: new URL(url).pathname, status: res.status, sent });
    if (hold) await hold;
    return new Response(text, { status: res.status, headers: res.headers });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function sessionFor(sub: string, gen: number): Promise<Session> {
  return { token: await signSession(newClaims(sub, gen, serverNow), SECRET), exp: serverNow + 30 * DAY, sub, user: { name: 'T' } };
}

/** A device: its own localStorage (as in the browser: saving merges what is on disk first). */
function device(sub: string, disk = new MemoryStorage()) {
  const store = new Store(disk);
  store.load();
  seedDefaults(store);
  let current: Session | null = null;
  const d = {
    store,
    disk,
    unauthorized: 0,
    engine: null as unknown as SyncEngine,
    get session() {
      return current;
    },
    signIn(s: Session) {
      current = s;
      d.engine.start(s);
    },
    signOutLocal() {
      current = null;
    },
    sync: () => d.engine.syncNow(),
    model: () => buildModel(store, DICTS.en),
    checked: (date: string, id: string) => buildModel(store, DICTS.en).checked.get(date)?.has(id) ?? false,
    persisted: () => (d.engine as unknown as { persisted: { sub: string; cursor: unknown; epoch?: number } | null }).persisted,
  };
  d.engine = new SyncEngine(store, {
    getSession: () => current,
    onSession: (s) => (current = s),
    onUnauthorized: () => {
      // what the app does: stop syncing, keep the local data, sign out
      d.unauthorized++;
      d.engine.stop(false);
      current = null;
    },
  });
  return d;
}

/** The full state of a device: key → [value, timestamp]. */
function snapshot(store: Store): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v, u] of [...store.exportAll()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) out[k] = [v, u];
  return out;
}

const stamp = (store: Store, key: string) => store.exportAll().find(([k]) => k === key)?.[2];

async function deleteCloud(token: string): Promise<void> {
  const res = await handle(new Request(`${API_BASE}/api/account`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }), env, serverNow);
  expect(res.status).toBe(200);
}

describe('device clocks', () => {
  it('edits made on a device whose clock runs days fast still reach the other devices', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    const b = device('u1');
    a.signIn(await sessionFor('u1', gen));
    b.signIn(await sessionFor('u1', gen));
    await a.sync();
    await b.sync();

    vi.setSystemTime(REAL + 2 * DAY); // A's clock is two days fast
    toggleCheck(a.store, a.model(), TODAY, 'd01', true, TODAY);
    const id = addItem(a.store, a.model(), 'new habit', TODAY)!;
    vi.advanceTimersByTime(250); // saved to disk with the fast stamps, before the sync (as in the app)
    const sent = requests.length;
    await a.sync();
    expect(requests.length - sent).toBeLessThanOrEqual(3);
    expect(a.store.hasDirty()).toBe(false);
    for (const [, , u] of a.store.exportAll()) expect(u).toBeLessThanOrEqual(REAL + 60_000); // re-stamped with server time
    const reloaded = new Store(a.disk);
    reloaded.load();
    for (const [, , u] of reloaded.exportAll()) expect(u).toBeLessThanOrEqual(REAL + 60_000); // on disk too
    await b.sync();
    expect(b.checked(TODAY, 'd01')).toBe(true);
    expect(b.model().items.some((i) => i.id === id)).toBe(true);

    // while the clock is still off, new edits are stamped with the server's time
    toggleCheck(a.store, a.model(), TODAY, 'd02', true, TODAY);
    expect(stamp(a.store, `c:${TODAY}:d02`)).toBeLessThan(REAL + 60_000);

    // the clock gets set right; the user keeps editing the same entries
    vi.setSystemTime(REAL + 60_000);
    serverNow = REAL + 60_000;
    toggleCheck(a.store, a.model(), TODAY, 'd01', false, TODAY);
    moveItem(a.store, a.model(), 0, 1);
    expect(stamp(a.store, 'o')).toBe(REAL + 60_000);
    await a.sync();
    await b.sync();
    expect(b.checked(TODAY, 'd01')).toBe(false);
    expect(b.checked(TODAY, 'd02')).toBe(true);
    expect(b.model().items.map((i) => i.id)).toEqual(a.model().items.map((i) => i.id));
    expect(snapshot(b.store)).toEqual(snapshot(a.store));
  });

  it('a backup with entries dated ahead of the server is re-stamped and synced', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    const b = device('u1');
    a.signIn(await sessionFor('u1', gen));
    b.signIn(await sessionFor('u1', gen));
    await a.sync();
    await b.sync();
    a.store.applyRemote(
      [
        ['c:2026-12-05:d02', 1, REAL + 10 * DAY],
        ['i:d01', { t: 'from the import' }, REAL + 30 * DAY],
      ],
      { markDirty: true },
    );
    vi.advanceTimersByTime(250); // the import is saved before the sync starts
    const sent = requests.length;
    await a.sync();
    expect(requests.length - sent).toBeLessThanOrEqual(3);
    expect(a.store.hasDirty()).toBe(false);
    expect(stamp(a.store, 'i:d01')).toBeLessThanOrEqual(serverNow + 60_000);
    const reloaded = new Store(a.disk);
    reloaded.load();
    expect(stamp(reloaded, 'i:d01')).toBeLessThanOrEqual(serverNow + 60_000);
    expect(reloaded.hasDirty()).toBe(false);
    await b.sync();
    expect(b.checked('2026-12-05', 'd02')).toBe(true);
    expect(b.store.get('i:d01')).toEqual({ t: 'from the import' });
    // later edits of the same entries are not stuck behind the imported dates either
    a.store.set('i:d01', { t: 'edited later on A' });
    await a.sync();
    await b.sync();
    expect(b.store.get('i:d01')).toEqual({ t: 'edited later on A' });
  });

  it('a device whose clock is years behind keeps what it pulls and stamps its edits with server time', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const other = device('u1');
    other.signIn(await sessionFor('u1', gen));
    other.store.set('i:d02', { t: 'edited elsewhere' });
    await other.sync();

    vi.setSystemTime(Date.UTC(2024, 11, 1)); // two years behind
    const a = device('u1');
    a.signIn(await sessionFor('u1', gen));
    await a.sync();
    expect(a.store.get('i:d02')).toEqual({ t: 'edited elsewhere' });
    a.store.set('i:d03', { t: 'mine' });
    expect(stamp(a.store, 'i:d03')).toBeGreaterThanOrEqual(REAL - 60_000);
    await a.sync();
    await other.sync();
    expect(other.store.get('i:d03')).toEqual({ t: 'mine' });
  });
});

describe('a deleted and re-created cloud copy', () => {
  it('a device that synced with the deleted copy starts over and receives everything', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    const b = device('u1');
    a.signIn(await sessionFor('u1', gen));
    b.signIn(await sessionFor('u1', gen));
    for (let i = 0; i < 40; i++) {
      toggleCheck(a.store, a.model(), `2026-11-${String(1 + (i % 28)).padStart(2, '0')}`, `d0${1 + (i % 9)}`, i % 2 === 0, TODAY);
      await a.sync();
    }
    await b.sync();

    // A: "Delete cloud data" (what App.deleteCloud does)
    await deleteCloud(a.session!.token);
    a.engine.stop(true);
    a.store.markAllDirty();
    a.signOutLocal();
    // B notices on its next sync and signs out
    await b.sync();
    expect(b.unauthorized).toBe(1);

    // both sign in again: the account is created anew, with a new rev counter
    serverNow += 1000;
    vi.setSystemTime(serverNow);
    const gen2 = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    a.signIn(await sessionFor('u1', gen2));
    await a.sync();
    const id = addItem(a.store, a.model(), 'after signing in again', TODAY)!;
    toggleCheck(a.store, a.model(), TODAY, 'd05', true, TODAY);
    await a.sync();
    b.signIn(await sessionFor('u1', gen2)); // same account: B still has its old cursor
    await b.sync();
    await a.sync();
    expect(b.model().items.some((i) => i.id === id)).toBe(true);
    expect(b.checked(TODAY, 'd05')).toBe(true);
    expect(snapshot(b.store)).toEqual(snapshot(a.store));
  });
});

describe('responses that arrive after the user moved on', () => {
  it('are dropped after "delete cloud data", so everything is uploaded to the new copy', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    a.signIn(await sessionFor('u1', gen));
    await a.sync();
    toggleCheck(a.store, a.model(), TODAY, 'd03', true, TODAY);

    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const inFlight = a.sync(); // reaches the server; the answer is delayed
    await vi.advanceTimersByTimeAsync(0);
    await deleteCloud(a.session!.token);
    a.engine.stop(true);
    a.store.markAllDirty();
    a.signOutLocal();
    const dirty = a.store.dirtyChanges().length;
    release();
    hold = null;
    await inFlight;
    expect(a.store.dirtyChanges()).toHaveLength(dirty);

    serverNow += 1000;
    vi.setSystemTime(serverNow);
    const gen2 = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    a.signIn(await sessionFor('u1', gen2));
    await a.sync();
    const c = device('u1');
    c.signIn(await sessionFor('u1', gen2));
    await c.sync();
    expect(c.checked(TODAY, 'd03')).toBe(true);
  });

  it('are dropped after switching accounts: nothing of the old account’s sync leaks into the new one', async () => {
    const genX = (await upsertUser(env.DB, 'X', 'tag:X', serverNow))!;
    const genY = (await upsertUser(env.DB, 'Y', 'tag:Y', serverNow))!;
    const y = device('Y');
    y.signIn(await sessionFor('Y', genY));
    for (let i = 0; i < 3; i++) {
      toggleCheck(y.store, y.model(), `2026-12-0${1 + i}`, 'd10', true, TODAY);
      await y.sync();
    }
    const a = device('X');
    a.signIn(await sessionFor('X', genX));
    for (let i = 0; i < 10; i++) {
      toggleCheck(a.store, a.model(), `2026-11-1${i}`, 'd01', true, TODAY);
      await a.sync();
    }
    toggleCheck(a.store, a.model(), TODAY, 'd02', true, TODAY);

    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const inFlight = a.sync();
    await vi.advanceTimersByTimeAsync(0);
    // sign out of X, sign in as Y, keep this device's data (it is merged into Y)
    a.engine.stop(false);
    a.signOutLocal();
    a.store.markAllDirty();
    a.signIn(await sessionFor('Y', genY));
    release();
    hold = null;
    await inFlight;
    expect(a.persisted()).toMatchObject({ sub: 'Y', cursor: [0, ''] });
    expect(a.store.dirtyChanges().length).toBeGreaterThan(30);

    await vi.advanceTimersByTimeAsync(1000); // the sync for Y that was queued behind the old one
    await a.sync();
    expect(['2026-12-01', '2026-12-02', '2026-12-03'].map((date) => a.checked(date, 'd10'))).toEqual([true, true, true]);
    expect(a.store.hasDirty()).toBe(false);
  });
});

describe('a device that saves to disk', () => {
  it('one edit is one request, and it ends up synced on disk too', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    a.signIn(await sessionFor('u1', gen));
    await a.sync();
    toggleCheck(a.store, a.model(), TODAY, 'd01', true, TODAY);
    vi.advanceTimersByTime(250); // saved with its pending flag, then the app syncs
    const before = requests.length;
    await a.sync();
    expect(requests.length - before).toBe(1);
    expect(a.store.hasDirty()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests.length - before).toBe(1); // nothing scheduled itself again
    const reloaded = new Store(a.disk);
    reloaded.load();
    expect(reloaded.hasDirty()).toBe(false);
  });

  it('a device that cannot save keeps syncing what is new, and never pulls again what it holds', async () => {
    class Full extends MemoryStorage {
      full = false;
      override setItem(key: string, value: string): void {
        if (this.full && key === STORAGE_KEY) throw new DOMException('quota', 'QuotaExceededError');
        super.setItem(key, value);
      }
    }
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const disk = new Full();
    const a = device('u1', disk);
    const phone = device('u1');
    a.signIn(await sessionFor('u1', gen));
    phone.signIn(await sessionFor('u1', gen));
    await a.sync();
    await phone.sync();
    vi.advanceTimersByTime(250);
    // the phone has a lot this device has not seen yet
    for (let i = 0; i < 300; i++) phone.store.set(`n:${new Date(Date.UTC(2025, 0, 1) + i * DAY).toISOString().slice(0, 10)}`, 3);
    phone.store.set('i:d01', { t: 'renamed on the phone' });
    await phone.sync();

    disk.full = true;
    const read = () => (env.DB.raw.prepare('SELECT read_used FROM users').get() as { read_used: number }).read_used;
    await a.sync();
    expect(a.store.get('i:d01')).toEqual({ t: 'renamed on the phone' });
    expect(a.engine.state.status).toBe('idle');
    // it does not retry by itself, and syncing again (the app polls every 5 minutes) pulls nothing again
    const sent = requests.length;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(requests.length).toBe(sent);
    const used = read();
    for (let i = 0; i < 20; i++) await a.engine.syncNow({ force: true });
    expect(read()).toBe(used);
    // what is new still arrives
    phone.store.set('i:d02', { t: 'also renamed' });
    await phone.sync();
    await a.sync();
    expect(a.store.get('i:d02')).toEqual({ t: 'also renamed' });

    // once there is room again, all of it reaches the disk
    disk.full = false;
    a.store.set('i:d03', { t: 'edited here' });
    await a.sync();
    const reloaded = new Store(disk);
    reloaded.load();
    expect(reloaded.get('i:d01')).toEqual({ t: 'renamed on the phone' });
    expect(reloaded.get('i:d02')).toEqual({ t: 'also renamed' });
    expect(reloaded.get('n:2025-01-01')).toBe(3);
  });

  it('a response handled late (a page frozen in the background) does not change the clock', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const phone = device('u1');
    const laptop = device('u1');
    phone.signIn(await sessionFor('u1', gen));
    laptop.signIn(await sessionFor('u1', gen));
    await phone.sync();
    await laptop.sync();

    phone.store.set('i:d01', { t: 'phone' });
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const before = requests.length;
    const inFlight = phone.engine.syncNow({ keepalive: true }); // answered at once, handled 2 hours later
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(before));
    hold = null;
    serverNow = REAL + 90 * 60_000;
    vi.setSystemTime(serverNow);
    laptop.store.set('i:d02', { t: 'laptop at +1.5 h' });
    await laptop.sync();
    serverNow = REAL + 2 * 3_600_000;
    vi.setSystemTime(serverNow);
    release();
    await inFlight;
    expect(phone.store.now()).toBe(Date.now());
    phone.store.set('i:d02', { t: 'phone at +2 h' });
    await phone.sync();
    await laptop.sync();
    expect(laptop.store.get('i:d02')).toEqual({ t: 'phone at +2 h' });
    expect(phone.store.get('i:d02')).toEqual({ t: 'phone at +2 h' });
  });

  it('never resends the same versions in a loop, whatever keeps them pending', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    a.signIn(await sessionFor('u1', gen));
    await a.sync();
    a.store.markClean = () => {}; // a fault that keeps every entry pending
    toggleCheck(a.store, a.model(), TODAY, 'd01', true, TODAY);
    const before = requests.length;
    await a.sync();
    expect(requests.length - before).toBe(1);
    expect(a.engine.state.status).toBe('error');
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests.length - before).toBe(1); // and it backs off
  });

  it('what the full cloud storage cannot take stays on the device, waits a day, and the app says so', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    a.signIn(await sessionFor('u1', gen));
    a.store.set('i:d02', { t: 'stored before it got full' });
    await a.sync();
    env.DB.raw.prepare('UPDATE users SET key_count = ?').run(MAX_KEYS);
    toggleCheck(a.store, a.model(), TODAY, 'd01', true, TODAY); // two new keys
    vi.advanceTimersByTime(250);
    let before = requests.length;
    await a.sync();
    expect(requests.length - before).toBe(1);
    expect(a.engine.state.status).toBe('full');
    expect(a.store.dirtyChanges().map(([k]) => k).sort()).toEqual([`c:${TODAY}:d01`, `n:${TODAY}`]);
    expect(a.engine.hasPending()).toBe(false); // the app does not sync for them

    // later syncs leave them out, but entries the cloud has still go
    a.store.set('i:d02', { t: 'renamed while full' });
    before = requests.length;
    await a.sync();
    expect(requests.slice(before).map((r) => r.sent?.changes?.map((c) => (c as unknown[])[0]))).toEqual([['i:d02']]);
    expect(env.DB.raw.prepare("SELECT v FROM kv WHERE k = 'i:d02'").get()).toEqual({ v: '{"t":"renamed while full"}' });
    expect(a.engine.state.status).toBe('full');

    // a day later they are tried again: once there is room, they go
    env.DB.raw.prepare('UPDATE users SET key_count = 0').run();
    serverNow = REAL + DAY + 1000;
    vi.setSystemTime(serverNow);
    await a.sync();
    expect(a.store.hasDirty()).toBe(false);
    expect(a.engine.state.status).toBe('idle');
  });
});

describe('the daily budget', () => {
  it('an upload bigger than a day’s budget goes on the next day, and pulling never stops', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    const b = device('u1');
    a.signIn(await sessionFor('u1', gen));
    b.signIn(await sessionFor('u1', gen));
    await a.sync();
    await b.sync();

    // about a year of every item checked every day, e.g. from importing a backup
    const rows: [string, KvValue, number][] = [];
    for (let i = 0; rows.length < 8000; i++) {
      const date = new Date(Date.UTC(2025, 0, 1) + i * DAY).toISOString().slice(0, 10);
      for (const id of DEFAULT_IDS) rows.push([`c:${date}:${id}`, 1, REAL - DAY]);
    }
    a.store.applyRemote(rows, { markDirty: true });
    await a.sync();
    // the app says what is going on: the rest goes tomorrow (00:00 UTC)
    expect(a.engine.state).toMatchObject({ status: 'limited', resumeAt: Date.UTC(2026, 11, 7) });
    const left = a.store.dirtyChanges().length;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(rows.length);

    // B's own change has to wait for the next day, but it receives what A got in
    toggleCheck(b.store, b.model(), TODAY, 'd07', true, TODAY);
    await b.sync();
    expect(b.engine.state.status).toBe('limited');
    expect(b.checked('2025-01-01', 'd01')).toBe(true);
    expect(b.store.hasDirty()).toBe(true);

    // while paused, a device only pulls
    const before = requests.length;
    await a.sync();
    expect(requests.slice(before).every((r) => r.sent?.changes?.length === 0)).toBe(true);
    expect(a.store.dirtyChanges()).toHaveLength(left);

    // the next UTC day both carry on where they stopped
    serverNow = REAL + DAY;
    vi.setSystemTime(serverNow);
    await a.sync();
    await b.sync();
    await a.sync();
    expect(a.store.hasDirty()).toBe(false);
    expect(b.store.hasDirty()).toBe(false);
    expect(snapshot(b.store)).toEqual(snapshot(a.store));
    expect(a.engine.state.status).toBe('idle');
  });

  it('when the server asks to wait, the device waits instead of retrying', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    a.signIn(await sessionFor('u1', gen));
    await a.sync();
    env.DB.raw.prepare('UPDATE users SET read_day = ?, read_used = ?').run(TODAY, DAILY_READ_LIMIT);
    toggleCheck(a.store, a.model(), TODAY, 'd01', true, TODAY);
    const before = requests.length;
    await a.sync();
    expect(requests.at(-1)!.status).toBe(429);
    expect(a.engine.state).toMatchObject({ status: 'limited', resumeAt: Date.UTC(2026, 11, 7) });
    // nothing the app does on its own sends a request before then: the 5-minute poll, edits, coming back online
    for (let i = 0; i < 12; i++) {
      a.engine.schedule(0);
      a.engine.schedule(1500);
      void a.sync();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    }
    expect(requests).toHaveLength(before + 1);
    // the user can still ask
    await a.engine.syncNow({ force: true });
    expect(requests).toHaveLength(before + 2);
    expect(requests.at(-1)!.status).toBe(429);

    // budgets reset at 00:00 UTC
    const reset = Date.UTC(2026, 11, 7);
    serverNow = reset + 1000;
    await vi.advanceTimersByTimeAsync(reset - Date.now() + 1000);
    // it started on its own, at the reset (it may have finished already, or still be hashing)
    await (a.engine as unknown as { running: Promise<void> | null }).running;
    expect(requests.length).toBeGreaterThan(before + 2);
    expect(a.store.hasDirty()).toBe(false);
    expect(a.engine.state.status).toBe('idle');
  });
});

describe('ordering', () => {
  it('a reorder on one device survives an item added a moment later on another', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const a = device('u1');
    const b = device('u1');
    a.signIn(await sessionFor('u1', gen));
    b.signIn(await sessionFor('u1', gen));
    await a.sync();
    await b.sync();
    moveItem(a.store, a.model(), 21, 0);
    vi.setSystemTime(REAL + 5);
    const id = addItem(b.store, b.model(), 'from B', TODAY)!;
    await a.sync();
    await b.sync();
    await a.sync();
    for (const d of [a, b]) {
      expect(d.model().items[0]!.id).toBe('d22');
      expect(d.model().items.at(-1)!.id).toBe(id);
    }
  });
});

describe('last-writer-wins on the server', () => {
  it('matches the client rule for any text, and refuses text the client would never write', async () => {
    const gen = (await upsertUser(env.DB, 'u1', 'tag:u1', serverNow))!;
    const token = (await sessionFor('u1', gen)).token;
    const post = (changes: unknown[]) =>
      handle(
        new Request(`${API_BASE}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ v: 2, cursor: null, changes }),
        }),
        env,
        serverNow,
      );
    let seed = 12345;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
    const pool = ['a', 'z', 'é', 'é', 'ｚ', '！', '😀', '𠀀', '\uD800', '\uDFFF', ' ', '﻿', '\u0001', '"', '\\', '　', '中', '￿', 'A'];
    const text = () => {
      let s = 'x';
      for (let i = rnd(6); i > 0; i--) s += pool[rnd(pool.length)];
      return s;
    };
    const row = (key: string) => env.DB.raw.prepare('SELECT u, v FROM kv WHERE k = ?').get(key) as { u: number; v: string } | undefined;
    let refused = 0;
    for (let i = 0; i < 1500; i++) {
      const key = `i:k${rnd(5)}`;
      const v: KvValue = rnd(7) === 0 ? null : { t: text() };
      const u = REAL - 10_000 + rnd(3);
      const prev = row(key);
      await post([[key, v, u]]);
      const now = row(key);
      if (!isValidEntry(key, v)) {
        refused++;
        expect(now).toEqual(prev);
        continue;
      }
      const wins = !prev || incomingWins(u, encodeValue(v), prev.u, prev.v);
      expect(now).toEqual(wins ? { u, v: encodeValue(v) } : prev);
    }
    expect(refused).toBeGreaterThan(100);
    // what a device pulls re-encodes to exactly what is stored
    const res = await post([]);
    const { changes } = (await res.json()) as { changes: [string, KvValue, number][] };
    for (const [k, v] of changes) expect(encodeValue(v)).toBe(row(k)!.v);
  });
});
