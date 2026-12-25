// Spotify on two devices of one account, and a browser that gives no sound, on a built app:
//   VITE_HOSTCASTER_DEBUG=1 npx vite build --outDir <dist>; node e2e/spotify-devices.e2e.mjs [distDir]
// env: PORT (8691), CHROME (browser binary), SHOTS (screenshot dir). Starts its own server. Spotify is simulated (its
// accounts page, Web API and Web Playback SDK script): a real one needs a Premium account.
// Flow: connect on the computer; the phone (same account, synced settings) says it is not connected, says so when a
// Spotify song is played, connects by itself and plays; disconnecting it leaves the computer connected. Then the
// browser blocks the sound, and Spotify never starts: both are said, the queue waits, and Play in the notice plays.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { loadConfig } from '../../server/src/config.js';
import { createServer } from '../../server/src/index.js';

const dist = resolve(process.argv[2] ?? 'dist');
const port = Number(process.env.PORT ?? 8691);
const base = `http://127.0.0.1:${port}`;
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const CLIENT_ID = '0123456789abcdef0123456789abcdef';
const PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}
const song = (n) => ({ id: `sp${n}`, source: 'spotify', ref: `spotify:track:${String(n).padStart(22, '0')}`, title: `Song ${n}`, artist: 'Mock Artist', album: 'Mock', durationMs: 200_000, liked: false, createdAt: 1, updatedAt: 1 });

/** The SDK script: plays what the Web API was asked to play. mode: plays | blocked (until activated by a press) | dead */
const SDK = `(() => {
  const F = (window.__spotify = { mode: 'plays', on: {}, uri: null, playing: false, from: 0, at: 0, activated: 0, sent: 0 });
  const pos = () => (F.playing ? F.from + Date.now() - F.at : F.from);
  const state = () => (F.uri ? { paused: !F.playing, position: pos(), duration: 200000, track_window: { current_track: { uri: F.uri, id: 'x', name: 'x' }, previous_tracks: [], next_tracks: [] } } : null);
  const tell = () => F.on.player_state_changed && F.on.player_state_changed(state());
  const go = () => {
    if (F.mode === 'dead') return;
    if (F.mode === 'blocked' && F.activated < 2) return setTimeout(() => F.on.autoplay_failed && F.on.autoplay_failed(null), 300);
    F.playing = true; F.at = Date.now(); tell();
  };
  F.start = (uri, ms) => { F.sent++; if (F.mode === 'dead') return; F.uri = uri; F.from = ms || 0; F.playing = false; go(); };
  window.Spotify = { Player: class {
    addListener(e, cb) { F.on[e] = cb; return true; }
    async connect() { setTimeout(() => F.on.ready({ device_id: 'this-browser' }), 100); return true; }
    disconnect() {}
    async getCurrentState() { return state(); }
    async setVolume() {}
    async pause() { F.from = pos(); F.playing = false; tell(); }
    async resume() { go(); }
    async seek(ms) { F.from = ms; F.at = Date.now(); }
    async activateElement() { F.activated++; }
  } };
  window.onSpotifyWebPlaybackSDKReady();
})();`;

const data = mkdtempSync(join(tmpdir(), 'hc-spotify-devices-'));
const server = await createServer(loadConfig({ PORT: String(port), HOST: '127.0.0.1', PUBLIC_URL: base, DATA_DIR: data, APP_DIST: dist, UPDATE_CHECK: 'off' }), { logger: false });
await server.listen({ port, host: '127.0.0.1' });
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const pageErrors = [];

async function device(name, phone) {
  const ctx = await browser.newContext(phone ? { userAgent: PHONE, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 860 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`${name}: ${e.message}`));
  const d = { name, ctx, page, remote: [] };
  await ctx.route('https://accounts.spotify.com/authorize**', (r) => {
    const q = new URL(r.request().url()).searchParams;
    return r.fulfill({ status: 302, headers: { location: `${q.get('redirect_uri')}?code=code-${name}&state=${encodeURIComponent(q.get('state'))}` } });
  });
  await ctx.route('https://accounts.spotify.com/api/token', (r) =>
    r.fulfill({ json: { access_token: `token-${name}`, refresh_token: `refresh-${name}`, token_type: 'Bearer', expires_in: 3600, scope: 'streaming user-read-email user-read-private user-library-read playlist-read-private playlist-read-collaborative user-read-playback-state user-modify-playback-state user-read-currently-playing' } }));
  await ctx.route('https://sdk.scdn.co/**', (r) => r.fulfill({ contentType: 'text/javascript', body: SDK }));
  await ctx.route('https://api.spotify.com/v1/**', async (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname.replace('/v1', '');
    if (path === '/me') return r.fulfill({ json: { id: 'me', display_name: 'Test Listener' } });
    if (path === '/me/player/devices') return r.fulfill({ json: { devices: [{ id: 'phone-app', name: 'Spotify on this phone', type: 'Smartphone', is_active: true, is_restricted: false, volume_percent: 80, supports_volume: true }] } });
    if (path === '/me/player/play' && req.method() === 'PUT') {
      const body = req.postDataJSON();
      const target = new URL(req.url()).searchParams.get('device_id');
      if (target === 'this-browser') void page.evaluate(([u, ms]) => window.__spotify.start(u, ms), [body?.uris?.[0], body?.position_ms]).catch(() => undefined);
      else d.remote.push(body?.uris?.[0]);
    }
    if (path === '/me/player' && req.method() === 'GET' && d.remote.length) return r.fulfill({ json: { is_playing: true, progress_ms: 5000, device: { id: 'phone-app' }, item: { uri: d.remote.at(-1), duration_ms: 200_000 } } });
    return r.fulfill({ status: 204, body: '' });
  });
  return d;
}
async function signIn(d, create) {
  await d.page.goto(base, { waitUntil: 'domcontentloaded' });
  await d.page.waitForFunction(() => window.__hostcaster?.db && window.__hostcaster?.player, undefined, { timeout: 20_000 });
  const status = await d.page.evaluate(async (create) => {
    const r = await fetch(`/api/auth/local/${create ? 'signup' : 'login'}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hostcaster': '1' }, body: JSON.stringify({ email: 'qa@example.com', password: 'a-long-test-password-1', name: 'QA' }) });
    const db = window.__hostcaster.db;
    if (create) await db.saveSettings({ onboarded: true });
    return r.status;
  }, create);
  await d.page.reload();
  await d.page.waitForFunction(() => window.__hostcaster?.db && window.__hostcaster?.player, undefined, { timeout: 20_000 });
  return status;
}
const card = (d) => d.page.locator('#svc-spotify');
async function openCard(d) {
  await d.page.evaluate(() => { location.hash = '#/'; });
  await d.page.evaluate(() => { location.hash = '#/settings/music-services'; });
  await card(d).waitFor({ timeout: 10_000 });
  await wait(900);
  return (await card(d).innerText()).replace(/\s+/g, ' ');
}
const press = (d, name) => card(d).getByRole('button', { name, exact: true }).click({ timeout: 6000 }).then(() => true, () => false);
const shown = (loc, timeout = 8000) => loc.first().waitFor({ timeout }).then(() => true, () => false);
const shot = (d, name) => (shots ? d.page.screenshot({ path: join(shots, `spotify-${name}.png`) }) : undefined);
const player = (d) => d.page.evaluate(() => { const s = window.__hostcaster.player.state; return { status: s.status, id: s.track?.id, pos: s.positionMs }; });
const play = (d, songs) => d.page.evaluate((q) => void window.__hostcaster.player.playQueue(q, 0), songs);
const toastText = (d) => d.page.locator('.aw-toast').allInnerTexts().then((t) => t.join(' | ').replace(/\s+/g, ' '));

try {
  // ------------------------------------------------------------------------------------------------ two devices
  const computer = await device('computer', false);
  check('computer: account', (await signIn(computer, true)) === 201);
  await openCard(computer);
  await card(computer).getByLabel('Client ID').fill(CLIENT_ID);
  await press(computer, 'Connect Spotify');
  check('computer: connected', await shown(card(computer).getByText('Connected as Test Listener'), 12_000));
  await wait(5000); // the settings go to the account

  const phone = await device('phone', true);
  check('phone: same account', (await signIn(phone, false)) === 200);
  await phone.page.waitForFunction(async (id) => (await window.__hostcaster.db.getSettings()).connections.spotify?.clientId === id, CLIENT_ID, { timeout: 20_000, polling: 500 }).catch(() => undefined);
  let text = await openCard(phone);
  await shot(phone, 'phone-not-connected');
  check('phone: does not claim to be connected', /Not connected on this device/.test(text) && !/Connected as/.test(text), text.slice(0, 90));
  check('phone: the Client ID came along, Connect Spotify is ready', (await card(phone).getByLabel('Client ID').inputValue({ timeout: 2000 }).catch(() => '')) === CLIENT_ID && (await card(phone).getByRole('button', { name: 'Connect Spotify' }).isEnabled({ timeout: 2000 }).catch(() => false)));
  await play(phone, [song(1)]);
  check('phone: playing says what to do', await shown(phone.page.getByText('Spotify is not connected on this device. Connect it in Settings, Music services.')), await toastText(phone));
  await shot(phone, 'phone-play-message');
  await phone.page.evaluate(() => { location.hash = '#/library'; });
  await phone.page.locator('.aw-toast').getByRole('button', { name: 'Connect' }).click({ timeout: 4000 }).catch(() => undefined);
  await wait(1500);
  check('phone: the message opens the Spotify card', await card(phone).getByRole('heading', { name: 'Spotify', exact: true }).evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom < innerHeight * 0.6; }, undefined, { timeout: 3000 }).catch(() => false));
  await shot(phone, 'phone-connect');
  await openCard(phone);
  await press(phone, 'Connect Spotify');
  check('phone: connects by itself', await shown(card(phone).getByText('Connected as Test Listener'), 12_000));
  await play(phone, [song(1)]);
  await wait(2500);
  check('phone: plays in its Spotify app', phone.remote.includes(song(1).ref) && (await player(phone)).status === 'playing', JSON.stringify(await player(phone)));
  await wait(4000);
  await computer.page.reload();
  await wait(5000);
  check('computer: still connected', /Connected as Test Listener/.test(await openCard(computer)));
  await openCard(phone);
  await press(phone, 'Disconnect');
  await wait(6000);
  check('phone: disconnected', /Not connected on this device/.test(await openCard(phone)));
  await computer.page.reload();
  await wait(5000);
  text = await openCard(computer);
  check('computer: disconnecting the phone did not disconnect it', /Connected as Test Listener/.test(text), text.slice(0, 80));

  // ------------------------------------------------------------------------------------------------ sound in the browser
  const queue = [song(1), song(2), song(3)];
  await computer.page.mouse.click(640, 400);
  await play(computer, queue);
  await computer.page.waitForFunction(() => window.__spotify?.playing, undefined, { timeout: 8000 }).catch(() => undefined);
  await wait(10_000);
  let s = await player(computer);
  check('browser: plays, with no warning', s.status === 'playing' && s.id === 'sp1' && s.pos > 5000 && !(await computer.page.locator('.aw-toast').count()), JSON.stringify(s));

  const again = async (mode) => {
    await computer.page.reload();
    await computer.page.waitForFunction(() => window.__hostcaster?.player, undefined, { timeout: 20_000 });
    await wait(2500);
    await computer.ctx.unroute('https://sdk.scdn.co/**');
    await computer.ctx.route('https://sdk.scdn.co/**', (r) => r.fulfill({ contentType: 'text/javascript', body: SDK.replace("mode: 'plays'", `mode: '${mode}'`) }));
    await computer.page.mouse.click(640, 400);
    await play(computer, queue);
  };
  await again('blocked');
  check('blocked sound: said', await shown(computer.page.getByText('Your browser blocked the sound. Press play to hear it.')), await toastText(computer));
  await shot(computer, 'blocked');
  await wait(1500);
  s = await player(computer);
  check('blocked sound: waits on the same song', s.status === 'paused' && s.id === 'sp1', JSON.stringify(s));
  await computer.page.locator('.aw-toast').getByRole('button', { name: 'Play', exact: true }).click({ timeout: 4000 }).catch(() => undefined);
  await wait(3000);
  s = await player(computer);
  check('blocked sound: Play in the notice plays it', s.status === 'playing' && s.id === 'sp1' && s.pos > 1000, JSON.stringify(s));

  await again('dead');
  check('Spotify never starts: said', await shown(computer.page.getByText('Spotify did not start in this browser. Press play to try again.'), 14_000), await toastText(computer));
  s = await player(computer);
  check('Spotify never starts: waits on the same song', s.status === 'paused' && s.id === 'sp1', JSON.stringify(s));
  await computer.page.evaluate(() => { if (window.__spotify) window.__spotify.mode = 'plays'; });
  await computer.page.locator('.aw-toast').getByRole('button', { name: 'Play', exact: true }).click({ timeout: 4000 }).catch(() => undefined);
  await wait(3000);
  s = await player(computer);
  check('Spotify never starts: the next press sends it again and plays', s.status === 'playing' && s.id === 'sp1' && s.pos > 1000, JSON.stringify(s));
  check('no page errors', !pageErrors.length, pageErrors.slice(0, 2).join(' | '));
} catch (err) {
  check('run finished', false, String(err?.message ?? err).slice(0, 300));
} finally {
  await browser.close();
  await server.close().catch(() => undefined);
  rmSync(data, { recursive: true, force: true });
}
console.log(`${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
