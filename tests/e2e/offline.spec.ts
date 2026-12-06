import { expect, test, type Page } from '@playwright/test';

/**
 * The service worker: the app works offline from the build it cached, and a cached file that
 * was changed (another page on the same github.io origin can write into the cache, or empty it)
 * is never served: neither changed bytes nor the same bytes stored with other headers.
 */
test.use({ serviceWorkers: 'allow' });

const NOOP_GSI = 'window.google={accounts:{id:{initialize(){},prompt(){},renderButton(){},disableAutoSelect(){},cancel(){}}}};';

async function controlled(page: Page) {
  await page.context().route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: NOOP_GSI }));
  await page.goto('/nirvana/');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}

/** What another page of the origin could do: store `body` (default: the cached bytes) with `init` under `path`. */
function overwrite(page: Page, path: string | RegExp, body: string | null, init: ResponseInit) {
  return page.evaluate(
    async ({ source, flags, body, init }) => {
      const name = (await caches.keys()).find((n) => n.startsWith('nirvana-'))!;
      const cache = await caches.open(name);
      const re = new RegExp(source, flags);
      const req = (await cache.keys()).find((r) => re.test(new URL(r.url).pathname))!;
      const bytes = body ?? (await (await cache.match(req))!.arrayBuffer());
      await cache.put(req, new Response(bytes, init));
      return req.url;
    },
    { source: typeof path === 'string' ? `^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$` : path.source, flags: '', body, init },
  );
}

/** Waits until the cache holds an intact copy of `path` (the worker stores copies in the background). */
async function cachedIntact(page: Page, path: string, marker: string) {
  await expect
    .poll(() =>
      page.evaluate(
        async ({ path, marker }) => {
          const res = await caches.match(new URL(path, location.href).href);
          return !!res && (await res.text()).includes(marker);
        },
        { path, marker },
      ),
    )
    .toBe(true);
}

test('works offline and never serves a tampered cache entry', async ({ page, context }) => {
  await controlled(page);

  // another page of the origin replaces the app's script in the cache
  const script = await overwrite(page, /\/assets\/index-[^/]+\.js$/, "document.documentElement.dataset.pwned='1'", {
    headers: { 'Content-Type': 'text/javascript' },
  });
  await page.reload();
  await page.locator('label.check').first().click();
  await expect(page.getByRole('checkbox').first()).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.dataset.pwned)).toBeUndefined();
  // the bad copy was replaced with the real one
  await cachedIntact(page, new URL(script).pathname, 'createElement');

  // the same bytes stored again with a type a module script is refused with: still the app
  await overwrite(page, /\/assets\/index-[^/]+\.js$/, null, { status: 404, headers: { 'Content-Type': 'text/plain' } });
  await page.reload();
  await expect(page.getByRole('checkbox').first()).toBeChecked();

  // offline: pages come from the build, also without the trailing slash and as index.html
  await context.setOffline(true);
  await page.goto('/nirvana/en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('checkbox')).toHaveCount(22);
  await expect(page.getByRole('checkbox').first()).toBeChecked(); // the data is local
  await page.goto('/nirvana/zh/index.html');
  await expect(page.locator('html')).toHaveAttribute('data-lang', 'zh');
  await expect(page.getByRole('checkbox')).toHaveCount(22);

  // a page's own bytes, stored as text and with a redirect: served as the built page all the same
  await overwrite(page, '/nirvana/vi/', null, { headers: { 'Content-Type': 'text/plain', Refresh: '0; url=/elsewhere/' } });
  await page.goto('/nirvana/vi/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'vi');
  await expect(page.getByRole('checkbox')).toHaveCount(22);
  expect(new URL(page.url()).pathname).toBe('/nirvana/vi/');

  // a page replaced by another one is not served (the start page stands in for it)
  const ko = await overwrite(page, '/nirvana/ko/', '<!doctype html><title>PWNED</title><p>PWNED</p>', { headers: { 'Content-Type': 'text/html' } });
  await page.goto(ko);
  await expect(page).not.toHaveTitle('PWNED');
  await expect(page.getByRole('checkbox')).toHaveCount(22);

  // back online, the page is stored again from the network, so it works offline again
  await context.setOffline(false);
  await page.goto('/nirvana/ko/');
  await cachedIntact(page, '/nirvana/ko/', 'lang="ko"');
  await context.setOffline(true);
  await page.goto('/nirvana/ko/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await context.setOffline(false);
});

test('a cache emptied by another page of the origin fills again online, and works offline after that', async ({ page, context }) => {
  await controlled(page);
  // e.g. another project's worker that deletes every cache but its own
  await page.evaluate(async () => Promise.all((await caches.keys()).map((n) => caches.delete(n))));
  await page.reload();
  await expect(page.getByRole('checkbox')).toHaveCount(22);
  await cachedIntact(page, '/nirvana/', 'lang="ja"');
  const script = await page.evaluate(() => (document.querySelector('script[type=module][src]') as HTMLScriptElement).src);
  await cachedIntact(page, new URL(script).pathname, 'createElement');

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await page.locator('label.check').first().click();
  await expect(page.getByRole('checkbox').first()).toBeChecked();
  // a page that is not built is not stood in for: offline it fails as without the worker
  await expect(page.goto('/nirvana/sitemap.xml')).rejects.toThrow();
  await context.setOffline(false);
});
