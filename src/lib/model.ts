import type { Dict } from '../i18n/types';
import { addDays, diffDays } from './date';
import { cleanText, ID_RE, type KvValue, MAX_ITEMS } from './kv';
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
  const extra: { id: string }[] = [];
  const itemValues = new Map<string, KvValue>();

  for (const [k, v] of store.entries()) {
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
        extra.push({ id: k.slice(2) });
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
  // Items missing from the order go last, oldest first: new items are not written into `o`
  // (so adding never undoes a reorder made on another device), and ids start with their creation time.
  extra.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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

/**
 * Item ids: creation time (ms, 9 base-32 digits, so ids sort by age) + 6 random base-32 digits.
 * 15 characters of [0-9a-v], within ID_RE.
 */
export function newId(now = Date.now()): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let s = Math.max(0, Math.floor(now)).toString(32).padStart(9, '0').slice(-9);
  for (const b of bytes) s += (b & 31).toString(32);
  return s;
}

export function normalizeText(text: string): string {
  return cleanText(text);
}

function touchTodayTotal(model: Model, today: string, count: number): [string, KvValue][] {
  return model.totals.has(today) || model.checked.has(today) ? [[`n:${today}`, count]] : [];
}

/**
 * Checks or unchecks an item on a day. `n:<date>` (that day's number of items) follows the list
 * today, but a past day keeps the total it recorded; it is only filled in when the day has none.
 */
export function toggleCheck(store: Store, model: Model, date: string, id: string, checked: boolean, today: string): void {
  const pairs: [string, KvValue][] = [[`c:${date}:${id}`, checked ? 1 : 0]];
  if (date === today || !model.totals.has(date)) pairs.push([`n:${date}`, model.items.length]);
  store.setMany(pairs);
}

export function addItem(store: Store, model: Model, text: string, today: string): string | null {
  const t = normalizeText(text);
  if (!t || model.items.length >= MAX_ITEMS) return null;
  const id = newId(store.now());
  // not written into `o`: the new item shows up last on its own (see buildModel)
  store.setMany([[`i:${id}`, { t }], ...touchTodayTotal(model, today, model.items.length + 1)]);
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
  /** the order of the list when it was deleted, items deleted before it included (where `o` still has them) */
  order: string[];
  /** the day of the deletion, and whether the item was checked that day */
  day: string;
  checked: boolean;
}

/**
 * Deletes an item (a tombstone; `o` is left alone, so a reorder made elsewhere is not undone).
 * Today's check of the item is cleared too: today's total no longer counts it, and neither may
 * today's done count, also after midnight. Returns what is needed to undo.
 */
export function deleteItem(store: Store, model: Model, id: string, today: string): DeletedItem | null {
  const prev = store.get(`i:${id}`);
  if (prev === undefined || prev === null) return null;
  const checked = model.checked.get(today)?.has(id) ?? false;
  // the list as shown, with the items deleted earlier still in their places (`o` keeps them):
  // undoing those in any order then puts each back where it was
  const stored = store.get('o');
  const order = Array.isArray(stored) ? [...new Set(stored.filter((x): x is string => typeof x === 'string'))] : [];
  for (const item of model.items) if (!order.includes(item.id)) order.push(item.id);
  store.setMany([
    [`i:${id}`, null],
    ...(checked ? ([[`c:${today}:${id}`, 0]] as [string, KvValue][]) : []),
    ...touchTodayTotal(model, today, model.items.length - 1),
  ]);
  return { id, value: prev, order, day: today, checked };
}

/**
 * Puts a deleted item back where it was among the items there now: the list may have changed
 * since (items moved, added, deleted or restored, here or on another device), and those changes
 * stay. Changes nothing when the item is back already ('present') or the list is full ('full').
 */
export function undoDelete(store: Store, model: Model, undo: DeletedItem, today: string): 'restored' | 'present' | 'full' {
  const current = model.items.map((i) => i.id);
  if (current.includes(undo.id)) return 'present';
  if (current.length >= MAX_ITEMS) return 'full';
  // its place in the order the list had: next to the items that kept their order since (the longest run
  // of items still in their old order), after the last of them that was before it
  const rank = new Map(undo.order.map((x, i) => [x, i]));
  const at = rank.get(undo.id) ?? -1;
  const kept = at < 0 ? [] : keptInOrder(current.map((x) => rank.get(x)));
  const before = kept.filter((i) => rank.get(current[i]!)! < at);
  const after = kept.find((i) => rank.get(current[i]!)! > at);
  const best = before.length ? before[before.length - 1]! + 1 : after !== undefined ? after : 0;
  const order = [...current];
  order.splice(best, 0, undo.id);
  store.setMany([
    [`i:${undo.id}`, undo.value],
    ['o', order],
    ...(undo.checked && undo.day === today ? ([[`c:${today}:${undo.id}`, 1]] as [string, KvValue][]) : []),
    ...touchTodayTotal(model, today, model.items.length + 1),
  ]);
  return 'restored';
}

/** Indices of the longest run of items (with a rank) whose ranks still increase: the ones that kept their order. */
function keptInOrder(ranks: (number | undefined)[]): number[] {
  const len: number[] = [];
  const prev: number[] = [];
  let end = -1;
  for (let i = 0; i < ranks.length; i++) {
    len[i] = 0;
    prev[i] = -1;
    const r = ranks[i];
    if (r === undefined) continue;
    len[i] = 1;
    for (let j = 0; j < i; j++) {
      const q = ranks[j];
      if (q !== undefined && q < r && len[j]! + 1 > len[i]!) {
        len[i] = len[j]! + 1;
        prev[i] = j;
      }
    }
    if (end < 0 || len[i]! > len[end]!) end = i;
  }
  const run: number[] = [];
  for (let i = end; i >= 0; i = prev[i]!) run.unshift(i);
  return run;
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
