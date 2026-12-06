import { expect, type Frame, type Page, type Route, test } from '@playwright/test';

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

  // ... also when Korean is the saved language and the Korean page is opened from a link on another page
  // of the site (a page opened that way was chosen, and its language is saved): the stand-in is shown
  // once, not "redirected" to its own address over and over, and it does not change the saved language
  await page.evaluate(() => localStorage.setItem('nirvana:lang', 'ko'));
  await page.goto('/nirvana/en/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  let navigations = 0;
  const count = (f: Frame) => {
    if (f === page.mainFrame()) navigations++;
  };
  page.on('framenavigated', count);
  await page.locator('.footer-langs a[lang="ko"]').click();
  await expect(page).toHaveURL(/\/nirvana\/ko\/$/);
  await expect(page.getByRole('checkbox')).toHaveCount(22);
  await page.waitForTimeout(1000);
  page.off('framenavigated', count);
  expect(navigations).toBe(1);
  await expect(page.locator('html')).toHaveAttribute('data-lang', 'ja');
  expect(await page.evaluate(() => document.referrer)).toMatch(/\/nirvana\/en\/$/);
  expect(await page.evaluate(() => localStorage.getItem('nirvana:lang'))).toBe('ko');
  await page.evaluate(() => localStorage.removeItem('nirvana:lang'));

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

/** "Is this script part of your build?", asked of the worker in control (as the page does when one takes over). */
function askBuilt(page: Page, data: unknown) {
  return page.evaluate(
    (data) =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = (e) => resolve(e.data);
        setTimeout(() => resolve('no answer'), 2000);
        navigator.serviceWorker.controller!.postMessage(data, [port2]);
      }),
    data,
  );
}

const UPDATE = '新しいバージョンがあります';

test('a new worker of the build the page already runs does not offer a reload', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __cc: number }).__cc = 0;
    navigator.serviceWorker?.addEventListener('controllerchange', () => (window as unknown as { __cc: number }).__cc++);
  });
  await controlled(page);
  const entry = await page.evaluate(() => new URL((document.querySelector('script[type=module][src]') as HTMLScriptElement).src).pathname);
  expect(await askBuilt(page, { type: 'built?', path: entry })).toBe(true);
  expect(await askBuilt(page, { type: 'built?', path: '/nirvana/assets/index-older.js' })).toBe(false);
  expect(await askBuilt(page, { type: 'built?', path: '__proto__' })).toBe(false);
  expect(await askBuilt(page, { type: 'built?', path: 42 })).toBe('no answer');

  // the same build under another script address: a new worker that takes over this page (as after a
  // deploy, when the page itself already came from the network)
  await page.evaluate(() => navigator.serviceWorker.register('/nirvana/sw.js?same-build', { scope: '/nirvana/' }));
  await expect.poll(() => page.evaluate(() => (window as unknown as { __cc: number }).__cc)).toBe(1);
  await page.waitForTimeout(500);
  await expect(page.getByText(UPDATE)).toHaveCount(0);
});

test('a page that runs another build than the worker that takes over is offered a reload', async ({ page, context }) => {
  await context.route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: NOOP_GSI }));
  // this page runs the app from an address the build does not have (as an older build would)
  let entry = '';
  await context.route('**/nirvana/assets/older-build.js', async (route) => {
    const res = await route.fetch({ url: new URL(entry, route.request().url()).href });
    await route.fulfill({ response: res });
  });
  await context.route(/\/nirvana\/$/, async (route) => {
    if (!route.request().isNavigationRequest()) return route.fallback();
    const res = await route.fetch();
    const html = await res.text();
    entry = html.match(/<script type="module" src="([^"]+)"/)![1]!;
    await route.fulfill({ response: res, body: html.replace(entry, '/nirvana/assets/older-build.js') });
  });
  await page.goto('/nirvana/');
  await expect(page.getByRole('checkbox')).toHaveCount(22);
  // first visit: the worker installs and takes over, and its build does not have this page's script
  await expect(page.getByText(UPDATE)).toBeVisible();
});

/** The service worker registered for the app: none, one installing, or an active one. */
function workerState(page: Page) {
  return page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/nirvana/');
    return reg?.installing || reg?.waiting ? 'installing' : reg?.active ? 'active' : 'none';
  });
}

test('pages rewritten on the way (a filter that injects into every page) do not make every load download everything again', async ({ page, context }) => {
  await context.route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: NOOP_GSI }));
  // what such a filter does to every page it passes on
  await context.route('**/nirvana/**', async (route) => {
    const res = await route.fetch();
    if (!(res.headers()['content-type'] ?? '').includes('text/html')) return route.fulfill({ response: res });
    return route.fulfill({ response: res, body: (await res.text()).replace('</head>', '<!-- injected on the way --></head>') });
  });
  // a page the app never opens by itself: only the worker's install fetches it
  let installs = 0;
  context.on('request', (req) => {
    if (new URL(req.url()).pathname === '/nirvana/zh/') installs++;
  });
  /** Waits for install number `n` to end; then whether a worker is active. */
  const install = async (n: number) => {
    await expect.poll(() => installs).toBe(n);
    await expect.poll(() => workerState(page)).not.toBe('installing');
    return workerState(page);
  };

  // right after a deploy, files can differ for a while (the server or a cached copy is not this version yet):
  // the worker is not installed then, and the next load tries again
  /** When the worker first saw the files differ (it keeps that time while it is not installed); `set` changes it. */
  const differsSince = (set?: number) =>
    page.evaluate(async (set) => {
      const name = (await caches.keys()).find((n) => n.startsWith('nirvana-'))!;
      const cache = await caches.open(name);
      const marker = (await cache.keys()).find((r) => new URL(r.url).pathname === '/nirvana/sw-differs')!;
      if (set !== undefined) await cache.put(marker, new Response(String(set)));
      return Number(await (await cache.match(marker))!.text());
    }, set);
  await page.goto('/nirvana/');
  expect(await install(1)).toBe('none');
  const since = await differsSince();
  expect(since).toBeGreaterThan(Date.now() - 5 * 60_000);
  await page.reload();
  expect(await install(2)).toBe('none');
  expect(await differsSince()).toBe(since); // the first time, not the latest

  // once they have differed for 10 minutes they differ for good, but not if the server has moved on to
  // another version of the worker
  await differsSince(Date.now() - 11 * 60_000);
  // (the worker asks for sw.js itself; the browser's request for the worker's script says what it is for)
  const movedOn = (route: Route) =>
    route.request().headers()['service-worker'] === 'script'
      ? route.fallback()
      : route.fulfill({ contentType: 'text/javascript', body: '/* another version */' });
  await context.route('**/nirvana/sw.js*', movedOn);
  await page.reload();
  expect(await install(3)).toBe('none');
  await context.unroute('**/nirvana/sw.js*', movedOn);
  await page.reload();
  expect(await install(4)).toBe('active');

  for (let i = 0; i < 2; i++) {
    await page.reload();
    await expect(page.getByRole('checkbox')).toHaveCount(22);
  }
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  expect(installs).toBe(4);
  // the rewritten pages are not kept (they are not what was built); the app's script is
  expect(await page.evaluate(async () => !!(await caches.match('/nirvana/zh/')))).toBe(false);
  const script = await page.evaluate(() => (document.querySelector('script[type=module][src]') as HTMLScriptElement).src);
  expect(await page.evaluate(async (src) => !!(await caches.match(src)), script)).toBe(true);
  expect(await page.evaluate(async () => !!(await caches.match('/nirvana/sw-differs')))).toBe(false);
});

test('a file the server cannot give while a new version installs: the version in control stays, with its copies', async ({ page, context }) => {
  await controlled(page);
  const entry = await page.evaluate(() => new URL((document.querySelector('script[type=module][src]') as HTMLScriptElement).src).pathname);
  // e.g. a 503 from the CDN right after a deploy, for the new worker's fetch of the app's script
  await context.route(`**${entry}`, (route) => (route.request().serviceWorker() ? route.fulfill({ status: 503, body: 'busy' }) : route.fallback()));
  const outcome = await page.evaluate(() =>
    navigator.serviceWorker.register('/nirvana/sw.js?next', { scope: '/nirvana/' }).then(
      (reg) =>
        new Promise<string>((resolve) => {
          const worker = reg.installing;
          if (!worker) return resolve('no install');
          worker.addEventListener('statechange', () => {
            if (worker.state === 'redundant' || worker.state === 'activated') resolve(worker.state);
          });
        }),
    ),
  );
  expect(outcome).toBe('redundant');
  expect(await page.evaluate(() => new URL(navigator.serviceWorker.controller!.scriptURL).search)).toBe('');

  // offline, the app runs from the copies of the version in control
  await context.setOffline(true);
  await page.reload();
  await page.locator('label.check').first().click();
  await expect(page.getByRole('checkbox').first()).toBeChecked();
  await context.setOffline(false);
});
