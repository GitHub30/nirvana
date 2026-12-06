import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

/**
 * Keyboard focus, single-pointer reordering, early taps, contrast, large text, language links,
 * forced colours, focus under the sticky bar, plurals and languages of parts, extracted text, One Tap.
 */

const NOOP_GSI = 'window.google={accounts:{id:{initialize(){},prompt(){},renderButton(){},disableAutoSelect(){},cancel(){}}}};';

test.beforeEach(async ({ page }) => {
  await page.route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: NOOP_GSI }));
});

/** Recorded days in the store's saved format, for the 22 default items: [date, ticked count]. */
async function seed(page: Page, days: [string, number][]) {
  await page.addInitScript((days) => {
    if (localStorage.getItem('nirvana:v1:kv')) return;
    const e: [string, unknown, number, number][] = [];
    for (const [date, done] of days) {
      e.push([`n:${date}`, 22, 1, 0]);
      for (let i = 1; i <= done; i++) e.push([`c:${date}:d${String(i).padStart(2, '0')}`, 1, 1, 0]);
    }
    localStorage.setItem('nirvana:v1:kv', JSON.stringify({ v: 1, e }));
  }, days);
}

/** WCAG contrast ratio of an element's top border against the first opaque background behind it. */
function borderContrast(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((box) => {
    const rgb = (c: string) => c.match(/[\d.]+/g)!.slice(0, 3).map(Number);
    const lum = (c: number[]) => {
      const [r = 0, g = 0, b = 0] = c.map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    let el: Element | null = box.parentElement;
    let bg = 'rgba(0, 0, 0, 0)';
    while (el && /^rgba\(.*, 0\)$|transparent/.test((bg = getComputedStyle(el).backgroundColor))) el = el.parentElement;
    const [hi = 0, lo = 0] = [lum(rgb(getComputedStyle(box).borderTopColor)), lum(rgb(bg))].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
}

test('keyboard focus lands on a sensible control after renaming, deleting, undoing and going back to today', async ({ page }) => {
  await page.clock.install();
  await page.goto('/nirvana/');
  await page.getByRole('button', { name: '編集', exact: true }).click();
  await expect(page.locator('#add-input')).toBeFocused(); // edit mode starts on the add field

  await page.getByRole('button', { name: '編集: 正見' }).focus();
  await page.keyboard.press('Enter');
  const field = page.getByRole('textbox', { name: '項目の内容' });
  await expect(field).toBeFocused();
  await field.press('Escape');
  await expect(page.getByRole('button', { name: '編集: 正見' })).toBeFocused();

  // deleting moves on to the next item (never to another delete button)
  await page.getByRole('button', { name: '削除: 正見' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '編集: 正思惟' })).toBeFocused();

  // the undo offer does not run out (WCAG 2.2.1), and undoing returns to the restored item
  await page.clock.fastForward(30_000);
  const undo = page.getByRole('button', { name: '元に戻す' });
  await expect(undo).toBeVisible();
  await undo.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '編集: 正見' })).toBeFocused();
  await expect(undo).toHaveCount(0);

  // the back-to-today chip goes away, and "next day" is disabled on today: focus continues on
  // "previous day"; each change of day is announced (the heading is not a live region)
  await page.getByRole('button', { name: '完了' }).click();
  const announcer = page.locator('p.sr-only[aria-live="polite"]');
  const prev = page.getByRole('button', { name: '前の日' });
  await prev.focus();
  await page.keyboard.press('Enter');
  await expect(announcer).toHaveText(/^昨日, \d+月\d+日\(.\)$/);
  await page.getByRole('button', { name: '今日に戻る' }).focus();
  await page.keyboard.press('Enter');
  await expect(prev).toBeFocused();
  await expect(announcer).toHaveText(/^今日, \d+月\d+日\(.\)$/);
  await prev.press('Enter');
  await prev.press('Enter');
  await expect(announcer).not.toHaveText(/^(今日|昨日)/);
  const next = page.getByRole('button', { name: '次の日' });
  await next.focus();
  await page.keyboard.press('Enter');
  await expect(next).toBeFocused(); // still a day to go
  await page.keyboard.press('Enter');
  await expect(next).toBeDisabled();
  await expect(prev).toBeFocused();
  await expect(announcer).toHaveText(/^今日, /);
});

test('items can be moved with single taps, no dragging needed (WCAG 2.5.7)', async ({ page }) => {
  await page.goto('/nirvana/');
  await page.getByRole('button', { name: '編集', exact: true }).click();
  const order = () => page.locator('.item-edit').evaluateAll((els) => els.slice(0, 2).map((e) => e.textContent ?? ''));
  await expect(page.getByRole('button', { name: '上へ移動: 正見' })).toHaveAttribute('aria-disabled', 'true');
  await page.getByRole('button', { name: '下へ移動: 正見' }).click();
  expect(await order()).toEqual([expect.stringMatching(/^正思惟/), expect.stringMatching(/^正見/)]);
  await expect(page.locator('p.sr-only[aria-live="polite"]')).toContainText('2番目に移動しました');
  await page.getByRole('button', { name: '上へ移動: 正見' }).click();
  expect(await order()).toEqual([expect.stringMatching(/^正見/), expect.stringMatching(/^正思惟/)]);
  // the moves are kept
  await page.getByRole('button', { name: '下へ移動: 正見' }).click();
  await page.reload();
  await expect(page.locator('label.check').first()).toContainText('正思惟');
});

test('a box ticked on the page before the app has loaded is kept', async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/assets\/index-[^/]+\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/nirvana/', { waitUntil: 'commit' });
  await page.locator('label.check').first().click();
  await expect(page.getByRole('checkbox').first()).toBeChecked();
  release();
  await expect(page.locator('.progress-count')).toHaveText('1 / 22 達成');
  await expect(page.locator('li.item').first()).toHaveClass(/checked/);
  await page.reload();
  await expect(page.getByRole('checkbox').first()).toBeChecked();
  await expect(page.locator('.progress-count')).toHaveText('1 / 22 達成');
});

test('calendar day numbers and control borders have enough contrast, in light and dark', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-20T10:00:00+09:00'));
  // one day per level, two-digit day numbers (axe only measures those reliably)
  await seed(page, [
    ['2026-12-10', 0],
    ['2026-12-11', 5],
    ['2026-12-12', 11],
    ['2026-12-13', 20],
    ['2026-12-14', 22],
  ]);
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto('/nirvana/?view=history');
    for (const lv of [1, 2, 3, 4, 5]) await expect(page.locator(`.cal-day.lv${lv}`)).toHaveCount(1);
    const { violations } = await new AxeBuilder({ page }).include('.cal-grid').withRules(['color-contrast']).analyze();
    expect(violations.map((v) => v.nodes.map((n) => n.target.join(' ')))).toEqual([]);
    // levels are not told by colour alone: a bar as long as the level
    const bars = await page.locator('.cal-day').evaluateAll((els) =>
      els.filter((e) => /lv[1-5]/.test(e.className)).map((e) => parseFloat(getComputedStyle(e, '::after').width) || 0),
    );
    expect(bars).toEqual([...bars].sort((a, b) => a - b));
    expect(new Set(bars).size).toBe(5);

    await page.goto('/nirvana/');
    expect(await borderContrast(page, '.check-box')).toBeGreaterThanOrEqual(3); // WCAG 1.4.11
  }
});

test('narrow screens and large text: the date is never cut off, the skip link never covers the header', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.clock.setFixedTime(new Date('2027-01-01T10:00:00+09:00'));
  await page.goto('/nirvana/en/');
  await page.getByRole('button', { name: 'Previous day' }).click();
  const date = page.locator('h2.date-full');
  await expect(date).toContainText('2026');
  const fits = () => date.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1);
  expect(await fits()).toBe(true);

  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  expect(await fits()).toBe(true);
  const chip = await page.getByRole('button', { name: 'Back to today' }).boundingBox();
  const heading = await date.boundingBox();
  expect(chip!.y + chip!.height).toBeLessThanOrEqual(heading!.y + 1); // above the date, not over it
  const skip = await page.locator('.skip-link').boundingBox();
  expect((skip?.width ?? 0) * (skip?.height ?? 0)).toBeLessThanOrEqual(1);
  await page.locator('.skip-link').focus(); // shown when focused
  expect((await page.locator('.skip-link').boundingBox())!.height).toBeGreaterThan(20);
});

test('a language link on the site replaces the saved language; outside entries still follow it', async ({ page }) => {
  await page.goto('/nirvana/');
  await page.locator('.lang-btn').click();
  await page.locator('#lang-list').getByRole('link', { name: 'English' }).click();
  await expect(page).toHaveURL(/\/nirvana\/en\/$/);
  await page.locator('.footer-langs').getByRole('link', { name: '日本語' }).click();
  await expect(page).toHaveURL(/\/nirvana\/$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  // remembered: opening the site again (no referrer) stays Japanese
  await page.goto('/nirvana/');
  await expect(page).toHaveURL(/\/nirvana\/$/);
  // a link from the site to another language makes that one the saved language
  await page.locator('.footer-langs').getByRole('link', { name: '한국어' }).click();
  await expect(page).toHaveURL(/\/nirvana\/ko\/$/);
  await page.goto('/nirvana/');
  await expect(page).toHaveURL(/\/nirvana\/ko\/$/);
});

test('forced colours (Windows contrast themes) still show every state', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-20T10:00:00+09:00'));
  await seed(page, [
    ['2026-12-10', 0],
    ['2026-12-11', 5],
    ['2026-12-12', 11],
    ['2026-12-13', 20],
    ['2026-12-14', 22],
  ]);
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto('/nirvana/?view=history');
  const bg = (selector: string) => page.locator(selector).first().evaluate((e) => getComputedStyle(e).backgroundColor);

  // the selected tab is not just "a white pill on a white track" any more
  expect(await bg('#tab-history')).not.toBe(await bg('#tab-check'));

  // the level bars stay (drawn as a border, in the text colour) and grow with the level
  const bars = await page.locator('.cal-day').evaluateAll((els) =>
    els
      .filter((e) => /lv[2-5]/.test(e.className))
      .map((e) => {
        const after = getComputedStyle(e, '::after');
        return { width: parseFloat(after.width), color: after.borderTopColor, text: getComputedStyle(e).color, line: after.borderTopWidth };
      }),
  );
  expect(bars).toHaveLength(4);
  expect(bars.map((b) => b.width)).toEqual(bars.map((b) => b.width).sort((a, b) => a - b));
  for (const b of bars) {
    expect(b.color).toBe(b.text);
    expect(b.line).toBe('3px');
  }
  // today is framed (its ring was a shadow, which forced colours drop); days with no record are dashed
  const today = page.locator('.cal-day.is-today');
  await expect(today).toHaveAttribute('aria-current', 'date');
  expect(await today.evaluate((e) => getComputedStyle(e).borderTopWidth)).toBe('3px');
  expect(await page.locator('.cal-day.lv0:not(:disabled)').first().evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('dashed');
  expect(await page.locator('.cal-day.lv1').evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('solid');
  // legend swatches have an outline; the item statistics bars a visible fill
  expect(await page.locator('.legend-swatch').first().evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('solid');
  expect(await bg('.bar-fill')).not.toBe(await bg('.bar-track'));

  // the selected theme and the current language
  await page.locator('.topbar [aria-haspopup="dialog"]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await bg('.seg.on')).not.toBe(await bg('.seg:not(.on)'));
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.locator('.lang-btn').click();
  await expect(page.locator('#lang-list')).toBeVisible();
  expect(await bg('#lang-list a[aria-current="true"]')).not.toBe(await bg('#lang-list a:not([aria-current])'));
});

/** The area of the focused control that a person sees: for a checkbox, its box (the 1px input carries the focus). */
function focusedBox(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return null;
    const shown = el.matches('.check-input') ? (el.nextElementSibling as HTMLElement) : el;
    const r = shown.getBoundingClientRect();
    return {
      name: el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? el.tagName,
      inMain: !!el.closest('main'),
      top: r.top,
      bottom: r.bottom,
      bar: document.querySelector('.topbar')!.getBoundingClientRect().bottom,
      scrollY: window.scrollY,
    };
  });
}

test('keyboard focus never ends up under the sticky top bar (WCAG 2.4.11)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/nirvana/en/');
  await page.locator('.add-trigger').focus();
  const walk = async (steps: number) => {
    const hidden: string[] = [];
    let lastMainScroll: number | null = null;
    for (let i = 0; i < steps; i++) {
      await page.keyboard.press('Shift+Tab');
      const f = await focusedBox(page);
      if (!f) break;
      if (!f.inMain) break; // reached the bar
      if (f.top < f.bar - 1) hidden.push(`${f.name} ${Math.round(f.top)} < ${Math.round(f.bar)}`);
    }
    return hidden;
  };
  expect(await walk(40)).toEqual([]);

  // edit mode: three controls per row
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('#add-input').focus();
  expect(await walk(90)).toEqual([]);

  // the skip link lands below the bar too
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 600));
  await page.locator('.skip-link').focus();
  await page.keyboard.press('Enter');
  const tab = await page.locator('#tab-check').boundingBox();
  const bar = await page.locator('.topbar').boundingBox();
  expect(tab!.y).toBeGreaterThanOrEqual(bar!.y + bar!.height - 1);

  // focus moving within the (sticky) bar never scrolls the page
  await page.evaluate(() => window.scrollTo(0, 800));
  const y = await page.evaluate(() => window.scrollY);
  await page.locator('.lang-btn').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  expect(await page.evaluate(() => window.scrollY)).toBe(y);
  await page.locator('.lang-btn').click();
  await expect(page.locator('#lang-list a[aria-current="true"]')).toBeFocused(); // the menu is open
  await page.keyboard.press('Escape');
  await expect(page.locator('.lang-btn')).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(y);
});

test('English counts use singular and plural forms', async ({ page }) => {
  await page.goto('/nirvana/en/');
  await page.locator('label.check').first().click();
  await page.getByRole('tab', { name: 'Review' }).click();
  await expect(page.locator('.stat', { hasText: 'Current streak' }).locator('dd')).toHaveText('1 day');
  await expect(page.locator('.stat', { hasText: 'Best streak' }).locator('dd')).toHaveText('1 day');
  await expect(page.locator('#panel-history .hint')).toHaveText('Based on the 1 recorded day in the last 30 days');

  await page.locator('.topbar [aria-haspopup="dialog"]').click();
  await page.locator('dialog.sheet input[type=file]').setInputFiles({
    name: 'nirvana.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ app: 'nirvana', version: 1, entries: [['n:2026-11-01', 22, Date.now() - 5000]] })),
  });
  await expect(page.locator('.toast-msg', { hasText: 'Imported' })).toHaveText('Imported 1 entry');
});

test.describe('a visitor whose browser is in English, on the Korean page', () => {
  test.use({ locale: 'en-US' });

  test('the language suggestion is marked as English, Korean text breaks between words', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/nirvana/ko/');
    const toast = page.locator('.toast', { hasText: 'This page is also available in English' });
    await expect(toast).toBeVisible();
    await expect(toast).toHaveAttribute('lang', 'en');
    await expect(toast.getByRole('button', { name: 'Dismiss' })).toBeVisible();
    await expect(toast.getByRole('button', { name: 'View in English' })).toBeVisible();
    expect(await page.locator('html').getAttribute('lang')).toBe('ko');

    const wordBreak = (selector: string) => page.locator(selector).first().evaluate((e) => getComputedStyle(e).wordBreak);
    expect(await wordBreak('.item-desc')).toBe('keep-all');
    expect(await wordBreak('.footer-langs a[lang="ja"]')).toBe('normal');
    expect(await wordBreak('.toast')).toBe('normal');
    // and nothing overflows the narrow screen
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});

test('text without layout (crawlers, extractors) keeps words apart; the source code and dark colours are declared', async ({ page }) => {
  const html = await (await page.request.get('/nirvana/en/')).text();
  await page.goto('/nirvana/en/');
  const text = await page.evaluate((html) => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const t = (s: string) => doc.querySelector(s)?.textContent?.replace(/\s+/g, ' ').trim();
    return {
      h1: t('h1'),
      item: t('.item-text'),
      tabs: t('[role="tablist"]'),
      date: t('h2.date-full'),
      term: t('.path-term dt'),
      footer: t('.site-footer'),
    };
  }, html);
  expect(text).toEqual({
    h1: 'Nirvana Eightfold Path & habit reflection',
    item: 'Right View See things as they truly are, without prejudice',
    tabs: 'Check Review',
    date: 'Today',
    term: 'Right View sammā-diṭṭhi',
    footer: expect.stringMatching(/Nirvana Privacy Source code \(GitHub\) 日本語 简体中文 한국어 Tiếng Việt$/),
  });
  // the footer's language links are visibly apart, too
  const gaps = await page.locator('.footer-langs a').evaluateAll((els) =>
    els.slice(1).map((e, i) => e.getBoundingClientRect().left - els[i]!.getBoundingClientRect().right),
  );
  for (const g of gaps) expect(g).toBeGreaterThanOrEqual(8);

  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]*)<\/script>/)![1]!) as { '@graph': Record<string, unknown>[] };
  const app = ld['@graph'].find((n) => n['@type'] === 'WebApplication')!;
  const source = ld['@graph'].find((n) => n['@type'] === 'SoftwareSourceCode')!;
  expect(app.codeRepository).toBeUndefined();
  expect(source.codeRepository).toBe('https://github.com/GitHub30/nirvana');
  expect(source.targetProduct).toEqual({ '@id': app['@id'] });

  const manifest = (await (await page.request.get('/nirvana/manifest-en.webmanifest')).json()) as Record<string, unknown>;
  expect(manifest.background_color).toBe('#f6f2ea');
  expect(manifest.color_scheme_dark).toEqual({ background_color: '#141210', theme_color: '#141210' });
});

test.describe('One Tap', () => {
  const PROMPT_GSI =
    'window.google={accounts:{id:{initialize(){},prompt(){window.__prompted=(window.__prompted||0)+1},renderButton(){},disableAutoSelect(){},cancel(){}}}};';
  const prompted = (page: Page) => page.evaluate(() => (window as unknown as { __prompted?: number }).__prompted ?? 0);

  test('waits for a pause in the visitor’s input', async ({ page }) => {
    await page.route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: PROMPT_GSI }));
    await page.clock.install();
    await page.goto('/nirvana/');
    for (let i = 0; i < 3; i++) {
      await page.locator('label.check').nth(i).click();
      await page.clock.runFor(2000); // still ticking boxes
      expect(await prompted(page)).toBe(0);
    }
    await page.clock.runFor(1500);
    await expect.poll(() => prompted(page)).toBe(1);
  });

  test('is not shown over the settings sheet, which has the sign-in button', async ({ page }) => {
    await page.route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: PROMPT_GSI }));
    await page.clock.install();
    await page.goto('/nirvana/');
    await page.locator('.topbar [aria-haspopup="dialog"]').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.clock.runFor(5000);
    await expect.poll(() => page.evaluate(() => typeof (window as unknown as { google?: unknown }).google)).toBe('object');
    expect(await prompted(page)).toBe(0);
  });
});
