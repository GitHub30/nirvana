import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DICTS } from '../../src/i18n';
import { MAX_ITEMS } from '../../src/lib/kv';
import { addItem, buildModel, type DeletedItem, type Item, seedDefaults, undoDelete } from '../../src/lib/model';
import { Store } from '../../src/lib/store';
import { type AgentHost, type AgentTool, agentTools, registerAgentTools } from '../../src/lib/webmcp';

const TODAY = '2026-12-06';
let store: Store;
let host: AgentHost & { deleted: [Item, DeletedItem][] };
let tools: Map<string, AgentTool>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 6, 9, 0, 0));
  store = new Store(null);
  seedDefaults(store);
  const deleted: [Item, DeletedItem][] = [];
  host = { store, dict: DICTS.ja, today: () => TODAY, onDelete: (item, undo) => deleted.push([item, undo]), deleted };
  tools = new Map(agentTools(host).map((t) => [t.name, t]));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// what an agent gets back: the browser serialises the result as JSON
async function call(name: string, input?: unknown): Promise<Record<string, any>> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  return JSON.parse(JSON.stringify(await tool.execute(input, { signal: new AbortController().signal })));
}

describe('tool definitions', () => {
  it('have valid names, descriptions and object schemas', () => {
    expect([...tools.keys()]).toEqual(['get_checklist', 'set_item_checked', 'add_item', 'rename_item', 'delete_item', 'get_stats']);
    for (const t of tools.values()) {
      expect(t.name).toMatch(/^[a-z_]{1,64}$/);
      expect(t.title.length).toBeGreaterThan(3);
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe('object');
      const props = Object.keys(t.inputSchema.properties as object);
      for (const r of (t.inputSchema.required as string[] | undefined) ?? []) expect(props).toContain(r);
    }
    expect(tools.get('get_checklist')!.annotations).toEqual({ readOnlyHint: true, untrustedContentHint: true });
    expect(tools.get('delete_item')!.annotations).toEqual({ consequentialHint: true });
  });
});

describe('get_checklist', () => {
  it('lists today’s items in order with their state', async () => {
    const r = await call('get_checklist', {});
    expect(r).toMatchObject({ ok: true, date: TODAY, done: 0, total: 22 });
    expect(r.items[0]).toEqual({ id: 'd01', text: '正見: 物事を偏見なくありのままに正しく見る', checked: false });
    expect(r.items.at(-1)).toEqual({ id: 'd22', text: '完璧を目指さない', checked: false });
  });

  it('accepts no input at all and past days, refuses future and impossible days', async () => {
    expect((await call('get_checklist')).ok).toBe(true);
    expect(await call('get_checklist', { date: '2026-12-01' })).toMatchObject({ ok: true, date: '2026-12-01' });
    expect(await call('get_checklist', { date: '2026-12-07' })).toMatchObject({ ok: false, error: expect.stringContaining('Future') });
    expect(await call('get_checklist', { date: '2026-02-30' })).toMatchObject({ ok: false });
    expect(await call('get_checklist', { date: 20261206 })).toMatchObject({ ok: false });
  });

  it('reports a clear error before the app knows today', async () => {
    host.today = () => null;
    expect(await call('get_checklist', {})).toMatchObject({ ok: false, error: expect.stringContaining('starting') });
  });
});

describe('set_item_checked', () => {
  it('finds items by id, full text or title (any width / case / spacing) and updates the store', async () => {
    expect(await call('set_item_checked', { item: 'd03', checked: true })).toMatchObject({ ok: true, done: 1, total: 22, item: { id: 'd03' } });
    expect(await call('set_item_checked', { item: '正見', checked: true })).toMatchObject({ ok: true, done: 2, item: { id: 'd01' } });
    expect(await call('set_item_checked', { item: '  ＹｏｕＴｕｂｅを見すぎない ', checked: true })).toMatchObject({ ok: true, item: { id: 'd10' } });
    expect(buildModel(store, DICTS.ja).checked.get(TODAY)).toEqual(new Set(['d01', 'd03', 'd10']));
    expect(await call('set_item_checked', { item: '正見', checked: false })).toMatchObject({ ok: true, done: 2 });
    expect(store.get(`n:${TODAY}`)).toBe(22);
  });

  it('records past days', async () => {
    expect(await call('set_item_checked', { item: 'd01', checked: true, date: '2026-12-04' })).toMatchObject({ ok: true, date: '2026-12-04', done: 1 });
    expect(store.get('c:2026-12-04:d01')).toBe(1);
  });

  it('explains unknown, ambiguous and malformed input instead of throwing', async () => {
    addItem(store, buildModel(store, DICTS.ja), '瞑想をする', TODAY); // now two items read 瞑想をする
    const before = JSON.stringify(store.exportAll());
    expect(await call('set_item_checked', { item: '瞑想をする', checked: true })).toMatchObject({ ok: false, error: expect.stringContaining('matches 2 items') });
    expect(await call('set_item_checked', { item: 'no such thing', checked: true })).toMatchObject({ ok: false, error: expect.stringContaining('get_checklist') });
    expect(await call('set_item_checked', { item: 'd01', checked: 'yes' })).toMatchObject({ ok: false, error: expect.stringContaining('checked') });
    expect(await call('set_item_checked', { item: 'd01', checked: true, date: '2027-01-01' })).toMatchObject({ ok: false });
    expect(await call('set_item_checked', { checked: true })).toMatchObject({ ok: false });
    expect(await call('set_item_checked', ['d01', true])).toMatchObject({ ok: false });
    expect(JSON.stringify(store.exportAll())).toBe(before);
  });
});

describe('add, rename and delete', () => {
  it('adds to the end, normalising whitespace', async () => {
    const r = await call('add_item', { text: '  早起き \n する ' });
    expect(r).toMatchObject({ ok: true, item: { text: '早起き する' } });
    const items = buildModel(store, DICTS.ja).items;
    expect(items).toHaveLength(23);
    expect(items.at(-1)).toEqual({ id: r.item.id, text: '早起き する' });
    expect(await call('add_item', { text: '   ' })).toMatchObject({ ok: false });
    expect(await call('add_item', {})).toMatchObject({ ok: false });
  });

  it('stops at the item limit', async () => {
    for (let i = buildModel(store, DICTS.ja).items.length; i < MAX_ITEMS; i++) addItem(store, buildModel(store, DICTS.ja), `x${i}`, TODAY);
    expect(await call('add_item', { text: 'one more' })).toMatchObject({ ok: false, error: expect.stringContaining(String(MAX_ITEMS)) });
  });

  it('renames by title and keeps the id', async () => {
    expect(await call('rename_item', { item: '正語', text: '正語: やさしい言葉を使う' })).toMatchObject({ ok: true, item: { id: 'd03', text: '正語: やさしい言葉を使う' } });
    expect(buildModel(store, DICTS.ja).items[2]).toEqual({ id: 'd03', text: '正語: やさしい言葉を使う' });
    expect(await call('rename_item', { item: 'd03', text: '' })).toMatchObject({ ok: false });
  });

  it('deletes, hands the undo to the app, and the undo restores the item in place', async () => {
    expect(await call('delete_item', { item: '外食をしない' })).toMatchObject({ ok: true, deleted: { id: 'd12', text: '外食をしない' } });
    expect(buildModel(store, DICTS.ja).items.map((i) => i.id)).not.toContain('d12');
    expect(host.deleted).toHaveLength(1);
    const [item, undo] = host.deleted[0]!;
    expect(item.id).toBe('d12');
    undoDelete(store, buildModel(store, DICTS.ja), undo, TODAY);
    expect(buildModel(store, DICTS.ja).items[11]!.id).toBe('d12');
    expect(await call('delete_item', { item: 'd99' })).toMatchObject({ ok: false });
  });
});

describe('get_stats', () => {
  it('summarises streaks and completion', async () => {
    await call('set_item_checked', { item: 'd01', checked: true, date: '2026-12-05' });
    await call('set_item_checked', { item: 'd01', checked: true });
    await call('set_item_checked', { item: 'd02', checked: true });
    const r = await call('get_stats');
    expect(r).toMatchObject({ ok: true, today: TODAY, currentStreakDays: 2, bestStreakDays: 2, recordedDaysLast30: 2 });
    expect(r.averagePercentLast7Days).toBe(Math.round(((1 / 22 + 2 / 22) / 2) * 100));
    expect(r.items[0]).toEqual({ id: 'd01', text: expect.any(String), daysChecked: 2, percent: 100 });
    expect(r.items[1]).toMatchObject({ id: 'd02', daysChecked: 1, percent: 50 });
  });

  it('has nulls, not NaN, without any record', async () => {
    expect(await call('get_stats', {})).toMatchObject({ ok: true, currentStreakDays: 0, averagePercentLast7Days: null, recordedDaysLast30: 0 });
  });
});

describe('registerAgentTools', () => {
  it('does nothing where WebMCP is missing', () => {
    vi.stubGlobal('document', {});
    expect(() => registerAgentTools(host)()).not.toThrow();
  });

  it('registers every tool with one abort signal and unregisters on cleanup', () => {
    const registerTool = vi.fn((_tool: AgentTool, _opts?: { signal?: AbortSignal }) => Promise.resolve());
    vi.stubGlobal('document', { modelContext: { registerTool } });
    const stop = registerAgentTools(host);
    expect(registerTool.mock.calls.map(([t]) => t.name)).toEqual([...tools.keys()]);
    const signals = new Set(registerTool.mock.calls.map(([, o]) => o?.signal));
    expect(signals.size).toBe(1);
    const [signal] = [...signals];
    expect(signal?.aborted).toBe(false);
    stop();
    expect(signal?.aborted).toBe(true);
  });

  it('survives an implementation that rejects or throws', async () => {
    let n = 0;
    const registerTool = vi.fn(() => {
      if (n++ % 2) throw new DOMException('Duplicate tool name', 'InvalidStateError');
      return Promise.reject(new DOMException('nope', 'InvalidStateError'));
    });
    vi.stubGlobal('document', { modelContext: { registerTool } });
    expect(() => registerAgentTools(host)).not.toThrow();
    await vi.runAllTimersAsync();
    expect(registerTool).toHaveBeenCalledTimes(6);
  });
});
