import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEY, Store } from '../../src/lib/store';
import { MemoryStorage } from './memory-storage';

const T0 = Date.UTC(2026, 11, 6, 3, 0, 0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Store', () => {
  it('marks local changes dirty with monotonic timestamps', () => {
    const s = new Store(null);
    s.set('c:2026-12-06:d01', 1);
    s.set('c:2026-12-06:d01', 0); // same millisecond
    const [[, v, u]] = s.dirtyChanges() as [[string, unknown, number]];
    expect(v).toBe(0);
    expect(u).toBe(T0 + 1);
  });

  it('never moves a key backwards even when the clock does', () => {
    const s = new Store(null);
    s.set('n:2026-12-06', 3);
    vi.setSystemTime(T0 - 60_000);
    s.set('n:2026-12-06', 4);
    expect(s.exportAll()).toEqual([['n:2026-12-06', 4, T0 + 1]]);
  });

  it('rejects invalid writes', () => {
    const s = new Store(null);
    expect(() => s.set('c:2026-12-06:d01', 2)).toThrow();
    expect(() => s.set('i:x', { t: '' })).toThrow();
  });

  it('seeds defaults without marking them dirty', () => {
    const s = new Store(null);
    s.setDefaults([['o', ['d01']], ['i:d01', { k: 'd01' }]]);
    expect(s.hasDirty()).toBe(false);
    s.setDefaults([['o', ['other']]]);
    expect(s.get('o')).toEqual(['d01']);
  });

  it('persists and reloads (debounced), dropping invalid rows', () => {
    const storage = new MemoryStorage();
    const s = new Store(storage);
    s.set('c:2026-12-06:d01', 1);
    expect(storage.getItem(STORAGE_KEY)).toBeNull();
    vi.advanceTimersByTime(250);
    const raw = JSON.parse(storage.getItem(STORAGE_KEY)!);
    raw.e.push(['c:2026-12-06:d01x', 5, 1, 0], ['bogus'], ['n:2026-12-06', 3, -5, 0]);
    storage.setItem(STORAGE_KEY, JSON.stringify(raw));
    const t = new Store(storage);
    t.load();
    expect(t.exportAll()).toEqual([['c:2026-12-06:d01', 1, T0]]);
    expect(t.hasDirty()).toBe(true);
  });

  it('survives corrupt storage', () => {
    const storage = new MemoryStorage();
    storage.setItem(STORAGE_KEY, '{not json');
    const s = new Store(storage);
    s.load();
    expect(s.size).toBe(0);
  });

  it('applies remote changes with last-writer-wins', () => {
    const s = new Store(null);
    s.set('i:ab', { t: 'local' });
    expect(s.applyRemote([['i:ab', { t: 'older' }, T0 - 1]])).toBe(0);
    expect(s.applyRemote([['i:ab', { t: 'newer' }, T0 + 5]])).toBe(1);
    expect(s.get('i:ab')).toEqual({ t: 'newer' });
    expect(s.hasDirty()).toBe(false);
    // invalid remote rows are ignored
    expect(s.applyRemote([['i:ab', { t: 'x', y: 1 }, T0 + 9], ['zz', 1, T0], 'junk' as never])).toBe(0);
  });

  it('only cleans entries that did not change while a push was in flight', () => {
    const s = new Store(null);
    s.set('c:2026-12-06:d01', 1);
    s.set('c:2026-12-06:d02', 1);
    const sent = s.dirtyChanges();
    vi.advanceTimersByTime(10);
    s.set('c:2026-12-06:d02', 0); // edited during the request
    s.markClean(sent);
    expect(s.dirtyChanges().map((c) => c[0])).toEqual(['c:2026-12-06:d02']);
  });

  it('merges another tab’s writes instead of overwriting them', () => {
    const storage = new MemoryStorage();
    const a = new Store(storage);
    const b = new Store(storage);
    a.set('c:2026-12-06:d01', 1);
    a.flush();
    b.load();
    vi.advanceTimersByTime(5);
    b.set('c:2026-12-06:d02', 1);
    b.flush();
    vi.advanceTimersByTime(5);
    a.set('c:2026-12-06:d03', 1);
    a.flush(); // must not drop d02 written by the other tab
    const c = new Store(storage);
    c.load();
    expect(c.exportAll().map((e) => e[0]).sort()).toEqual(['c:2026-12-06:d01', 'c:2026-12-06:d02', 'c:2026-12-06:d03']);
    a.mergeFromStorage();
    expect(a.get('c:2026-12-06:d02')).toBe(1);
  });

  it('notifies subscribers', () => {
    const s = new Store(null);
    const fn = vi.fn();
    const off = s.subscribe(fn);
    s.set('n:2026-12-06', 1);
    off();
    s.set('n:2026-12-06', 2);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
