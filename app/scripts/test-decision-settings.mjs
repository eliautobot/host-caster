// Offline built-UI smoke test. No server/port, real accounts, providers, or network.
// node scripts/test-decision-settings.mjs [built app directory]
import { chromium, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
const root = resolve(process.argv[2] || 'dist'),
  origin = 'https://radio.test';
const mime = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 840 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    let alwaysInterrupt = true;
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', async (r) => {
      const u = new URL(r.request().url());
      if (u.hostname === 'decisions.test' && u.pathname === '/v1/decisions')
        return r.fulfill({
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({
            answers: [
              {
                name: 'recipient',
                type: 'choice',
                choice: !alwaysInterrupt && String(r.request().postData()).includes('Everyone listening') ? 'none' : 'h1',
              },
            ],
          }),
        });
      if (u.origin !== origin || u.pathname.startsWith('/api/'))
        return r.fulfill({ status: 404, body: '{}', contentType: 'application/json' });
      const f = resolve(root, '.' + (u.pathname === '/' ? '/index.html' : u.pathname));
      if (!f.startsWith(root + sep)) return r.abort();
      try {
        await r.fulfill({ body: await readFile(f), contentType: mime[extname(f)] || 'application/octet-stream' });
      } catch {
        await r.fulfill({ status: 404, body: '' });
      }
    });
    await page.goto(origin + '/#/settings/decisions');
    await page.getByRole('button', { name: 'Add decision model' }).click();
    await page.getByLabel('Provider protocol').selectOption('compatible');
    await page.getByLabel('Connection name').fill('Local studio');
    await page.getByLabel('Server base URL', { exact: false }).fill('https://decisions.test/v1');
    await page.getByLabel('Model ID').fill('studio-router');
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'missed: question for listeners' })).toBeVisible();
    alwaysInterrupt = false;
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Test passed' })).toBeVisible();
    await page.getByRole('button', { name: 'Save and use' }).click();
    const active = page.getByLabel('Active decision model');
    await expect(active.locator('option:checked')).toHaveText('Local studio');
    await page.reload();
    await expect(active.locator('option:checked')).toHaveText('Local studio');
    await active.selectOption('off');
    await expect(active.locator('option:checked')).toHaveText('Local rules only');
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(active.locator('option', { hasText: 'Local studio' })).toHaveCount(0);
    if (errors.length) throw Error(errors.join('; '));
    console.log(width + 'px: add, endpoint test, activate, reload, switch off and remove passed');
    await ctx.close();
  }
} finally {
  await browser.close();
}
