import { expect, type Page, test } from '@playwright/test';

/**
 * WebMCP against Chromium's real implementation (behind a flag until it ships):
 * the page registers its tools, and an "agent" calls them through document.modelContext.
 */
test.use({
  launchOptions: {
    args: ['--enable-features=WebMCP'],
    // WEBMCP_CHROME=/path/to/chrome runs this file against another Chromium build
    ...(process.env.WEBMCP_CHROME ? { executablePath: process.env.WEBMCP_CHROME } : {}),
  },
});

const NOOP_GSI = 'window.google={accounts:{id:{initialize(){},prompt(){},renderButton(){},disableAutoSelect(){},cancel(){}}}};';

const TOOLS = ['add_item', 'delete_item', 'get_checklist', 'get_stats', 'rename_item', 'set_item_checked'];

interface ToolInfo {
  name: string;
  title: string;
  readOnly?: boolean;
  consequential?: boolean;
  schemaType?: string;
}

// Chromium's testing API changed shape between releases: up to M153 a tool's inputSchema and the
// input handed to executeTool are JSON strings, later releases use objects. Both are handled here.

function registered(page: Page): Promise<ToolInfo[]> {
  return page.evaluate(async () => {
    const mc = (document as unknown as { modelContext?: { getTools(): Promise<Record<string, any>[]> } }).modelContext;
    if (!mc) return [];
    return (await mc.getTools()).map((t) => {
      const schema = typeof t.inputSchema === 'string' ? JSON.parse(t.inputSchema) : t.inputSchema;
      return { name: t.name, title: t.title, readOnly: t.annotations?.readOnlyHint, consequential: t.annotations?.consequentialHint, schemaType: schema?.type };
    });
  });
}

/** Calls a tool the way an agent does; the browser hands back the result serialised as JSON. */
async function run(page: Page, name: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  return page.evaluate(
    async ([name, input]) => {
      const mc = (document as unknown as { modelContext: { getTools(): Promise<{ name: string; inputSchema?: unknown }[]>; executeTool(t: unknown, i: unknown): Promise<string> } })
        .modelContext;
      const tool = (await mc.getTools()).find((t) => t.name === name);
      if (!tool) throw new Error(`tool ${name} is not registered`);
      return JSON.parse(await mc.executeTool(tool, typeof tool.inputSchema === 'string' ? JSON.stringify(input) : input));
    },
    [name, input] as const,
  );
}

test('AI agents read and update the checklist through WebMCP tools', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if ((m.type() === 'error' || m.type() === 'warning') && !m.text().includes('Service Worker registration blocked')) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: NOOP_GSI }));

  await page.goto('/nirvana/');
  await expect.poll(async () => (await registered(page)).map((t) => t.name).sort()).toEqual(TOOLS);
  const info = new Map((await registered(page)).map((t) => [t.name, t]));
  expect(info.get('get_checklist')).toMatchObject({ title: 'Read the checklist', readOnly: true, schemaType: 'object' });
  expect(info.get('delete_item')?.readOnly).toBeFalsy();
  expect([true, undefined]).toContain(info.get('delete_item')?.consequential); // not reported by older releases

  // check an item by its title: the UI follows
  expect(await run(page, 'set_item_checked', { item: '正見', checked: true })).toMatchObject({ ok: true, done: 1, total: 22, item: { id: 'd01' } });
  await expect(page.getByRole('checkbox').nth(0)).toBeChecked();
  await expect(page.locator('.progress-count')).toHaveText('1 / 22 達成');

  // add, delete (the app offers an undo), undo
  const added = await run(page, 'add_item', { text: 'AIと一緒に振り返る' });
  expect(added).toMatchObject({ ok: true, item: { text: 'AIと一緒に振り返る' } });
  await expect(page.getByRole('checkbox')).toHaveCount(23);
  expect(await run(page, 'delete_item', { item: added.item.id })).toMatchObject({ ok: true, deleted: { id: added.item.id } });
  await expect(page.getByRole('checkbox')).toHaveCount(22);
  await page.getByRole('button', { name: '元に戻す' }).click();
  await expect(page.getByText('AIと一緒に振り返る')).toBeVisible();

  expect(await run(page, 'rename_item', { item: added.item.id, text: 'AI: 一緒に振り返る' })).toMatchObject({ ok: true });
  await expect(page.locator('.item-title').filter({ hasText: 'AI' })).toBeVisible();

  // reads, and errors the agent can act on
  expect(await run(page, 'get_checklist')).toMatchObject({ ok: true, done: 1, total: 23 });
  expect(await run(page, 'get_stats')).toMatchObject({ ok: true, currentStreakDays: 1 });
  expect(await run(page, 'set_item_checked', { item: 'no such item', checked: true })).toMatchObject({ ok: false, error: expect.stringContaining('get_checklist') });
  expect(await run(page, 'get_checklist', { date: '2999-01-01' })).toMatchObject({ ok: false });

  // everything went through the normal store: it survives a reload
  await page.reload();
  await expect(page.getByRole('checkbox')).toHaveCount(23);
  await expect(page.getByRole('checkbox').nth(0)).toBeChecked();
  await expect.poll(async () => (await registered(page)).length).toBe(TOOLS.length);
  expect(errors).toEqual([]);
});
