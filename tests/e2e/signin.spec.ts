import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { handle } from '../../worker/src/index';
import { GOOGLE_JWKS_URL, resetGoogleKeyCache } from '../../worker/src/google';
import type { Env } from '../../worker/src/types';
import { createTestD1 } from '../../worker/test/d1';

/** Users tap the whole row (the label); the native checkbox itself is visually hidden. */
async function tick(page: Page, index: number): Promise<void> {
  const box = page.getByRole('checkbox').nth(index);
  const before = await box.isChecked();
  await page.locator('label.check').nth(index).click();
  await expect(box).toBeChecked({ checked: !before });
}


/**
 * Sign-in and sync end to end: the real app (built pages) talks to the real Worker code,
 * which runs inside the test process on SQLite. Google's script is replaced by a stand-in
 * that hands over an ID token signed with a test key (the Worker fetches the matching JWKS).
 */

const API = 'https://nirvana-api.6j.workers.dev';
const CLIENT_ID = '628607829305-vaq4a7km6nbpht6jgoll3h6m8t5uhe21.apps.googleusercontent.com';

const FAKE_GSI = `(() => {
  let cfg = null;
  window.google = { accounts: { id: {
    initialize(c) { cfg = c; },
    prompt() {},
    renderButton(el) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'Sign in with Google (test)';
      b.onclick = () => cfg.callback({ credential: window.__credential });
      el.appendChild(b);
    },
    disableAutoSelect() { window.__autoSelectDisabled = true; },
    cancel() {},
  } } };
})();`;

const b64url = (data: string | Uint8Array) => Buffer.from(data).toString('base64url');
let keys: CryptoKeyPair;
let env: Env & { DB: ReturnType<typeof createTestD1> };

test.beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === GOOGLE_JWKS_URL) return new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'test', alg: 'RS256' }] }), { headers: { 'Content-Type': 'application/json' } });
    return realFetch(input, init);
  }) as typeof fetch;
  resetGoogleKeyCache();
});

test.beforeEach(() => {
  env = { DB: createTestD1(), SESSION_SECRET: 'e2e-secret-'.repeat(4), GOOGLE_CLIENT_ID: CLIENT_ID, ALLOWED_ORIGINS: 'http://localhost:4173' };
});

async function idToken(sub: string, name: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', kid: 'test', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub, name, email: `${sub}@example.com`, email_verified: true, iat: now, exp: now + 3600 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

async function wire(context: BrowserContext, sub: string, name: string): Promise<void> {
  const credential = await idToken(sub, name);
  await context.addInitScript((c) => ((window as unknown as { __credential: string }).__credential = c), credential);
  await context.route('https://accounts.google.com/gsi/client**', (route) => route.fulfill({ contentType: 'text/javascript', body: FAKE_GSI }));
  await context.route(`${API}/**`, async (route) => {
    const r = route.request();
    const headers = Object.fromEntries(Object.entries(await r.allHeaders()).filter(([k]) => !k.startsWith(':')));
    const raw = ['GET', 'HEAD', 'OPTIONS'].includes(r.method()) ? null : r.postDataBuffer();
    const body = raw ? new Uint8Array(raw) : undefined;
    const res = await handle(new Request(r.url(), { method: r.method(), headers, body }), env);
    await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
  });
}

async function signIn(page: Page): Promise<void> {
  await page.locator('.topbar [aria-haspopup="dialog"]').click();
  await page.getByRole('button', { name: 'Sign in with Google (test)' }).click();
  await expect(page.locator('.toast').filter({ hasText: 'としてログインしました' })).toBeVisible();
  await expect(page.locator('.sync-status')).toContainText(/同期/);
  await page.keyboard.press('Escape');
}

/** Waits until the server holds `value` for the check of item `id` today. */
async function serverHasCheck(id: string, value: number): Promise<void> {
  await expect
    .poll(() => (env.DB.raw.prepare("SELECT v FROM kv WHERE k LIKE 'c:%:' || ?").get(id) as { v?: string } | undefined)?.v, { timeout: 15_000 })
    .toBe(String(value));
}

test('sign in on two devices, sync both ways, sign out, delete cloud data', async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  await wire(ctxA, '111', 'Alice');
  await wire(ctxB, '111', 'Alice');
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();

  // device A: offline-first edits before signing in are uploaded after sign-in
  await a.goto('/nirvana/');
  await tick(a, 0);
  await signIn(a);
  await expect(a.locator('.topbar .avatar')).toBeVisible();
  await serverHasCheck('d01', 1);
  expect(JSON.stringify(env.DB.raw.prepare('SELECT * FROM users').all())).not.toContain('Alice');

  // device B gets it, edits something; A receives that on its next sync
  await b.goto('/nirvana/');
  await signIn(b);
  await expect(b.getByRole('checkbox').nth(0)).toBeChecked();
  await tick(b, 5);
  await serverHasCheck('d06', 1);
  await a.locator('.topbar [aria-haspopup="dialog"]').click();
  await a.getByRole('button', { name: '今すぐ同期' }).click();
  await a.keyboard.press('Escape');
  await expect(a.getByRole('checkbox').nth(5)).toBeChecked();

  // sign out keeps local data and disables automatic sign-in
  await a.locator('.topbar [aria-haspopup="dialog"]').click();
  await a.getByRole('button', { name: 'ログアウト' }).click();
  await expect(a.locator('.topbar .pill-btn')).toBeVisible();
  await a.keyboard.press('Escape');
  await expect(a.getByRole('checkbox').nth(5)).toBeChecked();
  expect(await a.evaluate(() => (window as unknown as { __autoSelectDisabled?: boolean }).__autoSelectDisabled)).toBe(true);
  // ...and ends A's session on the server too (B's keeps working)
  await expect.poll(() => (env.DB.raw.prepare('SELECT count(*) AS n FROM revoked').get() as { n: number }).n).toBe(1);

  // A signs in again (a deliberate sign-in)
  await signIn(a);

  // B deletes the cloud copy: nothing is left on the server, B keeps its local data
  b.on('dialog', (d) => d.accept());
  await b.locator('.topbar [aria-haspopup="dialog"]').click();
  await b.getByRole('button', { name: 'クラウドのデータを削除' }).click();
  await expect(b.locator('.toast').filter({ hasText: 'クラウドのデータを削除しました' })).toBeVisible();
  expect(env.DB.raw.prepare('SELECT count(*) AS n FROM kv').get()).toEqual(expect.objectContaining({ n: 0 }));
  expect(env.DB.raw.prepare('SELECT count(*) AS n FROM users').get()).toEqual(expect.objectContaining({ n: 0 }));
  await b.keyboard.press('Escape');
  await expect(b.getByRole('checkbox').nth(5)).toBeChecked();

  // A learns of it at its next sync: signed out (not "session expired"), keeps its records, and is not
  // signed in again by itself, which would upload them all again
  await a.locator('.topbar [aria-haspopup="dialog"]').click();
  await a.getByRole('button', { name: '今すぐ同期' }).click();
  await expect(a.locator('.toast').filter({ hasText: '別の端末でクラウドのデータが削除された' })).toBeVisible();
  await expect(a.locator('.topbar .pill-btn')).toBeVisible();
  expect(await a.evaluate(() => localStorage.getItem('nirvana:signedOut'))).not.toBeNull();
  await a.keyboard.press('Escape');
  await expect(a.getByRole('checkbox').nth(5)).toBeChecked();
  expect(env.DB.raw.prepare('SELECT count(*) AS n FROM users').get()).toEqual(expect.objectContaining({ n: 0 }));

  await ctxA.close();
  await ctxB.close();
});
