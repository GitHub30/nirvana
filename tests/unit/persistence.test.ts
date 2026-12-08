import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorage } from './memory-storage';

/**
 * What survives a reload: localStorage is shared between "tabs" and "restarts" here.
 * `src/lib/storage.ts` picks up localStorage when it is first imported, so the browser
 * globals are stubbed first and the app modules are imported afresh in every test.
 */

const REAL = Date.UTC(2026, 11, 6, 3, 0, 0);
const DAY = 86_400_000;
const TODAY = '2026-12-06';
let mem: MemoryStorage;

beforeEach(() => {
  vi.resetModules();
  mem = new MemoryStorage();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('localStorage', mem);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(REAL);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function load() {
  const [{ Store, STORAGE_KEY }, { SyncEngine }, model, { DICTS }, { API_BASE, PREF_SYNC, PREF_REVOKE, PREF_SESSION }, db, worker, session, d1, auth, storage] = await Promise.all([
    import('../../src/lib/store'),
    import('../../src/lib/sync'),
    import('../../src/lib/model'),
    import('../../src/i18n'),
    import('../../src/lib/config'),
    import('../../worker/src/db'),
    import('../../worker/src/index'),
    import('../../worker/src/session'),
    import('../../worker/test/d1'),
    import('../../src/lib/auth'),
    import('../../src/lib/storage'),
  ]);
  return { Store, STORAGE_KEY, SyncEngine, model, DICTS, API_BASE, PREF_SYNC, PREF_REVOKE, PREF_SESSION, db, worker, session, d1, auth, storage };
}

const SECRET = 's'.repeat(40);

/** The Worker in-process; `refuse` makes the next requests fail the way a network or the server can. */
function server(m: Awaited<ReturnType<typeof load>>) {
  const env = { DB: m.d1.createTestD1(), SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: 'x', ALLOWED_ORIGINS: '' } as Parameters<typeof m.worker.handle>[1] & {
    DB: ReturnType<typeof m.d1.createTestD1>;
  };
  /** pushed: records sent to /api/sync so far */
  const state = { refuse: null as null | 'offline' | 'rate_limited', pushed: 0 };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(m.API_BASE)) throw new Error(`unexpected fetch ${url}`);
    if (state.refuse === 'offline') throw new TypeError('Failed to fetch');
    if (url.endsWith('/api/sync') && typeof init?.body === 'string') state.pushed += (JSON.parse(init.body) as { changes: unknown[] }).changes.length;
    env.RATE_LIMITER = state.refuse === 'rate_limited' ? { limit: async () => ({ success: false }) } : undefined;
    return m.worker.handle(new Request(url, init), env, Date.now());
  });
  // another device of the same session, which no limiter refuses
  const syncWith = (token: string) => (
    (env.RATE_LIMITER = undefined),
    m.worker.handle(
      new Request(`${m.API_BASE}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ v: 2, cursor: null, changes: [] }),
      }),
      env,
      Date.now(),
    )
  );
  return { env, state, syncWith };
}

describe('pulled changes and the sync cursor', () => {
  it('a restart right after a sync never skips what was pulled', async () => {
    const m = await load();
    const SECRET = 's'.repeat(40);
    const env = { DB: m.d1.createTestD1(), SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: 'x', ALLOWED_ORIGINS: '' };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(m.API_BASE)) throw new Error(`unexpected fetch ${url}`);
      return m.worker.handle(new Request(url, init), env, Date.now());
    });
    const gen = (await m.db.upsertUser(env.DB, 'u1', 'tag:u1', Date.now()))!;
    const token = await m.session.signSession(m.session.newClaims('u1', gen, Date.now()), SECRET);
    const sess = { token, exp: Date.now() + 30 * DAY, sub: 'u1', user: { name: 'T' } };
    const fromPhone = (changes: unknown[]) =>
      m.worker.handle(
        new Request(`${m.API_BASE}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ v: 2, cursor: null, changes }),
        }),
        env,
        Date.now(),
      );
    const boot = () => {
      const store = new m.Store(mem);
      store.load();
      m.model.seedDefaults(store);
      const engine = new m.SyncEngine(store, { getSession: () => sess, onSession: () => {}, onUnauthorized: () => {} });
      engine.start(sess);
      return { store, engine };
    };

    let dev = boot();
    await dev.engine.syncNow();
    vi.advanceTimersByTime(250);
    await fromPhone([['i:d01', { t: 'renamed on the phone' }, Date.now() + 1]]);
    await dev.engine.syncNow();
    expect(dev.store.get('i:d01')).toEqual({ t: 'renamed on the phone' });
    // the page is killed before any timer runs (a backgrounded PWA): what is on disk must agree
    expect(mem.getItem(m.STORAGE_KEY)).toContain('renamed on the phone');

    dev = boot();
    await dev.engine.syncNow();
    expect(dev.store.get('i:d01')).toEqual({ t: 'renamed on the phone' });
  });
});

describe('a device whose storage is full', () => {
  it('pulled data it cannot save moves the cursor in this tab only: on disk the cursor stays with the data', async () => {
    const m = await load();
    const SECRET = 's'.repeat(40);
    const env = { DB: m.d1.createTestD1(), SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: 'x', ALLOWED_ORIGINS: '' };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(m.API_BASE)) throw new Error(`unexpected fetch ${url}`);
      return m.worker.handle(new Request(url, init), env, Date.now());
    });
    let full = false;
    const setItem = mem.setItem.bind(mem);
    mem.setItem = (k: string, v: string) => {
      if (full && k === m.STORAGE_KEY) throw new DOMException('quota', 'QuotaExceededError');
      setItem(k, v);
    };
    const gen = (await m.db.upsertUser(env.DB, 'u1', 'tag:u1', Date.now()))!;
    const token = await m.session.signSession(m.session.newClaims('u1', gen, Date.now()), SECRET);
    const sess = { token, exp: Date.now() + 30 * DAY, sub: 'u1', user: { name: 'T' } };
    const fromPhone = (changes: unknown[]) =>
      m.worker.handle(
        new Request(`${m.API_BASE}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ v: 2, cursor: null, changes }),
        }),
        env,
        Date.now(),
      );
    const boot = () => {
      const store = new m.Store(mem);
      store.load();
      m.model.seedDefaults(store);
      const engine = new m.SyncEngine(store, { getSession: () => sess, onSession: () => {}, onUnauthorized: () => {} });
      engine.start(sess);
      return { store, engine };
    };
    const onDisk = () => JSON.parse(mem.getItem(m.PREF_SYNC)!) as { cursor: [number, string] };
    const inTab = (engine: object) => (engine as { persisted: { cursor: [number, string] } }).persisted.cursor;

    let dev = boot();
    await dev.engine.syncNow();
    vi.advanceTimersByTime(250);
    await fromPhone([['i:d01', { t: 'renamed on the phone' }, Date.now() + 1]]);
    full = true;
    const before = onDisk().cursor;
    await dev.engine.syncNow();
    expect(dev.store.get('i:d01')).toEqual({ t: 'renamed on the phone' });
    expect(onDisk().cursor).toEqual(before);
    expect(inTab(dev.engine)).not.toEqual(before);
    expect(mem.getItem(m.STORAGE_KEY)).not.toContain('renamed on the phone');

    // a reload pulls it again from the cursor on disk
    dev = boot();
    await dev.engine.syncNow();
    expect(dev.store.get('i:d01')).toEqual({ t: 'renamed on the phone' });
    // with room again, the data is saved first, then the cursor that says the device has it
    full = false;
    await fromPhone([['i:d02', { t: 'more from the phone' }, Date.now() + 2]]);
    await dev.engine.syncNow();
    expect(mem.getItem(m.STORAGE_KEY)).toContain('renamed on the phone');
    expect(onDisk().cursor).toEqual(inTab(dev.engine));
  });

  /** A device whose saves of the store fail while `full` (other, smaller writes still fit). */
  function fullDevice(m: Awaited<ReturnType<typeof load>>, env: ReturnType<typeof server>['env']) {
    const disk = { full: false };
    const setItem = mem.setItem.bind(mem);
    mem.setItem = (k: string, v: string) => {
      if (disk.full && k === m.STORAGE_KEY) throw new DOMException('quota', 'QuotaExceededError');
      setItem(k, v);
    };
    const signIn = async (sub: string) => {
      const gen = (await m.db.upsertUser(env.DB, sub, `tag:${sub}`, Date.now()))!;
      const token = await m.session.signSession(m.session.newClaims(sub, gen, Date.now()), SECRET);
      return { token, exp: Date.now() + 30 * DAY, sub, user: { name: 'T' } };
    };
    const boot = (session: () => Awaited<ReturnType<typeof signIn>>) => {
      const store = new m.Store(mem);
      store.load();
      m.model.seedDefaults(store);
      const engine = new m.SyncEngine(store, { getSession: session, onSession: () => {}, onUnauthorized: () => {} });
      return { store, engine };
    };
    const inCloud = (sub: string, k: string) => {
      const row = env.DB.raw.prepare('SELECT kv.v FROM kv JOIN users ON kv.owner = users.owner WHERE users.sub = ? AND kv.k = ?').get(sub, k) as { v: string } | undefined;
      return row?.v;
    };
    return { disk, signIn, boot, inCloud };
  }

  it('cloud data deleted while the storage is full: the copy created again still gets everything after a reload', async () => {
    const m = await load();
    const { env } = server(m);
    const { disk, signIn, boot, inCloud } = fullDevice(m, env);
    let sess = await signIn('u1');
    let dev = boot(() => sess);
    dev.store.set('i:d01', { t: 'mine' });
    dev.engine.start(sess);
    await dev.engine.syncNow();
    vi.advanceTimersByTime(250);
    expect(inCloud('u1', 'i:d01')).toBe('{"t":"mine"}');
    expect(dev.store.hasDirty()).toBe(false);

    // as the app deletes the cloud data: the marks to send everything again cannot be saved
    disk.full = true;
    const res = await m.worker.handle(new Request(`${m.API_BASE}/api/account`, { method: 'DELETE', headers: { Authorization: `Bearer ${sess.token}` } }), env, Date.now());
    expect(res.status).toBe(200);
    dev.engine.stop(true);
    vi.advanceTimersByTime(250);

    // after a reload, signing in again creates the account again (the device still knows which account
    // its records came from: signing in with another one asks first)
    dev = boot(() => sess);
    expect(dev.store.hasDirty()).toBe(false);
    expect(dev.engine.lastSub).toBe('u1');
    sess = await signIn('u1');
    dev.engine.start(sess);
    await dev.engine.syncNow();
    expect(inCloud('u1', 'i:d01')).toBe('{"t":"mine"}');
  });

  it('a device whose account was deleted on another device is told so, not that its session ended', async () => {
    const m = await load();
    const { env } = server(m);
    const { signIn, boot } = fullDevice(m, env);
    const sess = await signIn('u1');
    const codes: string[] = [];
    const store = new m.Store(mem);
    store.load();
    const engine = new m.SyncEngine(store, { getSession: () => sess, onSession: () => {}, onUnauthorized: (c) => void codes.push(c) });
    store.set('i:d01', { t: 'mine' });
    engine.start(sess);
    await engine.syncNow();
    // the other device deletes the cloud data
    const other = await signIn('u1');
    const res = await m.worker.handle(new Request(`${m.API_BASE}/api/account`, { method: 'DELETE', headers: { Authorization: `Bearer ${other.token}` } }), env, Date.now());
    expect(res.status).toBe(200);
    store.set('i:d01', { t: 'changed' });
    await engine.syncNow();
    expect(codes).toEqual(['account_deleted']);
    void boot;
  });

  it('switching accounts while the storage is full: the other account gets everything even if the first upload is interrupted', async () => {
    const m = await load();
    const { env, state } = server(m);
    const { disk, signIn, boot, inCloud } = fullDevice(m, env);
    let sess = await signIn('u1');
    let dev = boot(() => sess);
    dev.store.set('i:d01', { t: 'mine' });
    dev.engine.start(sess);
    await dev.engine.syncNow();
    vi.advanceTimersByTime(250);
    expect(dev.store.hasDirty()).toBe(false);

    // signed out, then signed in with another account (the user agreed to merge); the upload fails
    disk.full = true;
    dev.engine.stop(false);
    sess = await signIn('u2');
    state.refuse = 'offline';
    dev.engine.start(sess);
    await dev.engine.syncNow();
    vi.advanceTimersByTime(250);
    expect(inCloud('u2', 'i:d01')).toBeUndefined();

    // after a reload the device is still with u2, and sends it everything
    state.refuse = null;
    dev = boot(() => sess);
    expect(dev.store.hasDirty()).toBe(false);
    expect(dev.engine.lastSub).toBe('u2');
    expect(dev.engine.hasPending()).toBe(true);
    dev.engine.start(sess);
    await dev.engine.syncNow();
    expect(inCloud('u2', 'i:d01')).toBe('{"t":"mine"}');
    // everything has reached u2, though the store still cannot be saved: a reload does not send it all again
    expect(JSON.parse(mem.getItem(m.PREF_SYNC)!)).not.toHaveProperty('resend');
    const pushes = state.pushed;
    dev = boot(() => sess);
    expect(dev.engine.hasPending()).toBe(false);
    dev.engine.start(sess);
    await dev.engine.syncNow();
    expect(state.pushed).toBe(pushes);

    // with room again, what is left to send is on disk with the store
    disk.full = false;
    dev.store.set('n:2026-12-06', 22);
    dev.engine.stop(false);
    vi.advanceTimersByTime(250);
    const loaded = new m.Store(mem);
    loaded.load();
    expect(new m.SyncEngine(loaded, { getSession: () => sess, onSession: () => {}, onUnauthorized: () => {} }).hasPending()).toBe(true);
    dev = boot(() => sess);
    dev.engine.start(sess);
    await dev.engine.syncNow();
    expect(inCloud('u2', 'n:2026-12-06')).toBe('22');
    const after = new m.Store(mem);
    after.load();
    expect(new m.SyncEngine(after, { getSession: () => sess, onSession: () => {}, onUnauthorized: () => {} }).hasPending()).toBe(false);
  });

  it('storage that is already full when the app starts is still read, and saving says it failed', async () => {
    mem.setItem('nirvana:v1:kv', JSON.stringify({ v: 1, e: [['i:d01', { t: 'saved earlier' }, REAL - DAY, 0]] }));
    mem.setItem('nirvana:session', JSON.stringify({ token: 'v1.a.b', exp: REAL + DAY, sub: 'u1', user: { name: 'T' } }));
    mem.setItem = () => {
      throw new DOMException('quota', 'QuotaExceededError');
    };
    const m = await load();
    expect(m.storage.storage).toBe(mem);
    expect(m.PREF_SESSION).toBe('nirvana:session');
    expect(m.STORAGE_KEY).toBe('nirvana:v1:kv');
    expect(m.auth.loadSession()?.sub).toBe('u1');
    const store = new m.Store(m.storage.storage);
    const errors: unknown[] = [];
    store.onError = (e) => void errors.push(e);
    store.load();
    expect(store.get('i:d01')).toEqual({ t: 'saved earlier' });
    store.set('i:d01', { t: 'changed' });
    expect(store.flush()).toBe(false);
    expect(store.pendingSave).toBe(true);
    expect(errors).toHaveLength(1);
  });

  it('storage that cannot be used at all (blocked) leaves the app in memory', async () => {
    vi.stubGlobal('localStorage', {
      getItem() {
        throw new DOMException('blocked', 'SecurityError');
      },
    });
    const m = await load();
    expect(m.storage.storage).toBeNull();
  });
});

describe('a device clock far behind', () => {
  it('loading never drops saved data, and saving afterwards keeps it', async () => {
    const m = await load();
    const s = new m.Store(mem);
    s.load();
    m.model.seedDefaults(s);
    m.model.toggleCheck(s, m.model.buildModel(s, m.DICTS.en), TODAY, 'd01', true, TODAY);
    m.model.addItem(s, m.model.buildModel(s, m.DICTS.en), 'my own habit', TODAY);
    s.flush();

    vi.setSystemTime(Date.UTC(2000, 0, 1)); // the clock is not set yet after the battery ran out
    const t = new m.Store(mem);
    t.load();
    m.model.seedDefaults(t);
    expect(m.model.buildModel(t, m.DICTS.en).items.map((i) => i.text)).toContain('my own habit');
    vi.advanceTimersByTime(250);
    t.set('c:2026-12-05:d02', 1); // any change, then a save
    t.flush();

    vi.setSystemTime(REAL);
    const u = new m.Store(mem);
    u.load();
    expect(m.model.buildModel(u, m.DICTS.en).items.map((i) => i.text)).toContain('my own habit');
    expect(u.get(`c:${TODAY}:d01`)).toBe(1);
  });
});

describe('two tabs', () => {
  it('changes still waiting to be uploaded in one tab stay pending when the other tab saves', async () => {
    const m = await load();
    const a = new m.Store(mem);
    a.load();
    a.applyRemote([
      ['i:ab', { t: 'synced item' }, REAL - 5000],
      ['c:2026-12-05:ab', 1, REAL - 5000],
    ]); // synced earlier: not pending
    a.flush();
    const b = new m.Store(mem);
    b.load();
    a.markAllDirty(); // e.g. "delete cloud data" in tab A
    a.flush();
    b.mergeFromStorage(); // tab B hears about it
    vi.advanceTimersByTime(10);
    b.set(`c:${TODAY}:ab`, 1);
    b.flush();
    const c = new m.Store(mem);
    c.load(); // after a reload
    expect(c.dirtyChanges().map(([k]) => k)).toEqual(expect.arrayContaining(['i:ab', 'c:2026-12-05:ab', `c:${TODAY}:ab`]));
  });
});

describe('sync state saved by an older version of the app', () => {
  it('has no epoch: what this device synced to a deleted copy is sent to the re-created one', async () => {
    const m = await load();
    const { env } = server(m);
    const gen = (await m.db.upsertUser(env.DB, 'u1', 'tag:u1', Date.now()))!;
    const token = await m.session.signSession(m.session.newClaims('u1', gen, Date.now()), SECRET);
    const { owner } = env.DB.raw.prepare('SELECT owner FROM users WHERE sub = ?').get('u1') as { owner: string };
    // the re-created copy is already at rev 3, the old cursor of this device was at 500
    for (let i = 0; i < 3; i++) await m.db.push(env.DB, { sub: 'u1', gen, owner }, { rows: [[`c:2026-12-0${i + 1}:d01`, '1', Date.now()]], reads: 0 }, Date.now());
    mem.setItem(m.PREF_SYNC, JSON.stringify({ sub: 'u1', cursor: [500, 'o'], lastSync: Date.now() - DAY }));
    // synced to the deleted copy long ago, so not pending any more
    mem.setItem(m.STORAGE_KEY, JSON.stringify({ v: 1, e: [['i:d01', { t: 'mine' }, Date.now() - 10 * DAY, 0]] }));
    const store = new m.Store(mem);
    store.load();
    expect(store.hasDirty()).toBe(false);
    const sess = { token, exp: Date.now() + 30 * DAY, sub: 'u1', user: { name: 'T' } };
    const engine = new m.SyncEngine(store, { getSession: () => sess, onSession: () => {}, onUnauthorized: () => {} });
    engine.start(sess);
    await engine.syncNow();
    expect(env.DB.raw.prepare('SELECT v FROM kv WHERE k = ?').get('i:d01')).toEqual({ v: '{"t":"mine"}' });
    expect(store.get('c:2026-12-01:d01')).toBe(1);
    expect(store.hasDirty()).toBe(false);
  });

  it('has no epoch: the next sync pulls everything once, so rows of a re-created account are not skipped', async () => {
    const m = await load();
    const { env } = server(m);
    const gen = (await m.db.upsertUser(env.DB, 'u1', 'tag:u1', Date.now()))!;
    const token = await m.session.signSession(m.session.newClaims('u1', gen, Date.now()), SECRET);
    // the account (re-created) has early rows; this device's old cursor is past them
    const { owner } = env.DB.raw.prepare('SELECT owner FROM users WHERE sub = ?').get('u1') as { owner: string };
    for (let i = 0; i < 8; i++) await m.db.push(env.DB, { sub: 'u1', gen, owner }, { rows: [[`c:2026-12-0${(i % 5) + 1}:d0${i + 1}`, '1', Date.now()]], reads: 0 }, Date.now());
    mem.setItem(m.PREF_SYNC, JSON.stringify({ sub: 'u1', cursor: [5, 'c:2026-12-05:d05'], lastSync: Date.now() - DAY }));
    const store = new m.Store(mem);
    store.load();
    const sess = { token, exp: Date.now() + 30 * DAY, sub: 'u1', user: { name: 'T' } };
    const engine = new m.SyncEngine(store, { getSession: () => sess, onSession: () => {}, onUnauthorized: () => {} });
    engine.start(sess);
    await engine.syncNow();
    expect(store.get('c:2026-12-01:d01')).toBe(1); // written at rev 1
    expect(JSON.parse(mem.getItem(m.PREF_SYNC)!)).toMatchObject({ sub: 'u1', epoch: expect.any(Number) });
  });
});

describe('signing out', () => {
  it('a sign-out the server did not get (offline, rate limited) is sent again until it gets through', async () => {
    const m = await load();
    const { env, state, syncWith } = server(m);
    const gen = (await m.db.upsertUser(env.DB, 'u1', 'tag:u1', Date.now()))!;
    const token = await m.session.signSession(m.session.newClaims('u1', gen, Date.now()), SECRET);
    const exp = Date.now() + 30 * DAY;

    state.refuse = 'offline';
    expect(await m.auth.revokeSession(token, exp)).toBe(false);
    state.refuse = 'rate_limited';
    await m.auth.retryRevocations();
    expect(JSON.parse(mem.getItem(m.PREF_REVOKE)!)).toEqual([{ token, exp }]); // a 429 is not taken for a sign-out
    expect((await syncWith(token)).status).toBe(200);

    state.refuse = null;
    await m.auth.retryRevocations();
    expect(mem.getItem(m.PREF_REVOKE)).toBeNull();
    expect((await syncWith(token)).status).toBe(401);
  });

  it('forgets a sign-out once the token has expired anyway', async () => {
    const m = await load();
    const { state } = server(m);
    state.refuse = 'offline';
    expect(await m.auth.revokeSession('v1.x.y', Date.now() + 1000)).toBe(false);
    expect(JSON.parse(mem.getItem(m.PREF_REVOKE)!)).toHaveLength(1);
    vi.advanceTimersByTime(2000);
    // still unreachable: only the expiry can take it off the list, and nothing is sent for it
    const sent = vi.spyOn(globalThis, 'fetch');
    await m.auth.retryRevocations();
    expect(sent).not.toHaveBeenCalled();
    expect(mem.getItem(m.PREF_REVOKE)).toBeNull();
  });
});
