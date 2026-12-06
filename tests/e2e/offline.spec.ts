import { expect, test } from '@playwright/test';

/**
 * The service worker: the app works offline from the build it cached, and a cached file that
 * was changed (another page on the same github.io origin can write into the cache) is never served.
 */
test.use({ serviceWorkers: 'allow' });

const NOOP_GSI = 'window.google={accounts:{id:{initialize(){},prompt(){},renderButton(){},disableAutoSelect(){},cancel(){}}}};';

test('works offline and never serves a tampered cache entry', async ({ page, context }) => {
  await context.route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: NOOP_GSI }));
  await page.goto('/nirvana/');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  // another page of the origin replaces the app's script in the cache
  const script = await page.evaluate(async () => {
    const name = (await caches.keys()).find((n) => n.startsWith('nirvana-'))!;
    const cache = await caches.open(name);
    const url = (await cache.keys()).map((r) => r.url).find((u) => /\/assets\/index-[^/]+\.js$/.test(u))!;
    await cache.put(url, new Response("document.documentElement.dataset.pwned='1'", { headers: { 'Content-Type': 'text/javascript' } }));
    return url;
  });
  await page.reload();
  await page.locator('label.check').first().click();
  await expect(page.getByRole('checkbox').first()).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.dataset.pwned)).toBeUndefined();
  // the bad copy was replaced with the real one
  expect(await page.evaluate(async (url) => (await (await caches.match(url))!.text()).includes('pwned'), script)).toBe(false);

  // offline: pages come from the build, also without the trailing slash
  await context.setOffline(true);
  await page.goto('/nirvana/en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('checkbox')).toHaveCount(22);
  await expect(page.getByRole('checkbox').first()).toBeChecked(); // the data is local
  // pages fetched online were not stored, so nothing but the build can be served offline
  const tampered = await page.evaluate(async () => {
    const name = (await caches.keys()).find((n) => n.startsWith('nirvana-'))!;
    const cache = await caches.open(name);
    const url = new URL('/nirvana/ko/', location.href).href;
    await cache.put(url, new Response('<!doctype html><title>PWNED</title><p>PWNED</p>', { headers: { 'Content-Type': 'text/html' } }));
    return url;
  });
  await page.goto(tampered);
  await expect(page).not.toHaveTitle('PWNED');
  await expect(page.getByRole('checkbox')).toHaveCount(22);
  await context.setOffline(false);
});
