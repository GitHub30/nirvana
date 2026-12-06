import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

/** Users tap the whole row (the label); the native checkbox itself is visually hidden. */
async function tick(page: Page, index: number): Promise<void> {
  const box = page.getByRole('checkbox').nth(index);
  const before = await box.isChecked();
  await page.locator('label.check').nth(index).click();
  await expect(box).toBeChecked({ checked: !before });
}


const consoleErrors = new WeakMap<Page, string[]>();

/** Stand-in for Google Identity Services: tests never talk to Google. */
const NOOP_GSI =
  'window.google={accounts:{id:{initialize(){},prompt(){window.__prompted=(window.__prompted||0)+1},renderButton(){},disableAutoSelect(){},cancel(){}}}};';

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  consoleErrors.set(page, errors);
  page.on('console', (m) => {
    // service workers are blocked in tests on purpose (so routes see every request)
    if ((m.type() === 'error' || m.type() === 'warning') && !m.text().includes('Service Worker registration blocked')) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: NOOP_GSI }));
});

test.afterEach(async ({ page }) => {
  expect(consoleErrors.get(page) ?? []).toEqual([]);
});

async function axe(page: Page) {
  // measure contrast on the settled UI, not mid-animation
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

test('first visit: 22 default items, checks persist across reloads', async ({ page }) => {
  await page.goto('/nirvana/');
  await expect(page).toHaveTitle(/涅槃/);
  const boxes = page.getByRole('checkbox');
  await expect(boxes).toHaveCount(22);
  await expect(page.getByText('正見', { exact: true })).toBeVisible();
  await expect(page.getByText('完璧を目指さない')).toBeVisible();

  await tick(page, 0);
  await tick(page, 2);
  await expect(page.locator('.progress-count')).toHaveText('2 / 22 達成');
  await page.reload();
  await expect(page.getByRole('checkbox').nth(0)).toBeChecked();
  await expect(page.getByRole('checkbox').nth(1)).not.toBeChecked();
  await expect(page.getByRole('checkbox').nth(2)).toBeChecked();
  await expect(page.locator('.progress-count')).toHaveText('2 / 22 達成');
});

test('edit mode: add, rename, reorder, delete and undo', async ({ page }) => {
  await page.goto('/nirvana/');
  await page.getByRole('button', { name: '編集', exact: true }).click();
  // the label says what the button does next (編集 ↔ 完了), so it has no pressed state on top of that
  await expect(page.getByRole('button', { name: '完了', exact: true })).not.toHaveAttribute('aria-pressed');

  const input = page.getByRole('textbox', { name: '項目を追加' });
  await input.fill('早起きする');
  await input.press('Enter');
  await expect(page.getByRole('button', { name: '編集: 早起きする' })).toBeVisible();
  await expect(input).toBeFocused();

  await page.getByRole('button', { name: '編集: 早起きする' }).click();
  const field = page.getByRole('textbox', { name: '項目の内容' });
  await field.fill('6時に起きる');
  await field.press('Enter');
  await expect(page.getByRole('button', { name: '編集: 6時に起きる' })).toBeVisible();

  // keyboard reorder: last → one up
  const handle = page.getByRole('button', { name: '並び替え: 6時に起きる' });
  await handle.focus();
  await handle.press('ArrowUp');
  await expect(handle).toBeFocused();
  const names = await page.locator('.item-edit').evaluateAll((els) => els.map((e) => e.textContent?.trim()));
  expect(names.at(-2)).toBe('6時に起きる');
  expect(names.at(-1)).toBe('完璧を目指さない');

  await page.getByRole('button', { name: '削除: 6時に起きる' }).click();
  await expect(page.getByRole('button', { name: '編集: 6時に起きる' })).toHaveCount(0);
  await page.getByRole('button', { name: '元に戻す' }).click();
  await expect(page.getByRole('button', { name: '編集: 6時に起きる' })).toBeVisible();

  await page.getByRole('button', { name: '完了' }).click();
  await expect(page.getByRole('checkbox')).toHaveCount(23);
  await page.reload();
  await expect(page.getByRole('checkbox')).toHaveCount(23);
  await expect(page.getByText('6時に起きる')).toBeVisible();
});

test('date navigation and the history view', async ({ page }) => {
  await page.goto('/nirvana/');
  await tick(page, 0);
  await page.getByRole('button', { name: '前の日' }).click();
  await expect(page.getByRole('button', { name: '今日に戻る' })).toBeVisible();
  await tick(page, 1);
  await page.getByRole('button', { name: '今日に戻る' }).click();
  await expect(page.locator('.date-rel')).toHaveText('今日');

  await page.getByRole('tab', { name: '振り返り' }).click();
  await expect(page).toHaveURL(/view=history/);
  await expect(page.getByRole('tabpanel')).toContainText('連続記録');
  await expect(page.locator('.cal-grid button[aria-current="date"]')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('tab', { name: '振り返り' })).toHaveAttribute('aria-selected', 'true');
});

test('language menu switches pages and is remembered', async ({ page }) => {
  await page.goto('/nirvana/');
  const button = page.locator('.lang-btn');
  await expect(button.locator('img.flag')).toHaveAttribute('src', /flags\/jp\.svg$/);
  await button.click();
  const list = page.locator('#lang-list');
  await expect(list).toBeVisible();
  for (const src of ['jp', 'us', 'cn', 'kr', 'vn']) await expect(list.locator(`img[src$="flags/${src}.svg"]`)).toHaveCount(1);
  await list.getByRole('link', { name: 'English' }).click();
  await expect(page).toHaveURL(/\/nirvana\/en\/$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('checkbox').first()).toBeVisible();
  // the root page sends a returning visitor to the chosen language
  await page.goto('/nirvana/');
  await expect(page).toHaveURL(/\/nirvana\/en\/$/);
});

test('theme toggle cycles system → light → dark and persists', async ({ page }) => {
  await page.goto('/nirvana/');
  const toggle = page.getByRole('button', { name: /テーマを切り替え/ });
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute('content', '#141210');
});

test('settings dialog: opens, traps focus, closes with Escape', async ({ page }) => {
  await page.goto('/nirvana/');
  const opener = page.locator('.topbar [aria-haspopup="dialog"]');
  await opener.click();
  const dialog = page.getByRole('dialog', { name: '設定とアカウント' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test('Google script is only loaded after the first interaction', async ({ page }) => {
  const gsi: string[] = [];
  await page.route('https://accounts.google.com/**', (route) => {
    gsi.push(route.request().url());
    return route.fulfill({ contentType: 'text/javascript', body: NOOP_GSI });
  });
  await page.goto('/nirvana/');
  await page.waitForTimeout(1500);
  expect(gsi).toEqual([]);
  await tick(page, 0);
  // offered once the visitor pauses (3 s after the last input)
  await expect.poll(() => page.evaluate(() => (window as unknown as { __prompted?: number }).__prompted), { timeout: 10_000 }).toBe(1);
  expect(gsi[0]).toMatch(/^https:\/\/accounts\.google\.com\/gsi\/client\?hl=ja$/);
});

test.describe('accessibility (axe)', () => {
  test('check view, edit mode, history and settings in light and dark', async ({ page }) => {
    await page.goto('/nirvana/');
    await tick(page, 0);
    await axe(page);
    await page.getByRole('button', { name: '編集', exact: true }).click();
    await axe(page);
    await page.getByRole('button', { name: '完了' }).click();
    await page.getByRole('tab', { name: '振り返り' }).click();
    await axe(page);
    await page.locator('.topbar [aria-haspopup="dialog"]').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await axe(page);
    await page.keyboard.press('Escape');
    await page.emulateMedia({ colorScheme: 'dark' });
    await axe(page);
    await page.getByRole('tab', { name: 'チェック' }).click();
    await axe(page);
  });

  test('other languages, also in edit mode', async ({ page }) => {
    for (const path of ['/nirvana/en/', '/nirvana/zh/', '/nirvana/ko/', '/nirvana/vi/']) {
      await page.goto(path);
      await expect(page.getByRole('checkbox').first()).toBeVisible();
      await axe(page);
      // languages that put spaces between words catch names that run words together
      await page.locator('.section-head .chip').click();
      await expect(page.locator('.item-edit').first()).toBeVisible();
      await axe(page);
    }
  });
});
