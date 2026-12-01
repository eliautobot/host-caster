// Screenshots of every Your devices state on the real screens, with the gallery's stand-in (debug build), at 390x844
// and 1440x900, dark and light. Also checks the flows the stand-in can drive: Set up -> recovery key (Done waits for
// the box), recovery key checks, approval prompt (Not now), the row menu and confirms, offline songs not starting.
//   VITE_HOSTCASTER_DEBUG=1 npx vite build --outDir /tmp/airwave-ui-dist
//   node e2e/fixtures/serve-dist.mjs /tmp/airwave-ui-dist 8686 &
//   node e2e/devices-ui.shots.mjs [baseUrl] [shotsDir]      env THEMES=dark,light SIZES=desktop,phone ONLY=<name,...>
import { mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';

const base = process.argv[2] ?? 'http://localhost:8686';
const out = process.argv[3] ?? '/tmp/airwave-ui-shots';
const themes = (process.env.THEMES ?? 'dark,light').split(',');
const sizes = (process.env.SIZES ?? 'desktop,phone').split(',');
const only = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : undefined;
mkdirSync(out, { recursive: true });

const DEVICES = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];

const browser = await chromium.launch();

async function go(page, hash) {
  await page.evaluate((h) => (location.hash = h), hash);
  await wait(350);
}

/** every 12-digit code on screen is on one line */
const codesOnOneLine = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.aw-devs-code')].every((c) => new Set([...c.children].map((s) => s.getBoundingClientRect().top)).size === 1),
  );

/** puts the stand-in in a state (the gallery reads ?devices=); toasts of the last step go */
async function scenario(page, name) {
  for (const b of await page.locator('.aw-toast button[aria-label=Dismiss]').all()) await b.click().catch(() => undefined);
  await go(page, '#/');
  await go(page, `#/dev/components?devices=${name}`);
  await page.getByRole('group', { name: 'Your devices state' }).waitFor({ timeout: 10000 });
  await wait(150);
}

async function shot(page, name, tag) {
  if (only && !only.has(name)) return;
  await wait(320);
  const file = `${out}/devices-${name}-${tag}.png`;
  await page.screenshot({ path: file });
  console.log(file);
}

for (const theme of themes) {
  for (const size of sizes) {
    const tag = `${size}-${theme}`;
    const ctx = await browser.newContext({ ...DEVICES[size], colorScheme: theme === 'light' ? 'light' : 'dark' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|net::ERR|api\/config/.test(m.text()) && errors.push(`${tag}: ${m.text()}`));
    await page.goto(`${base}/#/`);
    await page.waitForLoadState('networkidle');
    if (theme !== 'dark') {
      await go(page, '#/settings/appearance');
      await page.getByRole('tab', { name: theme === 'light' ? 'Light' : 'System' }).click();
      await wait(300);
    }

    // ---- Settings > Your devices, state by state
    for (const s of ['off', 'join', 'pending', 'ready', 'ready-web', 'ready-alone', 'ready-stale', 'loading', 'error', 'signed-out', 'unsupported']) {
      await scenario(page, s);
      await go(page, '#/settings/devices');
      await page.locator('[data-testid=devices-settings]').waitFor();
      if (s === 'pending') check(`${tag}: this device's code on one line`, await codesOnOneLine(page));
      await shot(page, `settings-${s}`, tag);
      if (s === 'ready' && size === 'desktop') {
        // the rest of the page (other devices, recovery key)
        await page.evaluate(() => document.querySelector('#main')?.scrollTo({ top: 10_000 }));
        await shot(page, 'settings-ready-bottom', tag);
      }
      if (s === 'ready' && size === 'phone') {
        await page.evaluate(() => document.querySelector('#main')?.scrollTo({ top: 520 }));
        await shot(page, 'settings-ready-middle', tag);
        await page.evaluate(() => document.querySelector('#main')?.scrollTo({ top: 10_000 }));
        await shot(page, 'settings-ready-bottom', tag);
      }
    }

    // ---- Set up -> recovery key sheet; Done waits for "I saved my recovery key"
    await scenario(page, 'off');
    await go(page, '#/settings/devices');
    await page.getByRole('button', { name: 'Set up on this device' }).click();
    const rk = page.locator('[data-testid=recovery-key]');
    await rk.waitFor({ timeout: 5000 });
    const done = page.getByRole('button', { name: 'Done' });
    check(`${tag}: recovery key shown in 6 groups`, (await rk.locator('span').count()) === 6);
    check(`${tag}: Done waits for the box`, await done.isDisabled());
    await shot(page, 'recovery-key', tag);
    await page.keyboard.press('Escape');
    await wait(250);
    check(`${tag}: Escape explains instead of closing`, (await rk.isVisible()) && (await page.getByText('Save the key first').isVisible()));
    await shot(page, 'recovery-key-nudge', tag);
    await page.getByText('I saved my recovery key').click();
    check(`${tag}: Done after the box`, await done.isEnabled());
    await done.click();
    await wait(400);
    check(`${tag}: sheet closed, set up done`, !(await rk.isVisible()) && (await page.locator('[data-testid=this-device]').isVisible()));

    // ---- pending: recovery key checks
    await scenario(page, 'pending');
    await go(page, '#/settings/devices');
    await page.getByRole('button', { name: 'Use recovery key' }).click();
    const field = page.getByLabel('Recovery key');
    await field.fill('k7qx 2m9t');
    await page.getByRole('button', { name: 'Connect with recovery key' }).click();
    check(`${tag}: short key says how many`, await page.getByText('That is 8 of 24 letters and numbers').isVisible());
    await shot(page, 'settings-pending-key-short', tag);
    await field.fill('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA');
    await page.getByRole('button', { name: 'Connect with recovery key' }).click();
    await page.getByText("That recovery key does not open your account's key").waitFor({ timeout: 4000 }).catch(() => undefined);
    check(`${tag}: wrong key in plain words`, await page.getByText("That recovery key does not open your account's key").isVisible());
    await shot(page, 'settings-pending-key-wrong', tag);
    await field.fill('k7qx-2m9t-hb4r-8wzd-n3pc-6fjv');
    await page.getByRole('button', { name: 'Connect with recovery key' }).click();
    await page.locator('[data-testid=this-device]').waitFor({ timeout: 5000 }).catch(() => undefined);
    check(`${tag}: right key connects`, await page.locator('[data-testid=this-device]').isVisible());

    // ---- ready: row menu, rename, remove confirm, start over confirm, ask in the list
    await scenario(page, 'ready-ask');
    await go(page, '#/settings/devices');
    await page.locator('[data-testid=pending-device]').waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-testid=pending-device] .aw-devs-code.is-loading'));
    check(`${tag}: no prompt sheet on the settings page`, !(await page.locator('[data-testid=device-approval]').isVisible()));
    await shot(page, 'settings-ready-ask', tag);
    await page.getByRole('button', { name: 'More for Pixel 8 Pro' }).click();
    await page.getByRole('menuitem', { name: 'Rename' }).waitFor();
    await shot(page, 'settings-row-menu', tag);
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    await page.getByRole('heading', { name: 'Remove Pixel 8 Pro?' }).waitFor();
    await shot(page, 'settings-remove-confirm', tag);
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('heading', { name: 'Remove Pixel 8 Pro?' }).waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
    await wait(300);
    check(`${tag}: removed from the list`, (await page.getByText('Pixel 8 Pro', { exact: true }).count()) === 0);
    await page.getByRole('button', { name: 'Rename this device' }).click();
    await page.getByRole('heading', { name: 'Rename this device' }).waitFor();
    await shot(page, 'settings-rename', tag);
    await page.keyboard.press('Escape');
    await wait(300);
    await page.getByRole('button', { name: 'Start over' }).click();
    await page.getByRole('heading', { name: 'Start over with a new key?' }).waitFor();
    await shot(page, 'settings-start-over', tag);
    await page.keyboard.press('Escape');
    await wait(300);

    // ---- approval prompt elsewhere in the app; Not now remembers
    await scenario(page, 'ready-ask');
    await go(page, '#/library');
    const ask = page.locator('[data-testid=device-approval]');
    await ask.waitFor({ timeout: 5000 }).catch(() => undefined);
    check(`${tag}: approval prompt over the app`, await ask.isVisible());
    await page.waitForFunction(() => !document.querySelector('[data-testid=device-approval] .aw-devs-code.is-loading'));
    check(`${tag}: the prompt's code on one line`, await codesOnOneLine(page));
    await shot(page, 'approval-prompt', tag);
    await page.getByRole('button', { name: 'Not now' }).click();
    await wait(400);
    await go(page, '#/');
    await wait(300);
    check(`${tag}: Not now remembered`, !(await ask.isVisible()));

    // ---- Library: the card per state, the devices list, a device online and offline
    for (const s of ['ready', 'join', 'pending', 'off']) {
      await scenario(page, s);
      await go(page, '#/library');
      await page.locator('[data-testid=library-devices-card]').waitFor({ timeout: 4000 }).catch(() => undefined);
      check(`${tag}: Library card (${s})`, await page.locator('[data-testid=library-devices-card]').isVisible());
      await shot(page, `library-card-${s}`, tag);
    }
    // the first-time invite can be hidden (Settings still has it)
    await page.getByRole('button', { name: 'Hide from Library' }).click();
    await wait(300);
    check(`${tag}: invite hidden`, (await page.locator('[data-testid=library-devices-card]').count()) === 0);
    await go(page, '#/');
    await go(page, '#/library');
    check(`${tag}: invite stays hidden`, (await page.locator('[data-testid=library-devices-card]').count()) === 0);
    await scenario(page, 'join');
    await go(page, '#/library');
    check(`${tag}: other devices still shown after hiding the invite`, await page.locator('[data-testid=library-devices-card]').isVisible());
    await scenario(page, 'signed-out');
    await go(page, '#/library');
    check(`${tag}: nothing in Library when signed out`, (await page.locator('[data-testid=library-devices-card]').count()) === 0);
    await scenario(page, 'ready');
    await go(page, '#/library/devices');
    await page.locator('[data-testid=library-device]').first().waitFor();
    await shot(page, 'library-devices', tag);
    await go(page, '#/library/devices/dev-phone');
    await page.locator('.aw-track').first().waitFor();
    await shot(page, 'library-device-online', tag);
    await go(page, '#/library/devices/dev-laptop');
    await page.locator('[data-testid=device-offline]').waitFor();
    check(`${tag}: offline rows dimmed`, (await page.locator('.aw-track.is-offline').count()) > 0);
    await shot(page, 'library-device-offline', tag);
    await page.locator('.aw-track.is-offline .aw-track__main').first().click();
    await page.getByText('Office laptop is offline').first().waitFor({ timeout: 3000 }).catch(() => undefined);
    check(`${tag}: tapping an offline song says so`, (await page.locator('.aw-toast').filter({ hasText: 'Office laptop is offline' }).count()) > 0);
    await shot(page, 'library-device-offline-tap', tag);
    await go(page, '#/library/devices/dev-laptop?tab=albums');
    await shot(page, 'library-device-albums', tag);

    // ---- the player: On <device name>
    await scenario(page, 'ready');
    await page.getByRole('button', { name: 'Remote song in the player' }).click();
    await go(page, '#/library');
    await wait(300);
    check(`${tag}: player says On Pixel 8 Pro`, (await page.getByText('On Pixel 8 Pro').count()) > 0);
    await shot(page, 'player-remote', tag);
    await go(page, '#/now-playing');
    await page.locator('.aw-np').waitFor();
    await wait(400);
    await shot(page, 'now-playing-remote', tag);
    await ctx.close();
  }
}
await browser.close();
if (errors.length) {
  console.log('PAGE ERRORS:\n' + [...new Set(errors)].join('\n'));
  failed++;
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exitCode = failed ? 1 : 0;
