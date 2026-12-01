// Your devices on the real screens with the real devices code and a real Host-Caster server (local accounts):
// one account, three browsers as three devices. A sets up (recovery key, Done after the box) and sees itself listed;
// B connects, shows its code, A gets the approval prompt with the same code and approves, B is ready and A lists it;
// C connects with the recovery key (a wrong one first). Screenshots at 1440x900 (A) and 390x844 (B, C).
//   VITE_HOSTCASTER_DEBUG=1 npx vite build --outDir /tmp/airwave-ui-dist
//   node e2e/devices-ui.real.mjs [distDir] [port] [shotsDir]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.argv[2] ?? '/tmp/airwave-ui-dist');
const port = Number(process.argv[3] ?? 8686);
const shots = resolve(process.argv[4] ?? '/tmp/airwave-ui-shots');
const base = `http://localhost:${port}`;
mkdirSync(shots, { recursive: true });

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const visible = (loc, timeout = 15000) => loc.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false);
const errors = [];

const dataDir = mkdtempSync(join(tmpdir(), 'airwave-ui-real-'));
// a self-hosted server with a music folder: "This server's library, always on" is listed
const musicDir = join(dataDir, 'music');
mkdirSync(musicDir);
const server = spawn(process.execPath, ['src/index.js'], {
  cwd: resolve(here, '../../server'),
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    PUBLIC_URL: base,
    DATA_DIR: dataDir,
    APP_DIST: dist,
    ALLOW_LOCAL_ACCOUNTS: 'true',
    MUSIC_DIR: musicDir,
    ICE_SERVERS: 'none',
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const stop = () => {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
};
process.on('exit', stop);
for (let i = 0; i < 100; i++) {
  if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
  await wait(100);
}

const ACCOUNT = { email: 'listener@example.com', password: 'a-long-test-password-42', name: 'Listener' };
const browser = await chromium.launch();

async function device(name, size, signup = false) {
  const opts =
    size === 'phone'
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
      : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
  const ctx = await browser.newContext({ ...opts, colorScheme: 'dark' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(`${base}/#/`);
  await page.waitForLoadState('networkidle');
  const res = await page.evaluate(
    async ([path, body]) => {
      const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-HostCaster': '1' }, body: JSON.stringify(body) });
      return r.status;
    },
    [signup ? '/api/auth/local/signup' : '/api/auth/local/login', ACCOUNT],
  );
  check(`${name}: ${signup ? 'signed up' : 'signed in'}`, res === 200 || res === 201, String(res));
  await page.reload();
  await page.waitForLoadState('networkidle');
  return { ctx, page, name };
}

async function go(page, hash) {
  await page.evaluate((h) => (location.hash = h), hash);
  await wait(300);
}

const phase = (page) => page.locator('[data-testid=devices-settings]').getAttribute('data-phase').catch(() => undefined);
async function waitPhase(page, want, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if ((await phase(page)) === want) return true;
    await wait(200);
  }
  return false;
}

async function shot(page, name) {
  await page.evaluate(() => document.querySelectorAll('.aw-toaster').forEach((t) => (t.style.visibility = 'hidden'))).catch(() => undefined);
  await wait(250);
  const file = `${shots}/devices-real-${name}.png`;
  await page.screenshot({ path: file });
  await page.evaluate(() => document.querySelectorAll('.aw-toaster').forEach((t) => (t.style.visibility = ''))).catch(() => undefined);
  console.log(file);
}

// ---- A: the first device sets up
const A = await device('A', 'desktop', true);
await go(A.page, '#/settings/devices');
check('A: off (the account has no key)', await waitPhase(A.page, 'off'), await phase(A.page));
await shot(A.page, 'A-off-desktop');
await A.page.getByRole('button', { name: 'Set up on this device' }).click();
const rk = A.page.locator('[data-testid=recovery-key]');
check('A: recovery key shown', await visible(rk));
const recoveryKey = (await rk.locator('span').allTextContents()).join('-');
check('A: recovery key is 6 groups of 4', /^([0-9A-HJKMNP-TV-Z]{4}-){5}[0-9A-HJKMNP-TV-Z]{4}$/.test(recoveryKey), recoveryKey.replace(/[A-Z0-9]/g, 'x'));
check('A: Done waits for the box', await A.page.getByRole('button', { name: 'Done' }).isDisabled());
await shot(A.page, 'A-recovery-key-desktop');
await A.page.getByText('I saved my recovery key').click();
await A.page.getByRole('button', { name: 'Done' }).click();
check('A: ready', await waitPhase(A.page, 'ready'));
check('A: this device listed', await visible(A.page.locator('[data-testid=this-device]')));
const aName = (await A.page.locator('.aw-devs-me__name').textContent())?.trim();
check('A: has a name', Boolean(aName), aName);
check('A: the server library row', await visible(A.page.getByText("This server's library, always on")));
await shot(A.page, 'A-ready-desktop');

// ---- B: a second device connects and waits
const B = await device('B', 'phone');
await go(B.page, '#/settings/devices');
check('B: join (the account has a key)', await waitPhase(B.page, 'join'), await phase(B.page));
await shot(B.page, 'B-join-phone');
await go(A.page, '#/library');
await B.page.getByRole('button', { name: 'Connect this device' }).click();
check('B: pending', await waitPhase(B.page, 'pending'));
const codeOf = async (page, scope) =>
  (await page.locator(`${scope} .aw-devs-code:not(.is-loading) > span`).allTextContents()).join('-');
await wait(300);
const bCode = await codeOf(B.page, '[data-testid=devices-pending]');
check('B: shows a 12-digit code', /^\d{4}-\d{4}-\d{4}$/.test(bCode), bCode);
await shot(B.page, 'B-pending-phone');

// ---- A: the approval prompt (A is on Library) with the same code
const ask = A.page.locator('[data-testid=device-approval]');
check('A: approval prompt appears', await visible(ask, 30000));
await A.page.waitForFunction(() => document.querySelector('[data-testid=device-approval] .aw-devs-code:not(.is-loading)'), null, { timeout: 10000 }).catch(() => undefined);
const aSees = await codeOf(A.page, '[data-testid=device-approval]');
check('A: the prompt shows B\'s code', aSees === bCode, `${aSees} vs ${bCode}`);
await shot(A.page, 'A-approval-prompt-desktop');
await A.page.getByRole('button', { name: 'Approve' }).click();
check('A: prompt closes after Approve', await ask.waitFor({ state: 'hidden', timeout: 15000 }).then(() => true, () => false));

// ---- B: approved
check('B: ready after approval', await waitPhase(B.page, 'ready', 30000), await phase(B.page));
await shot(B.page, 'B-ready-phone');
await B.page.evaluate(() => document.querySelector('#main')?.scrollTo({ top: 10_000 }));
await shot(B.page, 'B-ready-bottom-phone');

// ---- A: B in the list, online
await go(A.page, '#/settings/devices');
await waitPhase(A.page, 'ready');
check('A: lists B', await visible(A.page.locator('[data-testid=device-row]')));
await shot(A.page, 'A-ready-with-B-desktop');
// Library: B is a browser (it only plays), so no Library entry yet; the devices list has the server's library
await go(A.page, '#/library');
await wait(800);
check('A: no Library card for a browser that only plays', (await A.page.locator('[data-testid=library-devices-card]').count()) === 0);
await go(A.page, '#/library/devices');
check('A: Library > Your devices has the server, no browser', (await A.page.locator('[data-testid=library-device]').count()) === 0 && (await A.page.getByText("This server's library, always on").count()) === 1);
await shot(A.page, 'A-library-devices-desktop');
await A.page.getByText("This server's library, always on").click();
await wait(500);
check('A: the server row opens Library on the server source', (await A.page.evaluate(() => location.hash)).startsWith('#/library?source=server'));

// ---- C: connects with the recovery key (a wrong key first)
const C = await device('C', 'phone');
await go(C.page, '#/settings/devices');
await waitPhase(C.page, 'join');
await C.page.getByRole('button', { name: 'Connect this device' }).click();
check('C: pending', await waitPhase(C.page, 'pending'));
await C.page.getByRole('button', { name: 'Use recovery key' }).click();
const field = C.page.getByLabel('Recovery key');
await field.fill('0000-0000-0000-0000-0000-0000');
await C.page.getByRole('button', { name: 'Connect with recovery key' }).click();
const wrong = C.page.locator('.aw-devs-rkform .aw-field__error');
check('C: a wrong key says so', await visible(wrong), (await wrong.textContent().catch(() => '')) ?? '');
await shot(C.page, 'C-wrong-key-phone');
await field.fill(recoveryKey.toLowerCase().replace(/-/g, ' '));
await C.page.getByRole('button', { name: 'Connect with recovery key' }).click();
check('C: ready with the recovery key', await waitPhase(C.page, 'ready', 30000), await phase(C.page));
await shot(C.page, 'C-ready-phone');

// ---- A: removes C (row menu, confirm)
await go(A.page, '#/settings/devices');
await wait(1500);
const rows = await A.page.locator('[data-testid=device-row]').count();
check('A: lists B and C', rows === 2, String(rows));
const cName = (await C.page.locator('.aw-devs-me__name').textContent())?.trim();
await A.page.getByRole('button', { name: `More for ${cName}` }).first().click();
await A.page.getByRole('menuitem', { name: 'Remove' }).click();
await A.page.getByRole('button', { name: 'Remove', exact: true }).click();
await wait(1500);
check('A: C removed', (await A.page.locator('[data-testid=device-row]').count()) === 1);
check('C: back to join after removal', await waitPhase(C.page, 'join', 30000), await phase(C.page));

await browser.close();
if (errors.length) {
  console.log('PAGE ERRORS:\n' + [...new Set(errors)].join('\n'));
  failed++;
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
stop();
process.exit(failed ? 1 : 0);
