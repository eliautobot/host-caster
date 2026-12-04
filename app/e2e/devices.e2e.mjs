// Your devices end to end: two browsers, one local account, a real self-hosted server (hub + relay). Browser A is
// forced to share like the desktop app (window.__hostcaster.devices.forceServe()) and has test songs imported as local
// files; browser B connects with the approval code (A approves it), pulls A's song list and plays A's songs through
// the service worker bridge over a direct WebRTC link: plays, seeks to 80%, skips to the next song; then the same
// through the server relay (forceRelay(true)). Checks the media element's time moves, the link stats (transport,
// bytes, requests), covers fetched over the link, and the words when A goes offline.
// Usage: node e2e/devices.e2e.mjs [distDir] [port] [mediaDir]
//   E2E_EDITION=online: the online edition (sign-in with email codes from DATA_DIR/outbox, the relay off unless
//   E2E_RELAY=on: then the relay part checks that a forced relay fails fast with plain words instead of playing)
//   dist: VITE_HOSTCASTER_DEBUG=1 npx vite build --outDir /tmp/airwave-c2-dist
//   media: e2e/fixtures/make-media.sh player /tmp/airwave-c2-media
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.argv[2] ?? '/tmp/airwave-c2-dist');
const port = Number(process.argv[3] ?? 8684);
const media = resolve(process.argv[4] ?? '/tmp/airwave-c2-media');
const base = `http://127.0.0.1:${port}`;
const shots = process.env.SHOTS ?? '/tmp/airwave-c2-shots';
mkdirSync(shots, { recursive: true });
// a long song (4 min WAV, 42 MB): bigger than the 2 MB window and the media element's buffer, so a seek really asks
// the other device for a new range
const LONG = 'Long Tone.wav';
if (!existsSync(join(media, LONG))) {
  const made = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=240', '-ac', '2', '-metadata', 'title=Long Tone', '-metadata', 'artist=Test Tones', '-metadata', 'album=Long Ones', join(media, LONG)]);
  if (made.status !== 0) throw new Error(`ffmpeg could not make ${LONG}: ${made.stderr}`);
}
const SONGS = [LONG, '01 Morning Light.mp3', '04 Neon Harbor.m4a', '06 Static Bloom.mp3'];
for (const s of SONGS) if (!existsSync(join(media, s))) throw new Error(`missing ${join(media, s)}: run e2e/fixtures/make-media.sh player ${media}`);

const results = [];
const errors = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${String(detail).slice(0, 300)})` : ''}`);
  if (!ok) failed++;
  console.log(results.at(-1));
  return ok;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(page, fn, ms = 15000, arg) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await page.evaluate(fn, arg).catch(() => undefined);
    if (v) return v;
    await wait(250);
  }
  return undefined;
}
const shot = (page, name) => page.screenshot({ path: join(shots, `devices-${name}.png`) }).catch(() => undefined);
const api = (page, method, path, body) =>
  page.evaluate(
    async ([m, p, b]) => {
      const res = await fetch(p, { method: m, headers: { 'x-hostcaster': '1', ...(b ? { 'content-type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined });
      return { status: res.status, body: await res.json().catch(() => undefined) };
    },
    [method, path, body],
  );

// ---- server -----------------------------------------------------------------------------------------------------------
const ONLINE = process.env.E2E_EDITION === 'online';
const RELAY = !ONLINE || process.env.E2E_RELAY === 'on';
const dataDir = mkdtempSync(join(tmpdir(), 'airwave-c2-e2e-'));
/** online edition: the sign-in code from the console outbox (newest mail to `to`) */
async function emailCode(to) {
  for (let i = 0; i < 50; i++) {
    const dir = join(dataDir, 'outbox');
    const files = existsSync(dir) ? readdirSync(dir).sort().reverse() : [];
    for (const f of files) {
      const text = readFileSync(join(dir, f), 'utf8');
      if (text.includes(`To: ${to}`)) {
        const m = text.match(/\b(\d{6})\b/);
        if (m) return m[1];
      }
    }
    await wait(100);
  }
  throw new Error(`no sign-in code for ${to}`);
}
/** signs this browser in: local account (self-hosted) or email code (online) */
async function signInAs(page, { create }) {
  if (!ONLINE) return api(page, 'POST', create ? '/api/auth/local/signup' : '/api/auth/local/login', create ? { email, password, name: 'Sam' } : { email, password });
  const before = existsSync(join(dataDir, 'outbox')) ? readdirSync(join(dataDir, 'outbox')).length : 0;
  const start = await api(page, 'POST', '/api/auth/email/start', { email });
  if (start.status >= 300) return start;
  for (let i = 0; i < 50 && (existsSync(join(dataDir, 'outbox')) ? readdirSync(join(dataDir, 'outbox')).length : 0) <= before; i++) await wait(100);
  const code = await emailCode(email);
  const res = await api(page, 'POST', '/api/auth/email/verify', { email, code, app: false });
  return { ...res, status: res.status === 200 && create ? 201 : res.status };
}
const server = spawn(process.execPath, ['src/index.js'], {
  cwd: resolve(here, '../../server'),
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    PUBLIC_URL: base,
    DATA_DIR: dataDir,
    APP_DIST: dist,
    ...(ONLINE
      ? { HOSTCASTER_EDITION: 'online', ONLINE_ALLOW_HTTP: '1', EMAIL_TRANSPORT: 'console', ...(process.env.E2E_RELAY ? { DEVICE_RELAY: process.env.E2E_RELAY } : {}) }
      : { ALLOW_LOCAL_ACCOUNTS: 'true', DEVICE_RELAY: 'on' }),
    // the two browsers are on this machine: no STUN needed (host candidates)
    ICE_SERVERS: 'none',
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
let up = false;
for (let i = 0; i < 150 && !up; i++) {
  up = await fetch(`${base}/api/health`).then((r) => r.ok, () => false);
  if (!up) await wait(100);
}
if (!up) throw new Error('server did not start');

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const IDB = () => {
  const tx = (store, fn) =>
    new Promise((res, rej) => {
      const open = indexedDB.open('hostcaster');
      open.onerror = () => rej(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const t = db.transaction(store, 'readonly');
        const req = fn(t.objectStore(store));
        t.oncomplete = () => (db.close(), res(req?.result));
        t.onerror = () => rej(t.error);
      };
    });
  window.__idb = { all: (store) => tx(store, (s) => s.getAll()), keys: (store) => tx(store, (s) => s.getAllKeys()) };
};
async function device(tag) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
  await ctx.addInitScript(IDB);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|net::ERR|status of 4\d\d/.test(m.text()) && errors.push(`${tag}: ${m.text()}`));
  return { ctx, page, tag };
}
const dev = (page, expr) => page.evaluate(expr);
const phase = (page) => page.evaluate(() => window.__hostcaster?.devices?.devices?.state.phase);
const stats = (page) => page.evaluate(() => window.__hostcaster.devices.linkStats?.() ?? []);
const pstate = (page) => page.evaluate(() => {
  const s = window.__hostcaster.player.state;
  return { status: s.status, id: s.track?.id, pos: s.positionMs, dur: s.durationMs };
});
/** position moves on its own: two samples 1.2 s apart */
async function advancing(page) {
  const a = await pstate(page);
  await wait(1200);
  const b = await pstate(page);
  return { ok: b.status === 'playing' && b.pos > a.pos + 500 && a.id === b.id, a, b };
}

const email = 'sam@example.test';
const password = 'a good long password';

try {
  // ---- A: the account, sharing like the desktop app, three local songs -------------------------------------------------
  const A = await device('A');
  await A.page.goto(`${base}/#/library`);
  const signup = await signInAs(A.page, { create: true });
  check('A: local account made', signup.status === 201, signup.status);
  await A.page.evaluate(() => window.__hostcaster.devices.forceServe(true));
  await A.page.reload();
  check('A: Your devices is off (no key yet)', (await until(A.page, () => window.__hostcaster?.devices?.devices?.state.phase === 'off', 20000)) === true, await phase(A.page));
  const setup = await A.page.evaluate(() => window.__hostcaster.devices.devices.setup());
  check('A: set up, recovery key shown once', /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/.test(setup.recoveryKey), setup.recoveryKey.replace(/[0-9A-Z]/g, 'x'));
  await A.page.evaluate(() => window.__hostcaster.devices.devices.setServing(true));
  const aMe = await A.page.evaluate(() => window.__hostcaster.devices.devices.state.me);
  check('A: ready, shares, registered as a desktop', aMe?.status === 'approved' && aMe?.serves === true && aMe?.platform === 'desktop', JSON.stringify(aMe && { status: aMe.status, serves: aMe.serves, platform: aMe.platform }));

  await A.page.locator('[data-testid=pick-files]').setInputFiles(SONGS.map((s) => join(media, s)));
  const imported = await until(A.page, async () => (await window.__idb.all('tracks')).filter((t) => t.source === 'local').length >= 4, 40000);
  check('A: four songs imported as local files', imported === true);
  const shared = await until(A.page, () => window.__hostcaster.devices.devices.state.sharedSongs >= 4 && window.__hostcaster.devices.devices.state.sharedSongs, 30000);
  check('A: its catalog is published (4 songs)', shared === 4, shared);

  // ---- B: same account, connects with the approval code ---------------------------------------------------------------
  const B = await device('B');
  await B.page.goto(`${base}/#/library`);
  const login = await signInAs(B.page, { create: false });
  check('B: signed in to the same account', login.status === 200, login.status);
  await B.page.reload();
  check('B: Your devices offers to connect', (await until(B.page, () => window.__hostcaster?.devices?.devices?.state.phase === 'join', 20000)) === true, await phase(B.page));
  await B.page.evaluate(() => window.__hostcaster.devices.devices.join());
  const bState = await B.page.evaluate(() => {
    const s = window.__hostcaster.devices.devices.state;
    return { phase: s.phase, id: s.me?.id };
  });
  check('B: pending (asks to join)', bState.phase === 'pending' && Boolean(bState.id), JSON.stringify(bState));
  // pairing: A sees B asking and starts the code check; both screens show the same 6 digits; only then Approve
  const asking = await until(A.page, (id) => window.__hostcaster.devices.devices.state.devices.some((x) => x.id === id && x.status === 'pending'), 20000, bState.id);
  check('A: sees B asking', asking === true);
  await A.page.evaluate((id) => window.__hostcaster.devices.devices.pair(id), bState.id);
  const aCode = await until(A.page, (id) => { const a = window.__hostcaster.devices.devices.state.approvals?.[id]; return a?.stage === 'code' ? a.code : undefined; }, 20000, bState.id);
  const bCode = await until(B.page, () => { const p = window.__hostcaster.devices.devices.state.pairing; return p?.stage === 'code' ? p.code : undefined; }, 20000);
  check('pairing: both show the same 6-digit code', typeof aCode === 'string' && /^\d{3} \d{3}$/.test(aCode) && aCode === bCode, `${aCode} vs ${bCode}`);
  await A.page.evaluate((id) => window.__hostcaster.devices.devices.approve(id), bState.id);
  check('B: approved, has the key', (await until(B.page, () => window.__hostcaster.devices.devices.state.phase === 'ready', 20000)) === true, await phase(B.page));
  const remote = await until(B.page, async () => {
    const list = (await window.__idb.all('tracks')).filter((t) => t.source === 'remote');
    return list.length >= 4 ? list.map((t) => ({ id: t.id, title: t.title, ref: t.ref, durationMs: t.durationMs })) : undefined;
  }, 30000);
  check("B: A's songs are in its library as remote songs", remote?.length === 4, remote?.map((t) => t.title).join(', '));
  const covers = await until(B.page, async () => (await window.__idb.keys('blobs')).filter((k) => String(k).startsWith('rart-')).length, 30000);
  check('B: covers came over the link (rart- blobs)', covers >= 1, covers);
  const withArt = await until(B.page, async () => (await window.__idb.all('tracks')).filter((t) => t.source === 'remote' && String(t.artworkId ?? '').startsWith('rart-')).length, 20000);
  check('B: remote songs show their covers', withArt >= 1, withArt);

  // the service worker controls B (first load installs it; the bridge must answer its ping)
  if (!(await until(B.page, () => Boolean(navigator.serviceWorker?.controller), 8000))) {
    await B.page.reload();
    await until(B.page, () => window.__hostcaster?.devices?.devices?.state.phase === 'ready', 20000);
  }
  check('B: a service worker controls the page', (await until(B.page, () => Boolean(navigator.serviceWorker?.controller), 10000)) === true);
  check('B: the links are running', (await until(B.page, () => typeof window.__hostcaster?.devices?.linkStats === 'function', 10000)) === true);

  // ---- B plays A's songs: direct link ----------------------------------------------------------------------------------
  // the long song first (seeks), then the short ones
  const order = [...remote].sort((a, b) => (a.title === 'Long Tone' ? -1 : b.title === 'Long Tone' ? 1 : a.title.localeCompare(b.title)));
  await B.page.evaluate(async (ids) => {
    const all = await window.__idb.all('tracks');
    const list = ids.map((id) => all.find((t) => t.id === id));
    window.__playerErrors = [];
    window.__hostcaster.player.on('error', (e) => window.__playerErrors.push(e.message));
    await window.__hostcaster.player.load(list, 0);
    await window.__hostcaster.player.play();
  }, order.map((t) => t.id));
  const started = await until(B.page, () => {
    const s = window.__hostcaster.player.state;
    return s.status === 'playing' && s.positionMs > 1500;
  }, 30000);
  check('B: the first song plays', started === true, JSON.stringify(await pstate(B.page)));
  const src = await B.page.evaluate(() => window.__hostcaster.player.decks.map((d) => d.element?.src ?? '').filter(Boolean));
  check('B: through the service worker bridge (/_hc_remote/)', src.some((s) => s.includes('/_hc_remote/')), src.join(' '));
  let s1 = await stats(B.page);
  check('B: one direct link to A', s1.length === 1 && s1[0].transport === 'direct' && s1[0].role === 'player' && s1[0].device === aMe.id, JSON.stringify(s1));
  check('B: bytes came over it', (s1[0]?.bytesIn ?? 0) > 100_000, s1[0]?.bytesIn);
  const aStats = await stats(A.page);
  check('A: serves B over the direct link', aStats.some((x) => x.role === 'server' && x.transport === 'direct'), JSON.stringify(aStats));
  const playing = await advancing(B.page);
  check('B: time moves', playing.ok, JSON.stringify(playing));
  await shot(B.page, 'b-playing-direct');

  // seek to 80%: a new range request (cancel + read)
  const before = s1[0].requests;
  const dur = (await pstate(B.page)).dur;
  await B.page.evaluate((ms) => window.__hostcaster.player.seek(ms), dur * 0.8);
  const seeked = await until(B.page, (min) => {
    const s = window.__hostcaster.player.state;
    return s.status === 'playing' && s.positionMs > min;
  }, 15000, dur * 0.8 + 500);
  check('B: seek to 80% plays on from there', seeked === true, JSON.stringify(await pstate(B.page)));
  s1 = await stats(B.page);
  check('B: the seek asked A for a new range (the long song is not all here)', s1[0]?.requests > before, `${before} -> ${s1[0]?.requests}`);
  check('B: nothing left hanging on the link after the seek', (await until(B.page, () => (window.__hostcaster.devices.linkStats()[0]?.active ?? 9) <= 2, 10000)) === true, JSON.stringify(await stats(B.page)));

  // skip to the next song (same link)
  await B.page.evaluate(() => window.__hostcaster.player.next());
  const second = await until(B.page, (id) => {
    const s = window.__hostcaster.player.state;
    return s.track?.id === id && s.status === 'playing' && s.positionMs > 1500;
  }, 30000, order[1].id);
  check('B: skip plays the second song', second === true, JSON.stringify(await pstate(B.page)));
  check('B: the second song moves', (await advancing(B.page)).ok);
  s1 = await stats(B.page);
  check('B: still one direct link (reused)', s1.length === 1 && s1[0].transport === 'direct', JSON.stringify(s1));

  if (RELAY) {
    // ---- the same through the relay ---------------------------------------------------------------------------------------
    await B.page.evaluate(() => window.__hostcaster.player.pause());
    await B.page.evaluate(() => window.__hostcaster.devices.forceRelay(true));
    await B.page.evaluate(async (ids) => {
      const all = await window.__idb.all('tracks');
      await window.__hostcaster.player.load(ids.map((id) => all.find((t) => t.id === id)), 0);
      await window.__hostcaster.player.play();
    }, [order[0].id, order[2].id]);
    const relayed = await until(B.page, () => {
      const s = window.__hostcaster.player.state;
      return s.status === 'playing' && s.positionMs > 1500;
    }, 40000);
    check('B: plays through the relay', relayed === true, JSON.stringify(await pstate(B.page)));
    let s2 = await stats(B.page);
    check('B: the link is relayed now', s2.length === 1 && s2[0].transport === 'relay', JSON.stringify(s2));
    check('B: bytes over the relay', (s2[0]?.bytesIn ?? 0) > 100_000, s2[0]?.bytesIn);
    check('B: time moves (relay)', (await advancing(B.page)).ok);
    const aStats2 = await stats(A.page);
    check('A: serves B over the relay', aStats2.some((x) => x.role === 'server' && x.transport === 'relay'), JSON.stringify(aStats2));
    const dur2 = (await pstate(B.page)).dur;
    const req2 = s2[0].requests;
    await B.page.evaluate((ms) => window.__hostcaster.player.seek(ms), dur2 * 0.8);
    check('B: seek to 80% through the relay', (await until(B.page, (min) => window.__hostcaster.player.state.positionMs > min && window.__hostcaster.player.state.status === 'playing', 20000, dur2 * 0.8 + 500)) === true, JSON.stringify(await pstate(B.page)));
    await B.page.evaluate(() => window.__hostcaster.player.next());
    check('B: skip through the relay', (await until(B.page, (id) => {
      const s = window.__hostcaster.player.state;
      return s.track?.id === id && s.status === 'playing' && s.positionMs > 1500;
    }, 30000, order[2].id)) === true, JSON.stringify(await pstate(B.page)));
    const sid2 = s2[0].sid;
    s2 = await stats(B.page);
    // the seek asks for a new range over the same relayed link; the next song's start may already be here (its first
    // 512 KB are fetched ahead while the song before plays, receive.ts prefetchRemote), so it needs no request of its own
    check('B: relay link reused for the seek and the next song', s2.length === 1 && s2[0].transport === 'relay' && s2[0].sid === sid2 && s2[0].requests >= req2 + 1, JSON.stringify(s2));
    await shot(B.page, 'b-playing-relay');
    const playerErrors = await B.page.evaluate(() => window.__playerErrors);
    check('B: no player errors while playing', playerErrors.length === 0, playerErrors.join(' | '));

    // ---- A goes away: B says so ---------------------------------------------------------------------------------------------
    await B.page.evaluate(() => window.__hostcaster.player.pause());
    await B.page.evaluate(() => window.__hostcaster.devices.forceRelay(false));
  } else {
    // ---- online edition without its relay: a forced relay fails fast with plain words, nothing hangs ---------------------
    await B.page.evaluate(() => window.__hostcaster.player.pause());
    await B.page.evaluate(() => window.__hostcaster.devices.forceRelay(true));
    const errs = [];
    await B.page.exposeFunction('__e2eErr', (m) => errs.push(m)).catch(() => undefined);
    await B.page.evaluate(() => window.__hostcaster.player.on('error', (e) => window.__e2eErr?.(e.message)));
    const t0 = Date.now();
    await B.page.evaluate(async (ids) => {
      const all = await window.__idb.all('tracks');
      await window.__hostcaster.player.load(ids.map((id) => all.find((t) => t.id === id)), 0);
      await window.__hostcaster.player.play();
    }, [order[0].id]);
    const gaveUp = await until(B.page, () => window.__hostcaster.player.state.status === 'paused', 30000);
    check('B: no relay on this server: a forced relay gives up (paused)', gaveUp === true, `${Date.now() - t0} ms ${JSON.stringify(await pstate(B.page))}`);
    check('B: ... with plain words', errs.some((m) => /Couldn't reach|offline/.test(m)), errs.join(' | '));
    await B.page.evaluate(() => window.__hostcaster.devices.forceRelay(false));
  }
  await A.ctx.close();
  const offline = await until(B.page, (id) => !window.__hostcaster.devices.devices.isOnline(id), 30000, aMe.id);
  check('B: sees A go offline', offline === true);
  await B.page.evaluate(async (id) => {
    window.__playerErrors = [];
    const all = await window.__idb.all('tracks');
    await window.__hostcaster.player.load([all.find((t) => t.id === id)], 0);
    await window.__hostcaster.player.play().catch(() => undefined);
  }, order[1].id);
  const said = await until(B.page, () => window.__playerErrors.find((m) => /is offline|Couldn't reach/.test(m)), 15000);
  check('B: a song of the offline device says "<name> is offline"', typeof said === 'string' && said.endsWith('is offline'), said);
  await shot(B.page, 'b-offline');
  await B.ctx.close();
} catch (err) {
  check('no exception', false, err?.stack ?? String(err));
} finally {
  await browser.close().catch(() => undefined);
  server.kill('SIGTERM');
  rmSync(dataDir, { recursive: true, force: true });
}

const real = errors.filter((e) => !/WebSocket|ERR_CONNECTION|AbortError/.test(e));
check('no page errors', real.length === 0, real.slice(0, 5).join(' | '));
console.log(`\n${results.filter((r) => r.startsWith('PASS')).length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
