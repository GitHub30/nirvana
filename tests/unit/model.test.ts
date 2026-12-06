import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DICTS } from '../../src/i18n';
import {
  addItem,
  averageRate,
  bestStreak,
  buildModel,
  currentStreak,
  dayStat,
  DEFAULT_IDS,
  deleteItem,
  editItem,
  itemStats,
  moveItem,
  newId,
  resetItems,
  seedDefaults,
  splitTitle,
  toggleCheck,
  undoDelete,
} from '../../src/lib/model';
import { ID_RE } from '../../src/lib/kv';
import { Store } from '../../src/lib/store';

const ja = DICTS.ja;
const TODAY = '2026-12-06';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 6, 9, 0, 0));
});
afterEach(() => vi.useRealTimers());

function fresh(): Store {
  const s = new Store(null);
  seedDefaults(s);
  return s;
}

describe('defaults', () => {
  it('seeds the 22 initial items in order, translated', () => {
    const m = buildModel(fresh(), ja);
    expect(m.items).toHaveLength(22);
    expect(m.items[0]).toEqual({ id: 'd01', text: '正見: 物事を偏見なくありのままに正しく見る', def: 'd01' });
    expect(m.items[8]!.text).toBe('仕事をサボらない');
    expect(m.items[21]!.text).toBe('完璧を目指さない');
    expect(buildModel(fresh(), DICTS.en).items[0]!.text).toMatch(/^Right View: /);
  });

  it('every language translates every default', () => {
    for (const dict of Object.values(DICTS)) {
      for (const id of DEFAULT_IDS) expect(dict.defaults[id], id).toBeTruthy();
    }
  });

  it('does not re-seed when an order exists', () => {
    const s = new Store(null);
    s.set('o', []);
    seedDefaults(s);
    expect(buildModel(s, ja).items).toEqual([]);
  });
});

describe('splitTitle', () => {
  it('splits "title: description" (ASCII and full-width colons)', () => {
    expect(splitTitle('正見: 物事を見る')).toEqual({ title: '正見', desc: '物事を見る' });
    expect(splitTitle('正見：物事を見る')).toEqual({ title: '正見', desc: '物事を見る' });
    expect(splitTitle('瞑想をする')).toEqual({ desc: '瞑想をする' });
    expect(splitTitle('a: ')).toEqual({ desc: 'a: ' });
    expect(splitTitle('x'.repeat(30) + ': y')).toEqual({ desc: 'x'.repeat(30) + ': y' });
  });
});

describe('editing', () => {
  it('adds, edits, moves, deletes and undoes', () => {
    const s = fresh();
    let m = buildModel(s, ja);
    const id = addItem(s, m, '  早起き   する ', TODAY)!;
    expect(ID_RE.test(id)).toBe(true);
    m = buildModel(s, ja);
    expect(m.items.at(-1)).toEqual({ id, text: '早起き する' });

    expect(editItem(s, m, id, '6時に起きる')).toBe(true);
    expect(editItem(s, m, id, '   ')).toBe(false);
    m = buildModel(s, ja);
    expect(moveItem(s, m, m.items.length - 1, 0)).toBe(true);
    m = buildModel(s, ja);
    expect(m.items[0]).toEqual({ id, text: '6時に起きる' });

    const undo = deleteItem(s, m, id, TODAY)!;
    m = buildModel(s, ja);
    expect(m.items.find((i) => i.id === id)).toBeUndefined();
    undoDelete(s, m, undo, TODAY);
    m = buildModel(s, ja);
    expect(m.items[0]!.id).toBe(id);
  });

  it('edits of a default item replace the translated text', () => {
    const s = fresh();
    editItem(s, buildModel(s, ja), 'd09', '仕事に集中する');
    expect(buildModel(s, DICTS.en).items[8]).toEqual({ id: 'd09', text: '仕事に集中する' });
  });

  it('resets to the defaults', () => {
    const s = fresh();
    addItem(s, buildModel(s, ja), 'extra', TODAY);
    deleteItem(s, buildModel(s, ja), 'd03', TODAY);
    resetItems(s, buildModel(s, ja), TODAY);
    expect(buildModel(s, ja).items.map((i) => i.id)).toEqual(DEFAULT_IDS);
  });

  it('keeps items that another device added but that are missing from the order', () => {
    const s = fresh();
    s.applyRemote([['i:remote1', { t: 'from phone' }, Date.now() + 5]]);
    expect(buildModel(s, ja).items.at(-1)).toEqual({ id: 'remote1', text: 'from phone' });
  });

  it('hides deleted items even if a stale order still lists them', () => {
    const s = fresh();
    s.applyRemote([['i:d05', null, Date.now() + 5]]);
    expect(buildModel(s, ja).items.map((i) => i.id)).not.toContain('d05');
  });

  it('ids are 10 base-32 characters and valid item ids', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const id = newId();
      expect(id).toMatch(/^[0-9a-v]{10}$/);
      expect(ID_RE.test(id)).toBe(true);
      ids.add(id);
    }
    expect(ids.size).toBe(200);
  });
});

describe('stats', () => {
  it('tracks today, past days, streaks and averages', () => {
    const s = fresh();
    let m = buildModel(s, ja);
    expect(dayStat(m, TODAY, TODAY)).toBeNull();

    // three days in a row, then a gap
    for (const [date, n] of [['2026-12-01', 2], ['2026-12-03', 11], ['2026-12-04', 22], ['2026-12-05', 1]] as const) {
      for (let i = 0; i < n; i++) toggleCheck(s, buildModel(s, ja), date, DEFAULT_IDS[i]!, true);
    }
    m = buildModel(s, ja);
    expect(dayStat(m, '2026-12-03', TODAY)).toEqual({ done: 11, total: 22, rate: 0.5 });
    expect(dayStat(m, '2026-12-02', TODAY)).toBeNull();
    expect(currentStreak(m, TODAY)).toBe(3); // today empty → counts up to yesterday
    toggleCheck(s, m, TODAY, 'd01', true);
    m = buildModel(s, ja);
    expect(currentStreak(m, TODAY)).toBe(4);
    expect(bestStreak(m, TODAY)).toBe(4);
    expect(averageRate(m, TODAY, 7)).toBeCloseTo((2 / 22 + 11 / 22 + 1 + 1 / 22 + 1 / 22) / 5);

    const { basis, stats } = itemStats(m, TODAY, 30);
    expect(basis).toBe(5);
    expect(stats[0]).toMatchObject({ done: 5, rate: 1 });
    expect(stats[21]).toMatchObject({ done: 1 });
  });

  it('unchecking everything keeps the day recorded at 0%', () => {
    const s = fresh();
    toggleCheck(s, buildModel(s, ja), TODAY, 'd01', true);
    toggleCheck(s, buildModel(s, ja), TODAY, 'd01', false);
    const m = buildModel(s, ja);
    expect(dayStat(m, TODAY, TODAY)).toEqual({ done: 0, total: 22, rate: 0 });
    expect(currentStreak(m, TODAY)).toBe(0);
  });
});
