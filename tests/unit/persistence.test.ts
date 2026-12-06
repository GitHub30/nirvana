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
  const [{ Store, STORAGE_KEY }, { SyncEngine }, model, { DICTS }, { API_BASE, PREF_SYNC }, db, worker, session, d1] = await Promise.all([
    import('../../src/lib/store'),
    import('../../src/lib/sync'),
    import('../../src/lib/model'),
    import('../../src/i18n'),
    import('../../src/lib/config'),
    import('../../worker/src/db'),
    import('../../worker/src/index'),
    import('../../worker/src/session'),
    import('../../worker/test/d1'),
  ]);
  return { Store, STORAGE_KEY, SyncEngine, model, DICTS, API_BASE, PREF_SYNC, db, worker, session, d1 };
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
    const gen = await m.db.upsertUser(env.DB, 'u1', Date.now());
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
