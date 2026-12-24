// Run on the production browser build: node e2e/task-sync.e2e.mjs <dist>
// Real UI, confirmations and server. All accounts and records are disposable.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { loadConfig } from '../../server/src/config.js';
import { createServer } from '../../server/src/index.js';
import { startFakeNotion, todo } from '../../server/test/fake-notion.js';

const fake = await startFakeNotion();
const id = fake.addPage('Errands', [todo('Call Sam'), todo('Get bread')]);
const [sam, bread] = fake.pages.get(id).blocks;
const config = { ...loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), 'hc-linked-')), APP_DIST: resolve(process.argv[2] ?? 'dist'), CHATGPT_PLAN: '0', ...fake.env }) };
const server = await createServer(config, { logger: false });
const base = await server.listen({ host: '127.0.0.1', port: 0 });
config.publicUrl = base;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
page.setDefaultTimeout(7500);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.route('**/*', (route) => [base, fake.base].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
const button = (name, within = page) => within.getByRole('button', { name, exact: true });
const card = page.locator('.aw-action');
const row = (what) => page.locator('.aw-li').filter({ has: page.locator('.aw-li__what', { hasText: what }) });
try {
  await page.goto(`${base}/#/welcome`);
  await button('Skip setup').click();
  const status = await page.evaluate(async () => (await fetch('/api/auth/local/signup', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-hostcaster': '1' },
    body: JSON.stringify({ name: 'Sam', email: 'tester@example.com', password: 'disposable account test' }),
  })).status);
  expect(status).toBe(201);
  await page.goto(`${base}/#/settings/connections`);
  await page.reload();
  await button('Connect Notion').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox', { name: /Errands/ }).click();
  await button('Save', dialog).click();
  await dialog.waitFor({ state: 'hidden' });
  const manage = page.getByRole('switch', { name: /Manage existing tasks/ });
  await expect(manage).not.toBeChecked();
  await manage.click();
  await expect(manage).toBeChecked();
  await expect(page.locator('[data-tool="notion_task_complete"]')).toHaveAttribute('data-ok', '1');
  await page.goto(`${base}/#/list`);
  await button('Done: Call Sam').click();
  await expect(card).toContainText('Mark "Call Sam" done in Notion');
  expect(sam.to_do.checked).toBe(false);
  await button('No', card).click();
  await expect(card).toContainText('nothing changed');
  await button('Done: Call Sam').click();
  await button('Yes', card).click();
  await expect(card).toContainText('marked complete in Notion');
  expect(sam.to_do.checked).toBe(true);
  await button('Undo', card).click();
  await expect(card).toContainText('Undone');
  expect(sam.to_do.checked).toBe(false);
  await button('Dismiss', row('Get bread')).click();
  await expect(row('Get bread')).toHaveCount(0);
  expect(bread.in_trash || bread.to_do.checked).toBe(false);
  await button('Manage in Notion', row('Call Sam')).click();
  await dialog.getByLabel('Task name').fill('Call Pat');
  await dialog.getByLabel('Due date').fill('2027-06-22');
  await button('Update in Notion', dialog).click();
  await button('Yes', card).click();
  await expect(card).toContainText('updated Call Pat in Notion');
  expect(sam.to_do.rich_text[0].text.content).toBe('Call Pat');
  expect(sam.to_do.rich_text.at(-1).mention.date.start).toBe('2027-06-22');
  await page.reload();
  await expect(row('Call Pat')).toBeVisible();
  await expect(row('Get bread')).toHaveCount(0);
  await button('Manage in Notion', row('Call Pat')).click();
  await button('Delete from Notion…', dialog).click();
  await expect(card).toContainText('trash');
  expect(sam.in_trash).toBe(false);
  await button('Yes', card).click();
  await expect(row('Call Pat')).toHaveCount(0);
  expect(sam.in_trash).toBe(true);
  expect(errors).toEqual([]);
  console.log('PASS: opt-in, decline, complete, undo, local dismiss, rename, due date, reload and confirmed trash on phone width');
} catch (err) {
  console.error(errors, (await page.locator('body').innerText()).slice(-1300));
  throw err;
} finally {
  await browser.close();
  await server.close();
  await fake.close();
}
