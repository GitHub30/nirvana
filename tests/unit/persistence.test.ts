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
  const [{ Store, STORAGE_KEY }, { SyncEngine }, model, { DICTS }, { API_BASE, PREF_SYNC, PREF_REVOKE }, db, worker, session, d1, auth] = await Promise.all([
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
  ]);
  return { Store, STORAGE_KEY, SyncEngine, model, DICTS, API_BASE, PREF_SYNC, PREF_REVOKE, db, worker, session, d1, auth };
}

const SECRET = 's'.repeat(40);

/** The Worker in-process; `refuse` makes the next requests fail the way a network or the server can. */
function server(m: Awaited<ReturnType<typeof load>>) {
  const env = { DB: m.d1.createTestD1(), SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: 'x', ALLOWED_ORIGINS: '' } as Parameters<typeof m.worker.handle>[1] & {
    DB: ReturnType<typeof m.d1.createTestD1>;
  };
  const state = { refuse: null as null | 'offline' | 'rate_limited' };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(m.API_BASE)) throw new Error(`unexpected fetch ${url}`);
    if (state.refuse === 'offline') throw new TypeError('Failed to fetch');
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
    const gen = await m.db.upsertUser(env.DB, 'u1', 'tag:u1', Date.now());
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
  it('has no epoch: the next sync pulls everything once, so rows of a re-created account are not skipped', async () => {
    const m = await load();
    const { env } = server(m);
    const gen = await m.db.upsertUser(env.DB, 'u1', 'tag:u1', Date.now());
    const token = await m.session.signSession(m.session.newClaims('u1', gen, Date.now()), SECRET);
    // the account (re-created) has early rows; this device's old cursor is past them
    for (let i = 0; i < 8; i++) await m.db.push(env.DB, 'u1', gen, { rows: [[`c:2026-12-0${(i % 5) + 1}:d0${i + 1}`, '1', Date.now()]], reads: 0 }, Date.now());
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
    const gen = await m.db.upsertUser(env.DB, 'u1', 'tag:u1', Date.now());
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
    vi.advanceTimersByTime(2000);
    state.refuse = null;
    await m.auth.retryRevocations();
    expect(mem.getItem(m.PREF_REVOKE)).toBeNull();
  });
});
