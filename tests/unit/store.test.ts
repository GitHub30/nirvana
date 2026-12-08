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

  it('an entry pushed and marked clean stays clean: its own earlier save is not merged back', () => {
    const storage = new MemoryStorage();
    const s = new Store(storage);
    s.load();
    s.set('c:2026-12-06:d01', 1);
    vi.advanceTimersByTime(250); // saved with its pending flag, as in the app
    s.markClean(s.dirtyChanges());
    s.flush();
    expect(s.hasDirty()).toBe(false);
    const after = new Store(storage);
    after.load();
    expect(after.hasDirty()).toBe(false);
  });

  it('what another tab still has to push stays pending, also after this tab saves', () => {
    const storage = new MemoryStorage();
    const a = new Store(storage);
    const b = new Store(storage);
    a.load();
    b.load();
    a.applyRemote([['i:ab', { t: 'synced' }, T0 - 5000]]);
    a.flush();
    b.mergeFromStorage();
    a.markAllDirty(); // e.g. "delete cloud data" in tab A, which then closes
    a.flush();
    vi.advanceTimersByTime(5);
    b.set('c:2026-12-06:ab', 1);
    b.flush(); // merges A's save first
    const c = new Store(storage);
    c.load();
    expect(c.dirtyChanges().map(([k]) => k).sort()).toEqual(['c:2026-12-06:ab', 'i:ab']);
  });

  it('re-stamping future-dated entries sticks: in memory, on disk and after a reload', () => {
    const storage = new MemoryStorage();
    const s = new Store(storage);
    s.load();
    const future = T0 + 30 * 86_400_000;
    s.applyRemote([['i:x', { t: 'from a backup' }, future]], { markDirty: true });
    vi.advanceTimersByTime(250); // the future stamp is on disk
    // another tab saved the same old copy meanwhile
    const other = new Store(storage);
    other.load();
    other.set('c:2026-12-06:d01', 1);
    other.flush();
    expect([...s.rebaseFuture(T0 + 86_400_000, T0)]).toEqual(['i:x']);
    s.flush();
    const stampOf = (st: Store) => st.exportAll().find(([k]) => k === 'i:x')?.[2];
    expect(stampOf(s)).toBe(T0);
    const reloaded = new Store(storage);
    reloaded.load();
    expect(stampOf(reloaded)).toBe(T0);
    expect(reloaded.get('c:2026-12-06:d01')).toBe(1);
    expect(reloaded.dirtyChanges().map(([k]) => k)).toContain('i:x');
  });

  it('reports a save that failed, and keeps trying until one succeeds', () => {
    class Full extends MemoryStorage {
      full = true;
      override setItem(key: string, value: string): void {
        if (this.full && key === STORAGE_KEY) throw new DOMException('quota', 'QuotaExceededError');
        super.setItem(key, value);
      }
    }
    const storage = new Full();
    const s = new Store(storage);
    const errors: unknown[] = [];
    s.onError = (e) => void errors.push(e);
    s.load();
    s.set('n:2026-12-06', 3);
    expect(s.flush()).toBe(false);
    expect(errors).toHaveLength(1);
    expect(s.pendingSave).toBe(true); // not forgotten: the next save writes it
    storage.full = false;
    expect(s.flush()).toBe(true);
    expect(s.pendingSave).toBe(false);
    const after = new Store(storage);
    after.load();
    expect(after.get('n:2026-12-06')).toBe(3);
  });

  it('reports a save that keeps failing again only when a new edit of this device cannot be saved', () => {
    class Full extends MemoryStorage {
      full = true;
      override setItem(key: string, value: string): void {
        if (this.full && key === STORAGE_KEY) throw new DOMException('quota', 'QuotaExceededError');
        super.setItem(key, value);
      }
    }
    const storage = new Full();
    const s = new Store(storage);
    const errors: unknown[] = [];
    s.onError = (e) => void errors.push(e);
    s.load();
    s.applyRemote([['c:2026-12-05:d01', 1, 1000]]);
    expect(s.flush()).toBe(false);
    expect(errors).toHaveLength(1); // saving started to fail
    // retried by every sync while nothing changes here, or with data pulled from the server
    expect(s.flush()).toBe(false);
    s.applyRemote([['c:2026-12-05:d02', 1, 1000]]);
    s.markAllDirty();
    expect(s.flush()).toBe(false);
    expect(errors).toHaveLength(1);
    // an edit of this device, or an import, that cannot be saved
    s.set('n:2026-12-06', 3);
    expect(s.flush()).toBe(false);
    expect(errors).toHaveLength(2);
    s.applyRemote([['i:x', { t: 'imported' }, 1000]], { markDirty: true });
    expect(s.flush()).toBe(false);
    expect(errors).toHaveLength(3);
    // once a save succeeds, the next failure is reported again
    storage.full = false;
    expect(s.flush()).toBe(true);
    storage.full = true;
    s.applyRemote([['c:2026-12-05:d03', 1, 1000]]);
    expect(s.flush()).toBe(false);
    expect(errors).toHaveLength(4);
  });

  it('a failure the app did not show (it shows one a minute) is reported again at the next failure', () => {
    class Full extends MemoryStorage {
      override setItem(key: string, value: string): void {
        if (key === STORAGE_KEY) throw new DOMException('quota', 'QuotaExceededError');
        super.setItem(key, value);
      }
    }
    const s = new Store(new Full());
    const shown: boolean[] = [];
    let show = true;
    s.onError = () => {
      shown.push(show);
      return show;
    };
    s.load();
    s.set('n:2026-12-06', 3);
    expect(s.flush()).toBe(false);
    // a new edit within the minute: reported, but not shown
    show = false;
    s.set('n:2026-12-06', 4);
    expect(s.flush()).toBe(false);
    // the minute is over: the next retry reports it again, and it is shown
    show = true;
    expect(s.flush()).toBe(false);
    expect(s.flush()).toBe(false);
    expect(shown).toEqual([true, false, true]);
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
