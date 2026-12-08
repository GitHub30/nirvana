/**
 * WebMCP: lets an AI agent in the browser read and update the checklist through structured tools
 * (https://developer.chrome.com/docs/ai/webmcp). The tools are registered only where the browser
 * provides `document.modelContext`, and they work on the same local data as the UI.
 *
 * The browser does not check inputs against `inputSchema`, so every tool validates its own input.
 * A tool that throws reaches the agent only as a generic "Tool execution failed", so problems are
 * returned as `{ ok: false, error }` with a message the agent can act on.
 */
import type { Dict } from '../i18n/types';
import { isValidDateKey, MAX_ITEMS, MAX_TEXT } from './kv';
import {
  addItem,
  averageRate,
  bestStreak,
  buildModel,
  currentStreak,
  type DeletedItem,
  deleteItem,
  editItem,
  type Item,
  itemStats,
  type Model,
  normalizeText,
  splitTitle,
  toggleCheck,
} from './model';
import type { Store } from './store';

export interface AgentHost {
  store: Store;
  dict: Dict;
  /** today's date key; null while unknown */
  today(): string | null;
  /** lets the UI offer an undo after a tool deleted an item */
  onDelete?(item: Item, undo: DeletedItem): void;
}

type Input = Record<string, unknown>;

export interface AgentTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; untrustedContentHint?: boolean; consequentialHint?: boolean };
  execute(input: unknown, client?: { signal?: AbortSignal }): Promise<unknown>;
}

interface ModelContext {
  registerTool(tool: AgentTool, options?: { signal?: AbortSignal }): unknown;
}

class ToolError extends Error {}

const DATE_PARAM = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description: 'Day as YYYY-MM-DD in the user’s local calendar. Defaults to today. Future days are not allowed.',
};
const ITEM_PARAM = {
  type: 'string',
  minLength: 1,
  maxLength: MAX_TEXT,
  description: 'Which item: its id from get_checklist (preferred), its full text, or its title (the part before ":").',
};
const TEXT_PARAM = {
  type: 'string',
  minLength: 1,
  maxLength: MAX_TEXT,
  description: 'Item text. "Title: description" shows the title in bold.',
};

const fold = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

function requireToday(host: AgentHost): string {
  const today = host.today();
  if (!today) throw new ToolError('The app is still starting; try again in a moment.');
  return today;
}

function readDate(host: AgentHost, input: Input): string {
  const today = requireToday(host);
  const date = input.date ?? today;
  if (typeof date !== 'string' || !isValidDateKey(date)) throw new ToolError('date must be a real day written as YYYY-MM-DD.');
  if (date > today) throw new ToolError(`Future days cannot be recorded (today is ${today}).`);
  return date;
}

function readText(input: Input): string {
  const text = typeof input.text === 'string' ? normalizeText(input.text) : '';
  if (!text) throw new ToolError('text must be a non-empty string.');
  return text;
}

function findItem(model: Model, ref: unknown): Item {
  if (typeof ref !== 'string' || !ref.trim()) throw new ToolError('item must be an item id, text or title.');
  const byId = model.items.find((it) => it.id === ref.trim());
  if (byId) return byId;
  const q = fold(ref);
  const exact = model.items.filter((it) => fold(it.text) === q);
  const matches = exact.length ? exact : model.items.filter((it) => fold(splitTitle(it.text).title ?? '') === q);
  if (matches.length === 1) return matches[0]!;
  if (!matches.length) throw new ToolError(`No item matches "${ref.slice(0, 80)}". Call get_checklist for the items and their ids.`);
  throw new ToolError(`"${ref.slice(0, 80)}" matches ${matches.length} items; pass the item id from get_checklist instead.`);
}

function day(model: Model, date: string) {
  const checked = model.checked.get(date);
  const items = model.items.map((it) => ({ id: it.id, text: it.text, checked: !!checked?.has(it.id) }));
  return { date, done: items.filter((i) => i.checked).length, total: items.length, items };
}

function tool(def: Omit<AgentTool, 'execute'>, run: (input: Input) => object): AgentTool {
  return {
    ...def,
    async execute(input) {
      try {
        const args = input && typeof input === 'object' && !Array.isArray(input) ? (input as Input) : {};
        return { ok: true, ...run(args) };
      } catch (e) {
        if (e instanceof ToolError) return { ok: false, error: e.message };
        throw e;
      }
    },
  };
}

export function agentTools(host: AgentHost): AgentTool[] {
  const model = () => buildModel(host.store, host.dict);
  const pct = (r: number | null) => (r === null ? null : Math.round(r * 100));

  return [
    tool(
      {
        name: 'get_checklist',
        title: 'Read the checklist',
        description:
          'Read the user’s daily reflection checklist (the Noble Eightfold Path and personal habits) for one day: every item in order with its id, text and whether it is checked, and how many are done. Item texts are written by the user.',
        inputSchema: { type: 'object', properties: { date: DATE_PARAM }, additionalProperties: false },
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
      (input) => day(model(), readDate(host, input)),
    ),
    tool(
      {
        name: 'set_item_checked',
        title: 'Check or uncheck an item',
        description: 'Mark one checklist item as done (checked: true) or not done (checked: false) for a day, today by default. Returns that day’s progress.',
        inputSchema: {
          type: 'object',
          properties: {
            item: ITEM_PARAM,
            checked: { type: 'boolean', description: 'true = done, false = not done.' },
            date: DATE_PARAM,
          },
          required: ['item', 'checked'],
          additionalProperties: false,
        },
      },
      (input) => {
        const date = readDate(host, input);
        if (typeof input.checked !== 'boolean') throw new ToolError('checked must be true or false.');
        const m = model();
        const item = findItem(m, input.item);
        toggleCheck(host.store, m, date, item.id, input.checked, requireToday(host));
        const { done, total } = day(model(), date);
        return { date, item: { id: item.id, text: item.text }, checked: input.checked, done, total };
      },
    ),
    tool(
      {
        name: 'add_item',
        title: 'Add an item',
        description: `Add an item to the end of the checklist (up to ${MAX_ITEMS} items of up to ${MAX_TEXT} characters).`,
        inputSchema: { type: 'object', properties: { text: TEXT_PARAM }, required: ['text'], additionalProperties: false },
      },
      (input) => {
        const today = requireToday(host);
        const text = readText(input);
        const id = addItem(host.store, model(), text, today);
        if (!id) throw new ToolError(`The checklist already has the maximum of ${MAX_ITEMS} items.`);
        return { item: { id, text } };
      },
    ),
    tool(
      {
        name: 'rename_item',
        title: 'Edit an item',
        description: 'Replace the text of a checklist item. Its check history is kept.',
        inputSchema: { type: 'object', properties: { item: ITEM_PARAM, text: TEXT_PARAM }, required: ['item', 'text'], additionalProperties: false },
      },
      (input) => {
        const m = model();
        const item = findItem(m, input.item);
        const text = readText(input);
        editItem(host.store, m, item.id, text);
        return { item: { id: item.id, text } };
      },
    ),
    tool(
      {
        name: 'delete_item',
        title: 'Delete an item',
        description: 'Remove an item from the checklist. Past checks stay in the history, and the app shows the user a notice with an Undo button until they use or close it (it keeps the three most recent notices, so after more deletions in a row only the latest ones can be undone).',
        inputSchema: { type: 'object', properties: { item: ITEM_PARAM }, required: ['item'], additionalProperties: false },
        annotations: { consequentialHint: true },
      },
      (input) => {
        const today = requireToday(host);
        const m = model();
        const item = findItem(m, input.item);
        const undo = deleteItem(host.store, m, item.id, today);
        if (!undo) throw new ToolError('The item could not be deleted.');
        host.onDelete?.(item, undo);
        return { deleted: { id: item.id, text: item.text } };
      },
    ),
    tool(
      {
        name: 'get_stats',
        title: 'Reflection statistics',
        description:
          'Summary of the user’s history: current and best streak (consecutive days with at least one check), average completion over the last 7 and 30 days, and each item’s completion over the last 30 recorded days.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
      () => {
        const today = requireToday(host);
        const m = model();
        const { basis, stats } = itemStats(m, today, 30);
        return {
          today,
          currentStreakDays: currentStreak(m, today),
          bestStreakDays: bestStreak(m, today),
          averagePercentLast7Days: pct(averageRate(m, today, 7)),
          averagePercentLast30Days: pct(averageRate(m, today, 30)),
          recordedDaysLast30: basis,
          items: stats.map((s) => ({ id: s.item.id, text: s.item.text, daysChecked: s.done, percent: Math.round(s.rate * 100) })),
        };
      },
    ),
  ];
}

/** Registers the tools where the browser supports WebMCP; the returned function unregisters them. */
export function registerAgentTools(host: AgentHost): () => void {
  const mc = typeof document === 'undefined' ? undefined : (document as Document & { modelContext?: ModelContext }).modelContext;
  if (!mc || typeof mc.registerTool !== 'function') return () => {};
  const controller = new AbortController();
  for (const t of agentTools(host)) {
    try {
      Promise.resolve(mc.registerTool(t, { signal: controller.signal })).catch(() => {});
    } catch {
      /* e.g. a different draft of the API: the app works the same without it */
    }
  }
  return () => controller.abort();
}
