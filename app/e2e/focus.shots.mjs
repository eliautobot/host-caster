// Screenshots and checks of a station that plays only an artist or album (core/radio/focus*.ts), at 390x844 and
// 1440x900, dark and light, on a debug build (VITE_HOSTCASTER_DEBUG=1):
//   node e2e/focus.shots.mjs <distDir> [shotsDir]
// The hosts have no AI brain (the scripted stand-in answers the chat). Songs are seeded into IndexedDB: one short tone
// (a local file) under every song, so the station really goes on air; the music is paused for steady pictures.
// Shots: the search with Artists/Albums suggestions, the chips and the filtered Up next, the small chip on Now
// Playing and Home, a chat request ("play the Slow Bloom album"), the whole-library offer and its Yes.
// env: PORT (8781)
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.argv[2] ?? '/tmp/hc-focus-dist');
const shots = resolve(process.argv[3] ?? '/tmp/hc-focus-shots');
const port = Number(process.env.PORT ?? 8781);
const base = `http://localhost:${port}`;
mkdirSync(shots, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ` (${String(detail).slice(0, 160)})` : ''}`);
};

const server = spawn(process.execPath, [join(here, 'fixtures/serve-dist.mjs'), dist, String(port)], { stdio: 'ignore' });
for (let i = 0; i < 50; i++) {
  if (await fetch(base).then((r) => r.ok, () => false)) break;
  await wait(200);
}

// album, artist, liked (on the station "Liked songs"), track number
const SONGS = [
  ['Morning Light', 'Lumen Drive', 'First Signal', true, 1],
  ['Coffee Run', 'Lumen Drive', 'First Signal', true, 2],
  ['Late Train', 'Lumen Drive', 'First Signal', true, 3],
  ['Static Bloom', 'Lumen Drive', 'First Signal', true, 4],
  ['Harbor Glow', 'Lumen Drive', 'First Signal', true, 5],
  ['Salt Air', 'Rosa Vale', 'Slow Bloom', true, 1],
  ['Paper Lanterns', 'Rosa Vale', 'Slow Bloom', true, 2],
  ['Small Hours', 'Rosa Vale', 'Slow Bloom', true, 3],
  ['Open Roads', 'Copper Fields feat. Rosa Vale', 'Open Roads', true, 1],
  ['Night Ferry', 'Lumen Drive', 'Night Ferry', false, 1],
  ['Undertow', 'Lumen Drive', 'Night Ferry', false, 2],
  ['Paper Moons', 'Marigold Avenue', 'Paper Moons', false, 1],
  ['Velvet Static', 'Marigold Avenue', 'Paper Moons', false, 2],
  ['Lighthouse Keeper', 'Marigold Avenue', 'Paper Moons', false, 3],
];

async function seed(page) {
  await page.goto(`${base}/`);
  await page.waitForFunction(() => window.__hostcaster?.db && window.__hostcaster?.radio && window.__hostcaster?.call, undefined, { timeout: 30000 });
  await page.evaluate(async (songs) => {
    const { db, getSettings, saveSettings, getStation, saveStation, SEED_IDS, putBlob } = window.__hostcaster.db;
    // a quiet 10 minute tone (8 kHz, 16-bit mono), one file under every song
    const rate = 8000;
    const n = rate * 600;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, 'RIFF');
    v.setUint32(4, 36 + n * 2, true);
    str(8, 'WAVEfmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, 'data');
    v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i += 4) v.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 200), true);
    await putBlob(new Blob([buf], { type: 'audio/wav' }), 'focus-tone');
    const now = Date.now();
    await db.tracks.bulkPut(
      songs.map(([title, artist, album, liked, trackNo], i) => ({
        id: `focus-${i}`,
        title,
        artist,
        album,
        trackNo,
        liked,
        durationMs: 600_000,
        source: 'local',
        ref: 'focus-tone',
        playCount: 0,
        addedAt: now - i * 1000,
        createdAt: now,
        updatedAt: now,
      })),
    );
    const st = await getStation(SEED_IDS.station);
    await saveStation({ ...st, sources: [{ kind: 'liked' }], shuffle: true });
    const s = await getSettings();
    await saveSettings({ ...s, onboarded: true, activeStationId: st.id });
  }, SONGS);
}

async function onAir(page) {
  await page.evaluate(async () => {
    const { radio, player, db } = window.__hostcaster;
    await radio.start((await db.getSettings()).activeStationId);
    await new Promise((r) => setTimeout(r, 800));
    player.pause();
  });
}

const theme = (page, scheme) => page.emulateMedia({ colorScheme: scheme });

async function run(viewport, phone) {
  const ctx = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] }).then((b) =>
    b.newContext({ viewport, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone, colorScheme: 'dark' }),
  );
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await seed(page);
  await page.goto(`${base}/#/`);
  await page.reload();
  await page.waitForSelector('.aw-app', { timeout: 30000 });
  await onAir(page);
  const size = phone ? 'phone' : 'desktop';
  const both = async (name) => {
    for (const scheme of ['dark', 'light']) {
      await theme(page, scheme);
      await wait(250);
      await page.screenshot({ path: join(shots, `${name}-${size}-${scheme}.png`) });
    }
    await theme(page, 'dark');
  };

  // the search and its suggestions on the station's Up next
  await page.goto(`${base}/#/now-playing?tab=queue`);
  const search = page.getByRole('combobox', { name: 'Play only an artist or album' });
  await search.waitFor({ timeout: 15000 });
  await search.click();
  await search.fill('lu');
  await page.getByRole('option', { name: /^Lumen Drive, artist, 5 songs/ }).waitFor({ timeout: 10000 });
  check(`${size}: suggestions grouped Artists / Albums with counts`, (await page.getByRole('group', { name: 'Albums' }).getByRole('option', { name: /^First Signal, album by Lumen Drive, 5 songs/ }).count()) === 1);
  // nothing covers or clips the suggestions, and the page does not scroll sideways
  const reach = await page.evaluate(() => {
    const o = document.querySelector('[role="option"]');
    const r = o?.getBoundingClientRect();
    const hit = r && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { onTop: Boolean(hit && o.contains(hit)), inside: Boolean(r && r.bottom <= innerHeight && r.right <= innerWidth), wide: document.documentElement.scrollWidth > innerWidth + 1 };
  });
  check(`${size}: the first suggestion is on screen and on top`, reach.onTop && reach.inside && !reach.wide, JSON.stringify(reach));
  await both('focus-search');

  // pick the album, then an artist (by keyboard): chips and the filtered Up next
  await page.getByRole('option', { name: /^First Signal, album/ }).click();
  // the list closes after a pick, so the chips and the songs that now play are not covered (a phone keeps focus)
  check(`${size}: the suggestions close after a pick`, await page.getByRole('listbox', { name: 'Artists and albums on this station' }).isHidden());
  await search.fill('rosa');
  await page.getByRole('option', { name: /^Rosa Vale, artist/ }).waitFor();
  await search.press('ArrowDown');
  await search.press('ArrowUp');
  await search.press('Enter');
  await page.locator('[data-focus-chips] .aw-chip').nth(1).waitFor({ timeout: 10000 }).catch(() => undefined);
  const chips = await page.locator('[data-focus-chips] .aw-chip').allTextContents();
  check(`${size}: chips First Signal + Rosa Vale`, chips.join('|') === 'First Signal|Rosa Vale', chips.join('|'));
  await wait(600);
  const upNext = await page.getByRole('list', { name: 'Up next' }).getByRole('listitem').allTextContents();
  const allowed = /Morning Light|Coffee Run|Late Train|Static Bloom|Harbor Glow|Salt Air|Paper Lanterns|Small Hours|Open Roads/;
  check(`${size}: Up next holds only those songs`, upNext.length > 0 && upNext.every((r) => allowed.test(r)), upNext.slice(0, 3).join(' / '));
  // the album in album order, taking turns with the artist's songs
  const firstSignal = upNext.map((r) => /Morning Light|Coffee Run|Late Train|Static Bloom|Harbor Glow/.exec(r)?.[0]).filter(Boolean);
  // (the first time round it goes on after the song on now when that one is on the album; then from its first song)
  const ORDER = ['Morning Light', 'Coffee Run', 'Late Train', 'Static Bloom', 'Harbor Glow'];
  const k = firstSignal.indexOf('Morning Light', 1);
  const inOrder = k >= 0 && firstSignal.slice(k, k + 5).join(',') === ORDER.join(',') && firstSignal.slice(0, k).every((t, i) => i === 0 || ORDER.indexOf(t) === ORDER.indexOf(firstSignal[i - 1]) + 1);
  check(`${size}: the album plays in album order`, inOrder, firstSignal.slice(0, 6).join(','));
  await page.locator('[data-focus-chips]').scrollIntoViewIfNeeded();
  const fits = await page.evaluate(() => {
    const box = document.querySelector('[data-focus-chips]').getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  });
  check(`${size}: the chips fit the screen`, fits);
  await both('focus-chips');

  // the small chip on Now Playing (and the desktop player bar), and on Home
  if (phone) {
    await page.goto(`${base}/#/now-playing`);
    await page.locator('[data-focus-chip]').first().waitFor();
    await both('focus-nowplaying-chip');
  }
  await page.goto(`${base}/#/`);
  await page.locator('.aw-hero [data-focus-chip]').waitFor({ timeout: 10000 });
  check(`${size}: Home shows the chip`, (await page.locator('.aw-hero [data-focus-chip]').textContent())?.includes('Only First Signal'));
  await both('focus-home');

  // Message the hosts (scripted stand-in): an album request, then an artist only in the library -> the offer -> Yes
  await page.evaluate(() => window.__hostcaster.call.chat.setOpen(true));
  const box = page.getByRole('textbox').last();
  await box.waitFor();
  await page.evaluate(() => window.__hostcaster.call.chat.send('play the Slow Bloom album'));
  await page.getByText('Slow Bloom it is, on repeat until you say otherwise.').waitFor({ timeout: 15000 });
  await wait(500);
  await both('focus-chat-request');
  await page.evaluate(() => window.__hostcaster.call.chat.send('play some Marigold Avenue'));
  const offer = page.locator('[data-focus-offer]');
  await offer.waitFor({ timeout: 15000 });
  check(`${size}: the hosts offer the whole library`, await page.getByText("Marigold Avenue isn't on this station, but it's in your library.", { exact: false }).isVisible());
  await offer.scrollIntoViewIfNeeded();
  await wait(400);
  await both('focus-chat-offer');
  await offer.getByRole('button', { name: 'Yes' }).click();
  await page.getByText('You got it: Marigold Avenue from your whole library', { exact: false }).waitFor({ timeout: 10000 });
  const scope = await page.evaluate(async () => (await window.__hostcaster.db.kvGet('station:focus:' + (await window.__hostcaster.db.getSettings()).activeStationId))?.value);
  check(`${size}: Yes sets it from the whole library`, scope?.scope === 'library' && scope.picks[0]?.name === 'Marigold Avenue', JSON.stringify(scope));
  await wait(500);
  await both('focus-chat-offer-yes');
  await page.evaluate(() => window.__hostcaster.call.chat.setOpen(false));

  // "From your library" chips; Play everything clears them
  await page.goto(`${base}/#/now-playing?tab=queue`);
  await page.locator('[data-focus-chips]').waitFor();
  check(`${size}: library chips`, (await page.locator('.aw-focus-chips__label').textContent()) === 'From your library:');
  await both('focus-library-chips');
  await page.getByRole('button', { name: 'Play everything', exact: true }).click();
  await page.locator('[data-focus-chips]').waitFor({ state: 'detached' });
  check(`${size}: Play everything clears it`, (await page.locator('[data-focus-chip]').count()) === 0);
  check(`${size}: no page errors`, errors.length === 0, errors.join(' | '));
  await page.evaluate(() => window.__hostcaster.radio.stop());
  await ctx.browser()?.close();
}

try {
  await run({ width: 390, height: 844 }, true);
  await run({ width: 1440, height: 900 }, false);
} catch (err) {
  failed++;
  console.log(`FAIL run: ${String(err?.message ?? err).split('\n')[0].slice(0, 200)}`);
} finally {
  server.kill();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
