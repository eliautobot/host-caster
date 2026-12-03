// "Add to a playlist" (0.1.14): the button beside the like heart on the player bar and Now Playing, the picker (check
// marks, a dash for some of several songs, search, New playlist, Undo after taking a song out, playlists that follow
// Spotify/YouTube greyed out) and the song menu's "Add to playlist" opening the same picker. Checks what a tap does in
// IndexedDB and takes screenshots at 1440x900 and 390x844, dark and light, on a debug build:
//   VITE_HOSTCASTER_DEBUG=1 npx vite build --outDir /tmp/hc-addto-dist
//   node e2e/addto.shots.mjs /tmp/hc-addto-dist [shotsDir]       env THEMES=dark,light SIZES=desktop,phone PORT=8741
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';

const dist = resolve(process.argv[2] ?? '/tmp/hc-addto-dist');
const out = resolve(process.argv[3] ?? '/tmp/hc-addto-shots');
const port = Number(process.env.PORT ?? 8741);
const themes = (process.env.THEMES ?? 'dark,light').split(',');
const sizes = (process.env.SIZES ?? 'desktop,phone').split(',');
const base = `http://localhost:${port}`;
mkdirSync(out, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const DEVICES = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};

// the library: an album of five songs (the first one plays), three more songs, eleven playlists of this device and two
// that follow Spotify and YouTube
const now = Date.now();
const song = (id, title, n, album, artist, cover) => ({
  id,
  title,
  artist,
  album,
  albumArtist: artist,
  trackNo: n,
  durationMs: 180000,
  source: 'local',
  ref: 'e2e-tone',
  artworkId: cover,
  playCount: 0,
  addedAt: now - n * 1000,
  createdAt: now,
  updatedAt: now,
});
const SONGS = [
  song('a1', 'Morning Light', 1, 'Golden Hours', 'The Harbor Lights', 'cover-a'),
  song('a2', 'Coffee Run', 2, 'Golden Hours', 'The Harbor Lights', 'cover-a'),
  song('a3', 'Late Train', 3, 'Golden Hours', 'The Harbor Lights', 'cover-a'),
  song('a4', 'Neon Harbor', 4, 'Golden Hours', 'The Harbor Lights', 'cover-a'),
  song('a5', 'Salt Air', 5, 'Golden Hours', 'The Harbor Lights', 'cover-a'),
  song('b1', 'Static Bloom', 1, 'Static Bloom', 'Mara Quinn', 'cover-b'),
  song('b2', 'Paper Moon', 2, 'Static Bloom', 'Mara Quinn', 'cover-b'),
  song('b3', 'Blue Hour', 3, 'Static Bloom', 'Mara Quinn', 'cover-b'),
];
const list = (id, name, trackIds, over = {}) => ({ id, name, trackIds, source: 'local', createdAt: now, updatedAt: now, ...over });
const PLAYLISTS = [
  list('pl-road', 'Road trip', ['a1', 'b2', 'a3']),
  list('pl-sunday', 'Sunday morning', ['a2', 'a1']),
  list('pl-night', 'Late night drive', ['b1']),
  list('pl-workout', 'Workout', []),
  list('pl-cooking', 'Cooking', ['a4']),
  list('pl-focus', 'Focus', ['b3']),
  list('pl-dinner', 'Dinner party', ['a1']),
  list('pl-rain', 'Rainy days', []),
  list('pl-summer', 'Summer 2026', ['a2', 'a3']),
  list('pl-old', 'Old favourites', ['b2']),
  list('pl-best', 'Best of The Harbor Lights', ['a1', 'a2', 'a3', 'a4', 'a5']),
  list('pl-dw', 'Discover Weekly', ['a1'], { source: 'spotify', remoteKey: 'spotify:dw' }),
  list('pl-yt', 'Liked videos', [], { source: 'youtube', remoteKey: 'youtube:LL' }),
];

const serve = spawn(process.execPath, ['e2e/fixtures/serve-dist.mjs', dist, String(port)], { stdio: 'ignore' });
await wait(800);

const errors = [];
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });

async function go(page, hash) {
  await page.evaluate((h) => (location.hash = h), hash);
  await wait(500);
}
async function shot(page, name, tag, el) {
  await wait(450);
  const path = `${out}/addto-${name}-${tag}.png`;
  if (el) await page.locator(el).first().screenshot({ path });
  else await page.screenshot({ path });
  console.log(path);
}
const members = (page, id) => page.evaluate(async (pid) => (await window.__hostcaster.db.getPlaylist(pid))?.trackIds ?? [], id);
const picker = (page) => page.getByRole('dialog', { name: 'Add to a playlist' });
const row = (page, name) => picker(page).getByRole('checkbox', { name: new RegExp(`^${name}`) });
const closePicker = async (page) => {
  await picker(page).getByRole('button', { name: 'Done' }).click();
  await picker(page).waitFor({ state: 'detached', timeout: 5000 }).catch(() => undefined);
  await wait(300);
};

/** the button sits right beside the heart (same row, a few pixels apart), inside the screen */
async function besideHeart(page, scope, tag) {
  const r = await page.evaluate((sel) => {
    const root = document.querySelector(sel);
    const add = root?.querySelector('[data-add-to-playlist]')?.getBoundingClientRect();
    const heart = [...(root?.querySelectorAll('button') ?? [])].find((b) => /Liked songs/.test(b.getAttribute('aria-label') ?? ''))?.getBoundingClientRect();
    if (!add || !heart) return undefined;
    return { gap: Math.round(add.left - heart.right), dy: Math.round(Math.abs(add.top + add.height / 2 - (heart.top + heart.height / 2))), right: add.right <= innerWidth };
  }, scope);
  check(`${tag}: ${scope}: beside the heart`, Boolean(r && r.gap >= 0 && r.gap <= 12 && r.dy <= 2 && r.right), JSON.stringify(r));
}

/** the picker's rows fit (no sideways scroll, the check boxes inside the dialog) */
async function pickerFits(page, tag) {
  const r = await page.evaluate(() => {
    const dlg = [...document.querySelectorAll('[role=dialog]')].find((d) => d.querySelector('.aw-pickbox'));
    const body = dlg?.querySelector('.aw-sheet__body');
    if (!dlg || !body) return undefined;
    const box = dlg.getBoundingClientRect();
    const boxes = [...dlg.querySelectorAll('.aw-pickbox')].map((b) => b.getBoundingClientRect());
    return { sideways: body.scrollWidth - body.clientWidth, outside: boxes.filter((b) => b.right > box.right || b.left < box.left).length, inView: box.right <= innerWidth && box.left >= 0 };
  });
  check(`${tag}: the picker fits`, Boolean(r && r.sideways <= 0 && r.outside === 0 && r.inView), JSON.stringify(r));
}

async function seed(page, theme) {
  await page.evaluate(
    async ([songs, playlists, theme]) => {
      const h = window.__hostcaster.db;
      const cover = async (id, from, to) => {
        const c = document.createElement('canvas');
        c.width = c.height = 256;
        const g = c.getContext('2d');
        const grad = g.createLinearGradient(0, 0, 256, 256);
        grad.addColorStop(0, from);
        grad.addColorStop(1, to);
        g.fillStyle = grad;
        g.fillRect(0, 0, 256, 256);
        g.fillStyle = 'rgba(255,255,255,0.85)';
        g.beginPath();
        g.arc(128, 128, 54, 0, Math.PI * 2);
        g.fill();
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        await h.putBlob(blob, id);
      };
      await cover('cover-a', '#1f6f78', '#f2a65a');
      await cover('cover-b', '#2d3047', '#93b7be');
      const tone = await (await fetch('/e2e-tone.wav')).blob();
      await h.putBlob(tone, 'e2e-tone');
      await h.db.tracks.bulkPut(songs);
      await h.db.playlists.bulkPut(playlists);
      await h.saveSettings({ theme, onboarded: true });
    },
    [SONGS, PLAYLISTS, theme],
  );
}

async function playFirst(page) {
  await page.evaluate(async () => {
    const h = window.__hostcaster;
    const tracks = await h.db.db.tracks.bulkGet(['a1', 'a2', 'a3', 'a4', 'a5']);
    await h.player.playQueue(tracks, 0);
  });
  await page.waitForFunction(() => window.__hostcaster.player.state.track?.id === 'a1', null, { timeout: 15000 });
  await wait(600);
  await page.evaluate(() => window.__hostcaster.player.pause());
}

try {
  for (const theme of themes) {
    for (const size of sizes) {
      const tag = `${size}-${theme}`;
      const desktop = size === 'desktop';
      const ctx = await browser.newContext({ ...DEVICES[size], colorScheme: theme });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
      page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|net::ERR|api\//.test(m.text()) && errors.push(`${tag}: ${m.text()}`));
      await page.goto(`${base}/#/`);
      await page.waitForFunction(() => window.__hostcaster?.db?.db && window.__hostcaster?.player, null, { timeout: 30000 });
      await seed(page, theme);
      await page.reload();
      await page.waitForFunction(() => window.__hostcaster?.db?.db && window.__hostcaster?.player, null, { timeout: 30000 });
      await go(page, '#/library');
      await playFirst(page);

      // 1. the button beside the heart
      if (desktop) {
        await page.locator('.aw-playerbar [data-add-to-playlist]').waitFor({ timeout: 10000 });
        await shot(page, 'bar', tag, '.aw-playerbar__now');
        await besideHeart(page, '.aw-playerbar__now', tag);
        const cut = await page.locator('.aw-playerbar__title').evaluate((el) => el.scrollWidth - el.clientWidth);
        check(`${tag}: the song title is not cut on the player bar`, cut <= 0, String(cut));
        await page.locator('.aw-playerbar [data-add-to-playlist]').click();
      } else {
        await go(page, '#/now-playing');
        await page.locator('.aw-np [data-add-to-playlist]').waitFor({ timeout: 10000 });
        await shot(page, 'np', tag);
        await besideHeart(page, '.aw-np__info', tag);
        await page.locator('.aw-np [data-add-to-playlist]').click();
      }

      // 2. the picker: checks where the song already is, the Spotify/YouTube ones apart
      await picker(page).waitFor({ timeout: 5000 });
      const checked = await picker(page).locator('[role=checkbox][aria-checked=true]:not([disabled])').count();
      check(`${tag}: checked where the song is (Road trip, Sunday morning, Dinner party, Best of)`, checked === 4, String(checked));
      check(`${tag}: search field with 11 playlists`, await picker(page).getByRole('searchbox', { name: 'Find a playlist' }).isVisible());
      check(`${tag}: Spotify playlist greyed out`, await row(page, 'Discover Weekly').isDisabled());
      await shot(page, 'picker', tag);
      await pickerFits(page, tag);
      await picker(page).locator('.aw-sheet__body').evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await shot(page, 'picker-end', tag);
      await picker(page).locator('.aw-sheet__body').evaluate((el) => el.scrollTo(0, 0));

      // 3. tap: add, then take out again (Undo in the toast)
      await row(page, 'Workout').click();
      await page.waitForFunction(async () => (await window.__hostcaster.db.getPlaylist('pl-workout'))?.trackIds.includes('a1'), null, { timeout: 5000 }).catch(() => undefined);
      check(`${tag}: tap adds`, (await members(page, 'pl-workout')).join() === 'a1');
      check(`${tag}: and shows the check`, (await row(page, 'Workout').getAttribute('aria-checked')) === 'true');
      await row(page, 'Road trip').click();
      await page.getByRole('button', { name: 'Undo' }).first().waitFor({ timeout: 5000 }).catch(() => undefined);
      check(`${tag}: tap takes it out`, (await members(page, 'pl-road')).join() === 'b2,a3');
      await shot(page, 'removed', tag);
      await page.getByRole('button', { name: 'Undo' }).first().click();
      await wait(500);
      check(`${tag}: Undo puts it back in its place`, (await members(page, 'pl-road')).join() === 'a1,b2,a3');

      // 4. search, then New playlist named from it
      await picker(page).getByRole('searchbox', { name: 'Find a playlist' }).fill('sun');
      await wait(200);
      await shot(page, 'search', tag);
      await picker(page).getByRole('searchbox', { name: 'Find a playlist' }).fill('Sorting 2026');
      await picker(page).getByRole('button', { name: /^New playlist/ }).click();
      await picker(page).getByRole('textbox', { name: 'Name of the new playlist' }).waitFor({ timeout: 3000 });
      await shot(page, 'new', tag);
      await picker(page).getByRole('button', { name: 'Create' }).click();
      await row(page, 'Sorting 2026').waitFor({ timeout: 5000 }).catch(() => undefined);
      const made = await page.evaluate(async () => (await window.__hostcaster.db.listPlaylists()).find((p) => p.name === 'Sorting 2026')?.trackIds ?? []);
      check(`${tag}: New playlist made with the song`, made.join() === 'a1');
      check(`${tag}: and checked at the top`, (await picker(page).locator('[role=checkbox]').first().getAttribute('aria-checked')) === 'true');
      await shot(page, 'created', tag);

      // 5. Esc closes
      await page.keyboard.press('Escape');
      await picker(page).waitFor({ state: 'detached', timeout: 5000 }).catch(() => undefined);
      check(`${tag}: Esc closes`, !(await picker(page).isVisible()));
      await wait(300);
      if (!desktop) check(`${tag}: Esc closes the picker only (Now Playing stays)`, await page.locator('.aw-np').isVisible());

      // 6. several songs (the album's "Add to playlist"): a dash where only some are
      if (!desktop) await page.locator('.aw-np').getByRole('link', { name: 'Golden Hours' }).click();
      else await page.locator('.aw-playerbar__title').click();
      await page.getByRole('button', { name: 'More', exact: true }).first().waitFor({ timeout: 10000 });
      await wait(400);
      await page.getByRole('button', { name: 'More', exact: true }).first().click();
      await page.getByRole('menuitem', { name: 'Add to playlist' }).click();
      await picker(page).waitFor({ timeout: 5000 });
      check(`${tag}: several songs: a dash on Road trip`, (await row(page, 'Road trip').getAttribute('aria-checked')) === 'mixed');
      check(`${tag}: several songs: checked on Best of`, (await row(page, 'Best of The Harbor Lights').getAttribute('aria-checked')) === 'true');
      await shot(page, 'several', tag);
      await row(page, 'Road trip').click();
      await page.waitForFunction(async () => (await window.__hostcaster.db.getPlaylist('pl-road'))?.trackIds.length === 6, null, { timeout: 5000 }).catch(() => undefined);
      check(`${tag}: a dash fills up`, (await members(page, 'pl-road')).join() === 'a1,b2,a3,a2,a4,a5');
      await closePicker(page);

      // 7. the song menu's "Add to playlist" opens the same picker
      const songRow = page.locator('.aw-track', { hasText: 'Coffee Run' }).first();
      await songRow.locator('.aw-track__more').click();
      await page.getByRole('menuitem', { name: 'Add to playlist' }).waitFor({ timeout: 5000 });
      await shot(page, 'menu', tag);
      await page.getByRole('menuitem', { name: 'Add to playlist' }).click();
      await picker(page).waitFor({ timeout: 5000 });
      check(`${tag}: song menu: checked on Sunday morning`, (await row(page, 'Sunday morning').getAttribute('aria-checked')) === 'true');
      await shot(page, 'from-menu', tag);
      await closePicker(page);

      // 8. Now Playing on desktop too
      if (desktop) {
        await go(page, '#/now-playing');
        await page.locator('.aw-np [data-add-to-playlist]').waitFor({ timeout: 10000 });
        await shot(page, 'np', tag);
        await besideHeart(page, '.aw-np__info', tag);
      }
      await ctx.close();
    }
  }
} finally {
  console.log(`page errors: ${errors.length}`, errors.slice(0, 3).join(' | ').slice(0, 400));
  console.log(failed ? `${failed} FAILED` : 'all checks passed');
  await browser.close();
  serve.kill();
}
process.exit(failed ? 1 : 0);
