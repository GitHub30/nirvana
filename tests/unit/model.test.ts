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
import { ID_RE, MAX_ITEMS } from '../../src/lib/kv';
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

  it('ids are 15 base-32 characters, valid item ids, and sort by creation time', () => {
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) {
      const id = newId(Date.now() + i);
      expect(id).toMatch(/^[0-9a-v]{15}$/);
      expect(ID_RE.test(id)).toBe(true);
      ids.push(id);
    }
    expect(new Set(ids).size).toBe(200);
    expect([...ids].sort()).toEqual(ids);
  });

  it('adding an item never undoes a reorder made on another device', () => {
    const a = fresh();
    const b = fresh();
    moveItem(a, buildModel(a, ja), 21, 0); // A: d22 to the top
    vi.advanceTimersByTime(5);
    const id = addItem(b, buildModel(b, ja), 'from B', TODAY)!; // B adds a bit later
    for (const [from, to] of [[a, b], [b, a]] as const) to.applyRemote(from.exportAll());
    for (const s of [a, b]) {
      const ids = buildModel(s, ja).items.map((i) => i.id);
      expect(ids[0]).toBe('d22');
      expect(ids.at(-1)).toBe(id);
    }
    expect(b.get('o')).toEqual(a.get('o'));
  });

  it('items that are not in the order come last, oldest first', () => {
    const s = fresh();
    const later = addItem(s, buildModel(s, ja), 'later', TODAY)!;
    s.applyRemote([['i:' + newId(Date.now() - 60_000), { t: 'earlier on another device' }, Date.now() + 1]]);
    const texts = buildModel(s, ja).items.map((i) => i.text);
    expect(texts.slice(-2)).toEqual(['earlier on another device', 'later']);
    expect(later).toBe(buildModel(s, ja).items.at(-1)!.id);
  });
});

describe('day totals', () => {
  it('re-ticking a past day keeps the total it recorded', () => {
    const s = fresh();
    const D = '2026-12-01';
    for (let i = 0; i < 11; i++) toggleCheck(s, buildModel(s, ja), D, DEFAULT_IDS[i]!, true, TODAY);
    expect(dayStat(buildModel(s, ja), D, TODAY)).toEqual({ done: 11, total: 22, rate: 0.5 });
    for (let i = 11; i < 22; i++) deleteItem(s, buildModel(s, ja), DEFAULT_IDS[i]!, TODAY);
    for (let i = 0; i < 8; i++) addItem(s, buildModel(s, ja), `new ${i}`, TODAY);
    toggleCheck(s, buildModel(s, ja), D, 'd01', false, TODAY);
    toggleCheck(s, buildModel(s, ja), D, 'd01', true, TODAY);
    expect(s.get(`n:${D}`)).toBe(22);
    expect(dayStat(buildModel(s, ja), D, TODAY)).toEqual({ done: 11, total: 22, rate: 0.5 });
  });

  it('a past day without a record takes the current number of items', () => {
    const s = fresh();
    addItem(s, buildModel(s, ja), 'extra', TODAY);
    toggleCheck(s, buildModel(s, ja), '2026-11-30', 'd01', true, TODAY);
    expect(s.get('n:2026-11-30')).toBe(23);
  });

  it('deleting an item checked today takes its check off today, and undo puts it back', () => {
    const s = fresh();
    toggleCheck(s, buildModel(s, ja), TODAY, 'd01', true, TODAY);
    toggleCheck(s, buildModel(s, ja), TODAY, 'd02', true, TODAY);
    const undo = deleteItem(s, buildModel(s, ja), 'd01', TODAY)!;
    let m = buildModel(s, ja);
    expect(dayStat(m, TODAY, TODAY)).toEqual({ done: 1, total: 21, rate: 1 / 21 });
    // seen tomorrow, the day still says 1 of 21
    expect(dayStat(m, TODAY, '2026-12-07')).toEqual({ done: 1, total: 21, rate: 1 / 21 });
    undoDelete(s, m, undo, TODAY);
    m = buildModel(s, ja);
    expect(m.items[0]!.id).toBe('d01');
    expect(dayStat(m, TODAY, TODAY)).toEqual({ done: 2, total: 22, rate: 2 / 22 });
  });

  it('a late undo puts the item back between its old neighbours when other items were moved to the top', () => {
    const ids = (s: Store) => buildModel(s, ja).items.map((i) => i.id);
    const last = (s: Store) => buildModel(s, ja).items.length - 1;
    let s = fresh();
    let undo = deleteItem(s, buildModel(s, ja), 'd02', TODAY)!;
    moveItem(s, buildModel(s, ja), last(s), 0); // d22 to the top
    expect(undoDelete(s, buildModel(s, ja), undo, TODAY)).toBe('restored');
    expect(ids(s).slice(0, 4)).toEqual(['d22', 'd01', 'd02', 'd03']);

    s = fresh();
    undo = deleteItem(s, buildModel(s, ja), 'd03', TODAY)!;
    moveItem(s, buildModel(s, ja), last(s), 0); // d22, then d21 to the top
    moveItem(s, buildModel(s, ja), last(s), 0);
    expect(undoDelete(s, buildModel(s, ja), undo, TODAY)).toBe('restored');
    expect(ids(s).slice(0, 5)).toEqual(['d21', 'd22', 'd01', 'd02', 'd03']);
  });

  it('a late undo keeps what changed since: moves, other undos, and an item restored elsewhere', () => {
    const ids = (s: Store) => buildModel(s, ja).items.map((i) => i.id);
    // moved after the deletion: the move stays, the item goes back to the top
    let s = fresh();
    const first = deleteItem(s, buildModel(s, ja), 'd01', TODAY)!;
    moveItem(s, buildModel(s, ja), 0, 1);
    expect(ids(s).slice(0, 3)).toEqual(['d03', 'd02', 'd04']);
    expect(undoDelete(s, buildModel(s, ja), first, TODAY)).toBe('restored');
    expect(ids(s).slice(0, 4)).toEqual(['d01', 'd03', 'd02', 'd04']);

    // from the middle, then its neighbour moved away: back between the items it was between
    s = fresh();
    const mid = deleteItem(s, buildModel(s, ja), 'd05', TODAY)!;
    moveItem(s, buildModel(s, ja), 3, 20);
    expect(undoDelete(s, buildModel(s, ja), mid, TODAY)).toBe('restored');
    expect(ids(s).slice(0, 5)).toEqual(['d01', 'd02', 'd03', 'd05', 'd06']);
    expect(ids(s).at(-1)).toBe('d04');

    // two deletions undone in either order
    for (const oldestFirst of [true, false]) {
      s = fresh();
      const a = deleteItem(s, buildModel(s, ja), 'd01', TODAY)!;
      const b = deleteItem(s, buildModel(s, ja), 'd02', TODAY)!;
      for (const u of oldestFirst ? [a, b] : [b, a]) expect(undoDelete(s, buildModel(s, ja), u, TODAY)).toBe('restored');
      expect(ids(s)).toEqual(DEFAULT_IDS);
    }

    // restored and renamed on another device meanwhile: the old undo changes nothing
    s = fresh();
    const gone = deleteItem(s, buildModel(s, ja), 'd01', TODAY)!;
    s.applyRemote([['i:d01', { t: 'renamed on the phone' }, Date.now() + 1000]]);
    const before = s.version;
    expect(undoDelete(s, buildModel(s, ja), gone, TODAY)).toBe('present');
    expect(s.version).toBe(before);
    expect(buildModel(s, ja).items[0]).toEqual({ id: 'd01', text: 'renamed on the phone' });

    // items added after the deletion stay where they are
    s = fresh();
    const last = deleteItem(s, buildModel(s, ja), 'd22', TODAY)!;
    const added = addItem(s, buildModel(s, ja), 'new habit', TODAY)!;
    undoDelete(s, buildModel(s, ja), last, TODAY);
    expect(ids(s).slice(-2)).toEqual(['d22', added]);
  });

  it('undo does not grow the list past the maximum', () => {
    const s = fresh();
    const undo = deleteItem(s, buildModel(s, ja), 'd01', TODAY)!;
    for (let i = buildModel(s, ja).items.length; i < MAX_ITEMS; i++) addItem(s, buildModel(s, ja), `item ${i}`, TODAY);
    expect(buildModel(s, ja).items).toHaveLength(MAX_ITEMS);
    const before = s.version;
    expect(undoDelete(s, buildModel(s, ja), undo, TODAY)).toBe('full');
    expect(s.version).toBe(before);
  });

  it('undo on a later day does not tick the item on the new day', () => {
    const s = fresh();
    toggleCheck(s, buildModel(s, ja), TODAY, 'd01', true, TODAY);
    const undo = deleteItem(s, buildModel(s, ja), 'd01', TODAY)!;
    undoDelete(s, buildModel(s, ja), undo, '2026-12-07');
    expect(s.get('c:2026-12-07:d01')).toBeUndefined();
    expect(buildModel(s, ja).items[0]!.id).toBe('d01');
  });
});

describe('stats', () => {
  it('tracks today, past days, streaks and averages', () => {
    const s = fresh();
    let m = buildModel(s, ja);
    expect(dayStat(m, TODAY, TODAY)).toBeNull();

    // three days in a row, then a gap
    for (const [date, n] of [['2026-12-01', 2], ['2026-12-03', 11], ['2026-12-04', 22], ['2026-12-05', 1]] as const) {
      for (let i = 0; i < n; i++) toggleCheck(s, buildModel(s, ja), date, DEFAULT_IDS[i]!, true, TODAY);
    }
    m = buildModel(s, ja);
    expect(dayStat(m, '2026-12-03', TODAY)).toEqual({ done: 11, total: 22, rate: 0.5 });
    expect(dayStat(m, '2026-12-02', TODAY)).toBeNull();
    expect(currentStreak(m, TODAY)).toBe(3); // today empty → counts up to yesterday
    toggleCheck(s, m, TODAY, 'd01', true, TODAY);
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
    toggleCheck(s, buildModel(s, ja), TODAY, 'd01', true, TODAY);
    toggleCheck(s, buildModel(s, ja), TODAY, 'd01', false, TODAY);
    const m = buildModel(s, ja);
    expect(dayStat(m, TODAY, TODAY)).toEqual({ done: 0, total: 22, rate: 0 });
    expect(currentStreak(m, TODAY)).toBe(0);
  });
});
