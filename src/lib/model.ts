import type { Dict } from '../i18n/types';
import { addDays, diffDays } from './date';
import { ID_RE, type KvValue, MAX_ITEMS, MAX_TEXT } from './kv';
import type { Store } from './store';

export interface Item {
  id: string;
  text: string;
  /** default item key (d01…) when the text is the built-in, translated default */
  def?: string;
}

export interface Model {
  items: Item[];
  /** date → ids checked (value 1) */
  checked: Map<string, Set<string>>;
  /** date → number of items that day */
  totals: Map<string, number>;
  /** dates that have any record, ascending */
  days: string[];
}

export interface DayStat {
  done: number;
  total: number;
  rate: number;
}

export const DEFAULT_IDS = Array.from({ length: 22 }, (_, i) => `d${String(i + 1).padStart(2, '0')}`);

/** Seeds the built-in default items (deterministic ids, timestamp 1, so any real edit wins on every device). */
export function seedDefaults(store: Store): void {
  if (store.has('o')) return;
  store.setDefaults([['o', DEFAULT_IDS], ...DEFAULT_IDS.map((id) => [`i:${id}`, { k: id }] as const)]);
}

function itemText(v: KvValue | undefined, dict: Dict): { text: string; def?: string } | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (typeof v.t === 'string') return { text: v.t };
  if (typeof v.k === 'string') return { text: dict.defaults[v.k] ?? v.k, def: v.k };
  return null;
}

/** Builds the derived view of the store in one pass. */
export function buildModel(store: Store, dict: Dict): Model {
  const checked = new Map<string, Set<string>>();
  const totals = new Map<string, number>();
  const extra: { id: string; u: number }[] = [];
  const itemValues = new Map<string, KvValue>();

  for (const [k, v, u] of store.entries()) {
    const t = k[0];
    if (t === 'c') {
      if (v !== 1) continue;
      const date = k.slice(2, 12);
      const id = k.slice(13);
      let set = checked.get(date);
      if (!set) checked.set(date, (set = new Set()));
      set.add(id);
    } else if (t === 'n') {
      totals.set(k.slice(2), v as number);
    } else if (t === 'i') {
      if (v !== null) {
        itemValues.set(k.slice(2), v);
        extra.push({ id: k.slice(2), u });
      }
    }
  }

  const order = store.get('o');
  const items: Item[] = [];
  const seen = new Set<string>();
  if (Array.isArray(order)) {
    for (const id of order) {
      if (typeof id !== 'string' || seen.has(id)) continue;
      const text = itemText(itemValues.get(id), dict);
      if (!text) continue;
      seen.add(id);
      items.push({ id, ...text });
    }
  }
  // Items that exist but are missing from the order (e.g. added on another device) go last.
  extra.sort((a, b) => a.u - b.u || (a.id < b.id ? -1 : 1));
  for (const { id } of extra) {
    if (seen.has(id)) continue;
    const text = itemText(itemValues.get(id), dict);
    if (!text) continue;
    seen.add(id);
    items.push({ id, ...text });
  }

  const daySet = new Set<string>([...totals.keys(), ...checked.keys()]);
  const days = [...daySet].sort();
  return { items, checked, totals, days };
}

/** Splits "Title: description" for display. */
export function splitTitle(text: string): { title?: string; desc: string } {
  const m = /^([^:：]{1,24}?)\s*[:：]\s*(\S[\s\S]*)$/.exec(text);
  if (!m) return { desc: text };
  return { title: m[1]!, desc: m[2]! };
}

export function dayStat(model: Model, date: string, today: string): DayStat | null {
  const set = model.checked.get(date);
  if (date === today) {
    const total = model.items.length;
    const done = set ? model.items.reduce((n, it) => n + (set.has(it.id) ? 1 : 0), 0) : 0;
    if (!model.totals.has(date) && !done) return null;
    return { done, total, rate: total ? done / total : 0 };
  }
  const recorded = model.totals.get(date);
  if (recorded === undefined && !set?.size) return null;
  const total = Math.max(recorded ?? model.items.length, 0);
  const done = Math.min(set?.size ?? 0, total);
  return { done, total, rate: total ? done / total : 0 };
}

/** Consecutive days (ending today, or yesterday if today is still empty) with at least one check. */
export function currentStreak(model: Model, today: string): number {
  const has = (d: string) => (dayStat(model, d, today)?.done ?? 0) > 0;
  let day = has(today) ? today : addDays(today, -1);
  let n = 0;
  while (has(day)) {
    n++;
    day = addDays(day, -1);
    if (n > 36500) break;
  }
  return n;
}

export function bestStreak(model: Model, today: string): number {
  let best = 0;
  let run = 0;
  let prev: string | null = null;
  for (const d of model.days) {
    if (d > today) break;
    const ok = (dayStat(model, d, today)?.done ?? 0) > 0;
    if (!ok) {
      run = 0;
      prev = null;
      continue;
    }
    run = prev && diffDays(prev, d) === 1 ? run + 1 : 1;
    prev = d;
    if (run > best) best = run;
  }
  return best;
}

/** Average completion over recorded days in the last `n` days (including today). */
export function averageRate(model: Model, today: string, n: number): number | null {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const s = dayStat(model, addDays(today, -i), today);
    if (!s) continue;
    sum += s.rate;
    count++;
  }
  return count ? sum / count : null;
}

export interface ItemStat {
  item: Item;
  done: number;
  rate: number;
}

export function itemStats(model: Model, today: string, n = 30): { basis: number; stats: ItemStat[] } {
  const recorded: string[] = [];
  for (let i = 0; i < n; i++) {
    const d = addDays(today, -i);
    if (dayStat(model, d, today)) recorded.push(d);
  }
  const stats = model.items.map((item) => {
    const done = recorded.reduce((c, d) => c + (model.checked.get(d)?.has(item.id) ? 1 : 0), 0);
    return { item, done, rate: recorded.length ? done / recorded.length : 0 };
  });
  return { basis: recorded.length, stats };
}

// ---------------------------------------------------------------- mutations

/** 10 random base-32 characters (50 bits), within ID_RE. */
export function newId(): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += (b & 31).toString(32);
  return s;
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function touchTodayTotal(model: Model, today: string, count: number): [string, KvValue][] {
  return model.totals.has(today) || model.checked.has(today) ? [[`n:${today}`, count]] : [];
}

export function toggleCheck(store: Store, model: Model, date: string, id: string, checked: boolean): void {
  store.setMany([
    [`c:${date}:${id}`, checked ? 1 : 0],
    [`n:${date}`, model.items.length],
  ]);
}

export function addItem(store: Store, model: Model, text: string, today: string): string | null {
  const t = normalizeText(text);
  if (!t || model.items.length >= MAX_ITEMS) return null;
  const id = newId();
  store.setMany([
    [`i:${id}`, { t }],
    ['o', [...model.items.map((i) => i.id), id]],
    ...touchTodayTotal(model, today, model.items.length + 1),
  ]);
  return id;
}

export function editItem(store: Store, model: Model, id: string, text: string): boolean {
  const t = normalizeText(text);
  const item = model.items.find((i) => i.id === id);
  if (!t || !item || t === item.text) return false;
  store.set(`i:${id}`, { t });
  return true;
}

/** What undoDelete needs to put a deleted item back. */
export interface DeletedItem {
  id: string;
  value: KvValue;
  order: string[];
}

/** Deletes an item; returns what is needed to undo. */
export function deleteItem(store: Store, model: Model, id: string, today: string): DeletedItem | null {
  const prev = store.get(`i:${id}`);
  if (prev === undefined || prev === null) return null;
  const order = model.items.map((i) => i.id);
  store.setMany([
    [`i:${id}`, null],
    ['o', order.filter((x) => x !== id)],
    ...touchTodayTotal(model, today, model.items.length - 1),
  ]);
  return { id, value: prev, order };
}

export function undoDelete(store: Store, model: Model, undo: DeletedItem, today: string): void {
  const current = model.items.map((i) => i.id);
  // Keep items added meanwhile, restore the previous position of the deleted one.
  const order = undo.order.filter((x) => x === undo.id || current.includes(x));
  for (const x of current) if (!order.includes(x)) order.push(x);
  store.setMany([
    [`i:${undo.id}`, undo.value],
    ['o', order],
    ...touchTodayTotal(model, today, model.items.length + 1),
  ]);
}

export function moveItem(store: Store, model: Model, from: number, to: number): boolean {
  const ids = model.items.map((i) => i.id);
  if (from === to || from < 0 || to < 0 || from >= ids.length || to >= ids.length) return false;
  const [moved] = ids.splice(from, 1);
  ids.splice(to, 0, moved!);
  store.set('o', ids);
  return true;
}

export function resetItems(store: Store, model: Model, today: string): void {
  const pairs: [string, KvValue][] = [];
  for (const it of model.items) if (!DEFAULT_IDS.includes(it.id)) pairs.push([`i:${it.id}`, null]);
  for (const id of DEFAULT_IDS) pairs.push([`i:${id}`, { k: id }]);
  pairs.push(['o', DEFAULT_IDS]);
  pairs.push(...touchTodayTotal(model, today, DEFAULT_IDS.length));
  store.setMany(pairs);
}

export function isItemId(id: string): boolean {
  return ID_RE.test(id);
}
