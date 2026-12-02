// Screenshots of Settings > Speech to text (the page, the add sheet, an engine with Runs on and its test) at 1440x900
// and 390x844, dark and light, on a debug build with the Your devices stand-in ("ready": this device is "Living room
// PC") and a stand-in speech-to-text server on localhost (OpenAI-shaped, CORS open). Chromium's fake microphone
// (a beep) plays into the Test.
//   VITE_HOSTCASTER_DEBUG=1 npx vite build --outDir /tmp/pcm-stt-dist
//   node e2e/stt-ui.shots.mjs /tmp/pcm-stt-dist [shotsDir]       env THEMES=dark,light SIZES=desktop,phone PORT=8731
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';

const dist = resolve(process.argv[2] ?? '/tmp/pcm-stt-dist');
const out = resolve(process.argv[3] ?? '/tmp/pcm-stt-shots');
const port = Number(process.env.PORT ?? 8731);
const themes = (process.env.THEMES ?? 'dark,light').split(',');
const sizes = (process.env.SIZES ?? 'desktop,phone').split(',');
const base = `http://localhost:${port}`;
mkdirSync(out, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const DEVICES = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};

// the stand-in speech-to-text server (Speaches' shape)
const heard = [];
const stt = createServer((req, res) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
  const parts = [];
  req.on('data', (c) => parts.push(c));
  req.on('end', () => {
    const json = (v) => res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url === '/v1/models') return json({ data: [{ id: 'Systran/faster-whisper-small' }] });
    if (req.url === '/v1/audio/transcriptions') {
      heard.push(Buffer.concat(parts).length);
      return json({ text: 'Play something by Nina Simone.' });
    }
    res.writeHead(404, cors).end();
  });
});
await new Promise((r) => stt.listen(0, '127.0.0.1', r));
const sttBase = `http://127.0.0.1:${stt.address().port}/v1`;

const serve = spawn(process.execPath, ['e2e/fixtures/serve-dist.mjs', dist, String(port)], { stdio: 'ignore' });
await wait(800);

const now = Date.now();
const PROVIDERS = [
  { id: 'stt-speaches', name: 'Speaches', kind: 'openai-compatible', baseUrl: sttBase, model: 'Systran/faster-whisper-small', transport: 'device', runsOn: { deviceId: 'dev-me' }, fallbackId: 'stt-openai', createdAt: now, updatedAt: now },
  { id: 'stt-openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-transcribe', transport: 'device', createdAt: now, updatedAt: now },
];

const errors = [];
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });

async function go(page, hash) {
  await page.evaluate((h) => (location.hash = h), hash);
  await wait(400);
}

async function shot(page, name, tag, el) {
  await wait(350);
  const path = `${out}/stt-${name}-${tag}.png`;
  if (el) await page.locator(el).first().screenshot({ path });
  else await page.screenshot({ path });
  console.log(path);
}

try {
  for (const theme of themes) {
    for (const size of sizes) {
      const tag = `${size}-${theme}`;
      const ctx = await browser.newContext({ ...DEVICES[size], colorScheme: theme, permissions: ['microphone'] });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
      page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|net::ERR|api\/config|api\.openai\.com/.test(m.text()) && errors.push(`${tag}: ${m.text()}`));
      await page.goto(`${base}/#/`);
      await page.waitForFunction(() => window.__hostcaster?.db?.db, null, { timeout: 30000 });
      await page.evaluate(
        async ([providers, theme]) => {
          const h = window.__hostcaster.db;
          await h.db.sttProviders.bulkPut(providers);
          await h.saveSettings({ theme, onboarded: true });
        },
        [PROVIDERS, theme],
      );
      // Your devices: the stand-in, this device on it with a phone, a laptop, a tablet and a browser
      await go(page, '#/dev/components?devices=ready');
      await page.getByRole('group', { name: 'Your devices state' }).waitFor({ timeout: 10000 });

      await go(page, '#/settings');
      await page.getByText('Speech to text', { exact: true }).first().waitFor();
      await shot(page, 'settings-list', tag);

      await go(page, '#/settings/speech');
      await page.locator('[data-ears-choice]').first().waitFor();
      await page.locator('[data-stt=stt-speaches] [data-model-status]').waitFor({ timeout: 10000 }).catch(() => errors.push(`${tag}: no status line on Speaches`));
      await shot(page, 'page', tag);
      if (size === 'phone') {
        await page.evaluate(() => document.querySelector('#main')?.scrollTo({ top: 10_000 }));
        await shot(page, 'page-bottom', tag);
      }

      // this device listens with OpenAI now: the badge moves
      await page.locator('select[data-ears-choice=dev-me]').selectOption('stt-openai');
      await wait(300);
      const badge = await page.locator('[data-stt=stt-openai]').getByText('Listening here').count();
      if (!badge) errors.push(`${tag}: the "Listening here" badge did not move`);
      await page.locator('select[data-ears-choice=dev-me]').selectOption('stt-speaches');
      await page.evaluate(() => document.querySelector('#main')?.scrollTo({ top: 0 }));
      await shot(page, 'page-listening', tag);

      // add: the presets
      await page.getByRole('button', { name: 'Add a speech-to-text engine' }).click();
      await page.locator('[data-preset=speaches]').waitFor();
      await shot(page, 'add', tag);
      await page.locator('[data-preset=speaches]').click();
      await wait(300);
      await shot(page, 'add-speaches', tag);
      await page.keyboard.press('Escape');
      await wait(300);

      // edit Speaches (runs on this device) and test it with the fake microphone
      await page.locator('[data-stt=stt-speaches]').getByRole('button', { name: 'Edit' }).click();
      await page.locator('[data-stt-test]').waitFor();
      await page.locator('[data-stt-test]').click();
      await page.getByText(/Heard “|Nothing heard|Allow the microphone|could not/).first().waitFor({ timeout: 20000 }).catch(() => errors.push(`${tag}: the test did not finish`));
      await shot(page, 'edit-tested', tag);
      await page.keyboard.press('Escape');
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  serve.kill();
  stt.close();
}
console.log(`transcriptions answered: ${heard.length} (${heard.join(', ')} bytes)`);
if (errors.length) {
  console.log(`ERRORS:\n${errors.slice(0, 20).join('\n')}`);
  process.exitCode = 1;
}
