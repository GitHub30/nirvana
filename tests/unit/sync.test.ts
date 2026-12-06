import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DICTS } from '../../src/i18n';
import type { Session } from '../../src/lib/auth';
import { API_BASE } from '../../src/lib/config';
import { addItem, buildModel, DEFAULT_IDS, deleteItem, editItem, moveItem, seedDefaults, toggleCheck } from '../../src/lib/model';
import { Store } from '../../src/lib/store';
import { SyncEngine } from '../../src/lib/sync';
import { upsertUser } from '../../worker/src/db';
import { handle } from '../../worker/src/index';
import { newClaims, signSession } from '../../worker/src/session';
import type { Env } from '../../worker/src/types';
import { createTestD1 } from '../../worker/test/d1';

/**
 * Client SyncEngine ⇄ real Worker code (in-process, SQLite via node:sqlite):
 * several "devices" of one account must always converge to the same state.
 */

const SECRET = 's'.repeat(40);
const TODAY = '2026-12-06';
let env: Env & { DB: ReturnType<typeof createTestD1> };
let requests = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  env = { DB: createTestD1(), SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: 'unused', ALLOWED_ORIGINS: '' };
  requests = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(API_BASE)) throw new Error(`unexpected fetch ${url}`);
    requests++;
    return handle(new Request(url, init), env);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

interface Device {
  store: Store;
  engine: SyncEngine;
  unauthorized: number;
  sync(): Promise<void>;
  model(): ReturnType<typeof buildModel>;
}

async function device(sub = 'user-1'): Promise<Device> {
  const gen = (await upsertUser(env.DB, sub, `tag:${sub}`, 1))!;
  const session: Session = { token: await signSession(newClaims(sub, gen), SECRET), exp: Date.now() + 86_400_000, sub, user: { name: 'T' } };
  const store = new Store(null);
  seedDefaults(store);
  let current: Session | null = session;
  const d: Device = {
    store,
    unauthorized: 0,
    engine: new SyncEngine(store, {
      getSession: () => current,
      onSession: (s) => (current = s),
      onUnauthorized: () => {
        d.unauthorized++;
        current = null;
      },
    }),
    async sync() {
      await d.engine.syncNow();
    },
    model: () => buildModel(store, DICTS.ja),
  };
  d.engine.start(session);
  await d.engine.syncNow();
  return d;
}

/** The full state of a device: key → [value, timestamp]. */
function snapshot(store: Store): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v, u] of [...store.exportAll()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) out[k] = [v, u];
  return out;
}

describe('sync between devices', () => {
  it('propagates checks and edits', async () => {
    const a = await device();
    const b = await device();
    toggleCheck(a.store, a.model(), TODAY, 'd01', true, TODAY);
    editItem(a.store, a.model(), 'd02', '思いやりを持つ');
    await a.sync();
    expect(a.store.hasDirty()).toBe(false);
    await b.sync();
    expect(b.model().checked.get(TODAY)).toEqual(new Set(['d01']));
    expect(b.model().items[1]!.text).toBe('思いやりを持つ');
    expect(a.engine.state.status).toBe('idle');
  });

  it('keeps items added concurrently on two devices', async () => {
    const a = await device();
    const b = await device();
    const x = addItem(a.store, a.model(), 'from A', TODAY)!;
    const y = addItem(b.store, b.model(), 'from B', TODAY)!;
    await a.sync();
    await b.sync();
    await a.sync();
    for (const d of [a, b]) {
      const ids = d.model().items.map((i) => i.id);
      expect(ids).toContain(x);
      expect(ids).toContain(y);
    }
    expect(snapshot(a.store)).toEqual(snapshot(b.store));
  });

  it('pushes and pulls more than one request’s worth of changes', async () => {
    const a = await device();
    // 120 days × 22 items = 2640 dirty checks (> 1000 per request)
    for (let i = 0; i < 120; i++) {
      const date = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
      for (const id of DEFAULT_IDS) toggleCheck(a.store, a.model(), date, id, true, TODAY);
    }
    requests = 0;
    await a.sync();
    expect(a.store.hasDirty()).toBe(false);
    expect(requests).toBeGreaterThanOrEqual(3);
    const b = await device();
    expect(snapshot(b.store)).toEqual(snapshot(a.store));
  });

  it('a device whose session was revoked stops and reports it', async () => {
    const a = await device();
    env.DB.raw.prepare('UPDATE users SET gen = gen + 1').run();
    toggleCheck(a.store, a.model(), TODAY, 'd01', true, TODAY);
    await a.sync();
    expect(a.unauthorized).toBe(1);
    expect(a.store.hasDirty()).toBe(true); // nothing lost: it is pushed after signing in again
  });

  it('converges after random concurrent edits on three devices', async () => {
    const devices = [await device(), await device(), await device()];
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    for (let step = 0; step < 400; step++) {
      const d = devices[rand(devices.length)]!;
      const m = d.model();
      const op = rand(7);
      const date = `2026-12-0${1 + rand(6)}`;
      const item = m.items[rand(Math.max(m.items.length, 1))];
      if (op === 0) addItem(d.store, m, `item ${step}`, TODAY);
      else if (op === 1 && item) editItem(d.store, m, item.id, `edit ${step}`);
      else if (op === 2 && item && m.items.length > 3) deleteItem(d.store, m, item.id, TODAY);
      else if (op === 3 && m.items.length > 1) moveItem(d.store, m, rand(m.items.length), rand(m.items.length));
      else if (item) toggleCheck(d.store, m, date, item.id, rand(2) === 1, TODAY);
      if (rand(4) === 0) await devices[rand(devices.length)]!.sync();
      if (rand(10) === 0) await vi.advanceTimersByTimeAsync(1); // let clocks move on now and then
    }
    for (let round = 0; round < 2; round++) for (const d of devices) await d.sync();
    const [first, ...rest] = devices.map((d) => snapshot(d.store));
    for (const s of rest) expect(s).toEqual(first);
    const models = devices.map((d) => d.model().items.map((i) => i.id));
    for (const m of models) expect(m).toEqual(models[0]);
  });
});
