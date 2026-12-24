// Run on the production browser build: node e2e/connected.e2e.mjs <dist>
// Real UI, confirmations and server. All accounts and records are disposable.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { loadConfig } from '../../server/src/config.js';
import { createServer } from '../../server/src/index.js';
import { startFakeConnectedAuth } from '../../server/test/fake-connected-auth.js';
import { startConnectedProviders } from '../../server/test/fake-connected-providers.js';

const fake = await startFakeConnectedAuth();
const data = await startConnectedProviders();
const { msTasks, tdTasks, writes } = data.state;
const config = { ...loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), 'hc-connected-')), APP_DIST: resolve(process.argv[2] ?? 'dist'),
  CHATGPT_PLAN: '0', ...fake.env, MICROSOFT_API_BASE: data.baseUrl + '/v1.0', TODOIST_API_BASE: data.baseUrl + '/api/v1' }) };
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
  const toggle = (name) => page.getByRole('switch', { name: new RegExp(name, 'i') });
  const consent = async (name) => {
    const box = toggle(name);
    await expect(box).not.toBeChecked();
    await box.click();
    await expect(box).toBeChecked({ timeout: 12000 });
    console.log('Connected:', name);
  };
  const can = (tool, on) => expect(page.locator(`[data-tool="${tool}"]`)).toHaveAttribute('data-ok', on ? '1' : '0');
  await consent('Read Microsoft To Do tasks');
  await can('microsoft_task_complete', false);
  await consent('Manage Microsoft To Do tasks');
  await can('microsoft_task_complete', true);
  await consent('Read Outlook Calendar');
  await can('outlook_add', false);
  await consent('Manage Outlook appointments');
  await can('outlook_add', true);
  await consent('Read Todoist tasks');
  await can('todoist_task_complete', false);
  await consent('Manage Todoist tasks');
  await can('todoist_task_complete', true);
  await can('microsoft_task_complete', true);
  await can('outlook_add', true);
  const tasks = page.getByLabel('Default task service');
  const calendar = page.getByLabel('Default calendar');
  await tasks.selectOption('todoist');
  await expect(tasks).toHaveValue('todoist');
  await calendar.selectOption('outlook');
  await expect(calendar).toHaveValue('outlook');
  await page.reload();
  await expect(tasks).toHaveValue('todoist');
  await expect(calendar).toHaveValue('outlook');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.goto(`${base}/#/list`);
  await button('Done: Prepare report').click();
  await expect(card).toContainText('Microsoft To Do');
  expect(writes).toHaveLength(0);
  await button('No', card).click();
  await expect(card).toContainText('nothing changed');
  expect(writes).toHaveLength(0);
  await button('Done: Prepare report').click();
  await button('Yes', card).click();
  await expect.poll(() => msTasks[0].status).toBe('completed');
  await button('Undo', card).click();
  await expect(card).toContainText('Undone');
  expect(msTasks[0].status).not.toBe('completed');
  await button('Done: Order coffee').click();
  await expect(card).toContainText('Todoist');
  expect(tdTasks[0].checked).toBe(false);
  await button('Yes', card).click();
  await expect.poll(() => tdTasks[0].checked).toBe(true);
  await button('Undo', card).click();
  await expect(card).toContainText('Undone');
  expect(tdTasks[0].checked).toBe(false);
  // Simulate a separate chat client via the API. Reload before confirming,
  // inspect the resulting appointment in the provider, then exercise Undo.
  const proposal = await page.evaluate(async () => {
    const { accountId, events } = await (await fetch('/api/connected/microsoft/calendar')).json();
    const event = events.find((e) => e.title === 'Lunch break');
    const res = await fetch('/api/actions/propose', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hostcaster': '1' },
      body: JSON.stringify({ origin: 'chat', type: 'outlook.update', tz: 'UTC',
        payload: { accountId, title: event.title, eventId: event.id, newTitle: 'Lunch with Sam' } }) });
    return res.status;
  });
  expect(proposal).toBe(201);
  await page.reload();
  await expect(card).toContainText('Outlook Calendar');
  expect(data.state.events[0].subject).toBe('Lunch break');
  await button('Yes', card).click();
  await expect.poll(() => data.state.events[0].subject).toBe('Lunch with Sam');
  await button('Undo', card).click();
  await expect(card).toContainText('Undone');
  expect(data.state.events[0].subject).toBe('Lunch break');
  const before = writes.length;
  await button('Dismiss', row('Order coffee')).click();
  await expect(row('Order coffee')).toHaveCount(0);
  await page.goto(`${base}/#/settings/connections`);
  await toggle('Manage Microsoft To Do tasks').click();
  await can('microsoft_task_complete', false);
  await can('outlook_add', true);
  await button('Disconnect Microsoft To Do & Outlook').click();
  await button('Disconnect', page.getByRole('dialog')).click();
  await expect(toggle('Read Microsoft To Do tasks')).not.toBeChecked();
  await can('outlook_add', false);
  await can('todoist_task_complete', true);
  await page.goto(`${base}/#/list`);
  await page.reload();
  await expect(page.locator('body')).toContainText('Your list');
  await expect(row('Prepare report')).toHaveCount(0);
  await expect(row('Order coffee')).toHaveCount(0);
  expect(writes).toHaveLength(before);
  expect(errors).toEqual([]);
  console.log('PASS: scoped access, defaults, Outlook pending confirmation after reload, undo, local dismiss, revocation and disconnect');
} catch (err) {
  console.error(errors, new URL(page.url()).pathname, (await page.locator('body').innerText()).slice(-850));
  throw err;
} finally {
  await browser.close();
  await server.close();
  await data.close();
  await fake.close();
}
