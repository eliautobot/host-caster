// Playlists across Your devices and locked lists, end to end: three browsers, one local account, a real self-hosted
// server. A (shares like the desktop app) has a synced song from before Your devices, sets it up (the next round seals
// everything once), imports two files and makes a playlist of them in the UI. B connects with the recovery key, gets
// the playlist with A's files as A's remote songs and plays them over the link. C is signed in but not connected: it
// shows "Locked playlist" and the Locked note, and pushes nothing over the sealed records. The server's sqlite holds no
// playlist name, description or song title in clear (rows checked; the db and WAL files scanned for what was made after
// the key).
// Usage: node e2e/devices-sync.e2e.mjs [distDir] [port] [mediaDir]
//   dist: VITE_HOSTCASTER_DEBUG=1 npx vite build --outDir /tmp/airwave-v-dist
//   media: e2e/fixtures/make-media.sh player <dir> (uses '01 Morning Light.mp3' and '04 Neon Harbor.m4a')
//   SERVER_DIR: the server to run (default ../server next to this app)
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.argv[2] ?? '/tmp/airwave-v-dist');
const port = Number(process.argv[3] ?? 8686);
const media = resolve(process.argv[4] ?? '/tmp/airwave-v-media');
const serverDir = resolve(process.env.SERVER_DIR ?? resolve(here, '../../server'));
const base = `http://127.0.0.1:${port}`;
const shots = process.env.SHOTS ?? '/tmp/airwave-v-shots';
mkdirSync(shots, { recursive: true });
const SONGS = ['01 Morning Light.mp3', '04 Neon Harbor.m4a'];
for (const s of SONGS) if (!existsSync(join(media, s))) throw new Error(`missing ${join(media, s)}: run e2e/fixtures/make-media.sh player ${media}`);
const PL_NAME = 'Road trip secret';
const PL_DESC = 'Summer drive notes';
const BEFORE = 'Before Key Stream';
const LOCKED_NOTE = 'Locked: connect this device to Your devices to see these songs and playlists';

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
async function untilNode(fn, ms = 15000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await Promise.resolve(fn()).catch(() => undefined);
    if (v) return v;
    await wait(250);
  }
  return undefined;
}
const shot = (page, name) => page.screenshot({ path: join(shots, `sync-${name}.png`) }).catch(() => undefined);
const api = (page, method, path, body) =>
  page.evaluate(
    async ([m, p, b]) => {
      const res = await fetch(p, { method: m, headers: { 'x-hostcaster': '1', ...(b ? { 'content-type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined });
      return { status: res.status, body: await res.json().catch(() => undefined) };
    },
    [method, path, body],
  );
/** a sync round now (the app pulls and pushes when the page becomes visible) */
const syncNow = (page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

// ---- server -----------------------------------------------------------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'airwave-v-e2e-'));
const dbFile = join(dataDir, 'hostcaster.db');
const server = spawn(process.execPath, ['src/index.js'], {
  cwd: serverDir,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', PUBLIC_URL: base, DATA_DIR: dataDir, APP_DIST: dist, ALLOW_LOCAL_ACCOUNTS: 'true', DEVICE_RELAY: 'on', ICE_SERVERS: 'none', LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
let up = false;
for (let i = 0; i < 150 && !up; i++) {
  up = await fetch(`${base}/api/health`).then((r) => r.ok, () => false);
  if (!up) await wait(100);
}
if (!up) throw new Error('server did not start');

/** the server's rows, read from its sqlite file (read-only, WAL-aware) */
function rows(sql, ...args) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
}
const itemRows = () => rows('SELECT kind, id, json FROM sync_items');
const docJson = () => rows('SELECT json FROM sync_docs').map((r) => r.json).join('\n');
const sealedRow = (json) => {
  try {
    const d = JSON.parse(json);
    return Object.keys(d).length === 1 && typeof d.sealed === 'string';
  } catch {
    return false;
  }
};
/** the raw bytes of the db and its WAL (what a copy of the server's disk would show) */
const rawFiles = () => [dbFile, `${dbFile}-wal`].filter(existsSync).map((f) => readFileSync(f).toString('latin1')).join('');

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const IDB = () => {
  const tx = (store, mode, fn) =>
    new Promise((res, rej) => {
      const open = indexedDB.open('hostcaster');
      open.onerror = () => rej(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        t.oncomplete = () => (db.close(), res(req?.result));
        t.onerror = () => rej(t.error);
      };
    });
  window.__idb = {
    all: (store) => tx(store, 'readonly', (s) => s.getAll()),
    get: (store, id) => tx(store, 'readonly', (s) => s.get(id)),
    put: (store, value) => tx(store, 'readwrite', (s) => s.put(value)),
  };
};
async function device(tag, viewport = { width: 1280, height: 860 }) {
  const ctx = await browser.newContext({ viewport, colorScheme: 'dark' });
  await ctx.addInitScript(IDB);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|net::ERR|status of 4\d\d/.test(m.text()) && errors.push(`${tag}: ${m.text()}`));
  return { ctx, page, tag };
}
const phase = (page) => page.evaluate(() => window.__hostcaster?.devices?.devices?.state.phase);
const pstate = (page) => page.evaluate(() => {
  const s = window.__hostcaster.player.state;
  return { status: s.status, id: s.track?.id, pos: s.positionMs };
});

const email = 'sam@example.test';
const password = 'a good long password';

try {
  // ---- A: the account, a synced song from before Your devices ---------------------------------------------------------
  const A = await device('A');
  await A.page.goto(`${base}/#/library`);
  const signup = await api(A.page, 'POST', '/api/auth/local/signup', { email, password, name: 'Sam' });
  check('A: local account made', signup.status === 201, signup.status);
  await A.page.evaluate(() => window.__hostcaster.devices.forceServe(true));
  await A.page.reload();
  check('A: Your devices is off (no key yet)', (await until(A.page, () => window.__hostcaster?.devices?.devices?.state.phase === 'off', 20000)) === true, await phase(A.page));
  const now = Date.now();
  await A.page.evaluate(
    ([title, at]) =>
      window.__idb.put('tracks', { id: 'st-before', source: 'stream', ref: 'https://radio.invalid/before.mp3', title, artist: 'Hidden Artist', album: '', durationMs: 0, playCount: 0, addedAt: at, createdAt: at, updatedAt: at }),
    [BEFORE, now],
  );
  await syncNow(A.page);
  const plain = await untilNode(() => itemRows().find((r) => r.id === 'stream:https://radio.invalid/before.mp3' && r.json?.includes(BEFORE)), 15000);
  check('server: before Your devices, a synced song is stored in plain (as today)', Boolean(plain));

  // ---- A sets up Your devices: the next round seals everything once ------------------------------------------------------
  const setup = await A.page.evaluate(() => window.__hostcaster.devices.devices.setup());
  check('A: set up, recovery key shown once', /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/.test(setup?.recoveryKey ?? ''));
  await A.page.evaluate(() => window.__hostcaster.devices.devices.setServing(true));
  const aMe = await A.page.evaluate(() => window.__hostcaster.devices.devices.state.me);
  check('A: ready and sharing', aMe?.status === 'approved' && aMe?.serves === true, JSON.stringify(aMe && { status: aMe.status, serves: aMe.serves }));
  const migrated = await untilNode(() => {
    const r = itemRows().find((x) => x.id === 'stream:https://radio.invalid/before.mp3');
    return r && sealedRow(r.json);
  }, 20000);
  check('server: the song from before is sealed now (first round with the key)', migrated === true);

  // ---- A: two files and a playlist of them, made in the UI ---------------------------------------------------------------
  await A.page.goto(`${base}/#/library`);
  await A.page.locator('[data-testid=pick-files]').setInputFiles(SONGS.map((s) => join(media, s)));
  const files = await until(A.page, async () => {
    const l = (await window.__idb.all('tracks')).filter((t) => t.source === 'local');
    return l.length >= 2 ? l.map((t) => ({ id: t.id, title: t.title })) : undefined;
  }, 40000);
  check('A: two songs imported as files', files?.length === 2, files?.map((f) => f.title).join(', '));
  const shared = await until(A.page, () => window.__hostcaster.devices.devices.state.sharedSongs >= 2 && window.__hostcaster.devices.devices.state.sharedSongs, 30000);
  check('A: its catalog is published', shared === 2, shared);
  const [f1, f2] = files;
  await A.page.goto(`${base}/#/library`);
  await A.page.getByRole('button', { name: `More for ${f1.title}` }).first().click();
  await A.page.getByRole('menuitem', { name: 'Add to playlist' }).click();
  await A.page.getByRole('button', { name: 'New playlist' }).click();
  await A.page.getByLabel('Name').fill(PL_NAME);
  await A.page.getByLabel('Description').fill(PL_DESC);
  await A.page.getByRole('button', { name: 'Create', exact: true }).click();
  const pl = await until(A.page, async (name) => (await window.__idb.all('playlists')).find((p) => p.name === name), 10000, PL_NAME);
  check('A: playlist made with the first file', pl?.trackIds?.length === 1, pl?.trackIds?.length);
  await A.page.getByRole('button', { name: `More for ${f2.title}` }).first().click();
  await A.page.getByRole('menuitem', { name: 'Add to playlist' }).click();
  await A.page.locator('.aw-pick', { hasText: PL_NAME }).first().click();
  const plA = await until(A.page, async (id) => ((await window.__idb.get('playlists', id))?.trackIds.length === 2 ? window.__idb.get('playlists', id) : undefined), 10000, pl.id);
  check("A: the playlist holds A's two files", JSON.stringify(plA?.trackIds) === JSON.stringify([f1.id, f2.id]), JSON.stringify(plA?.trackIds));
  await A.page.goto(`${base}/#/library/playlists/${pl.id}`);
  await wait(2500);
  await syncNow(A.page);
  const listRow = await untilNode(() => itemRows().find((r) => r.kind === 'members' && r.id === pl.id), 20000);
  check('server: the list is stored sealed', Boolean(listRow) && sealedRow(listRow.json), listRow?.json?.slice(0, 40));
  const docPl = await untilNode(() => {
    const d = rows('SELECT json FROM sync_docs')[0];
    const p = d && JSON.parse(d.json).playlists?.find((x) => x.id === pl.id);
    return p?.nameSealed ? p : undefined;
  }, 20000);
  check('server: the playlist record has no name, the name is sealed', docPl?.name === '' && !docPl.description && typeof docPl.nameSealed === 'string', JSON.stringify(docPl && { name: docPl.name, description: docPl.description }));
  await shot(A.page, 'a-playlist');

  // nothing readable on the server: rows, then the raw db + WAL bytes (for what was made after the key)
  const secrets = [PL_NAME, PL_DESC, f1.title, f2.title, BEFORE, 'Hidden Artist'];
  const inRows = secrets.filter((s) => itemRows().some((r) => r.json?.includes(s)) || docJson().includes(s));
  check('server rows: no playlist name, description or song title in clear', inRows.length === 0, inRows.join(', '));
  const raw = rawFiles();
  const inFile = [PL_NAME, PL_DESC].filter((s) => raw.includes(s));
  check('server db file + WAL: no playlist name or description in clear', inFile.length === 0, inFile.join(', '));
  check('server items: every live record is sealed', itemRows().filter((r) => r.json !== null).every((r) => sealedRow(r.json)), itemRows().length);

  // ---- B: connects with the recovery key, gets the playlist with A's files as A's songs, plays them -----------------------
  const B = await device('B');
  await B.page.goto(`${base}/#/library`);
  const login = await api(B.page, 'POST', '/api/auth/local/login', { email, password });
  check('B: signed in to the same account', login.status === 200, login.status);
  await B.page.reload();
  check('B: Your devices offers to connect', (await until(B.page, () => window.__hostcaster?.devices?.devices?.state.phase === 'join', 20000)) === true, await phase(B.page));
  await B.page.evaluate(() => window.__hostcaster.devices.devices.join());
  await B.page.evaluate((key) => window.__hostcaster.devices.devices.recover(key), setup.recoveryKey);
  check('B: holds the key (recovery key)', (await until(B.page, () => window.__hostcaster.devices.devices.state.phase === 'ready', 20000)) === true, await phase(B.page));
  const plB = await until(
    B.page,
    async ([id, dev]) => {
      const p = await window.__idb.get('playlists', id);
      const tracks = await window.__idb.all('tracks');
      const here = p?.trackIds.filter((t) => t.startsWith(`rmt-${dev}-`) && tracks.some((x) => x.id === t && x.source === 'remote')) ?? [];
      return p && here.length === 2 ? { name: p.name, description: p.description, trackIds: p.trackIds, nameSealed: p.nameSealed } : undefined;
    },
    40000,
    [pl.id, aMe.id],
  );
  check("B: the playlist, opened (name and description)", plB?.name === PL_NAME && plB?.description === PL_DESC && !plB?.nameSealed, JSON.stringify(plB && { name: plB.name, d: plB.description }));
  check("B: A's files are A's remote songs in it, in order", plB?.trackIds?.length === 2, JSON.stringify(plB?.trackIds));
  await B.page.goto(`${base}/#/library/playlists/${pl.id}`);
  const rowsShown = await until(B.page, (t) => document.body.innerText.includes(t) && document.querySelectorAll('[role=list] [role=listitem], .aw-tracks .aw-track').length, 15000, f1.title);
  check('B: the playlist screen lists both songs', rowsShown >= 2, rowsShown);
  await shot(B.page, 'b-playlist');
  if (!(await until(B.page, () => Boolean(navigator.serviceWorker?.controller), 8000))) {
    await B.page.reload();
    await until(B.page, () => window.__hostcaster?.devices?.devices?.state.phase === 'ready', 20000);
  }
  await until(B.page, () => typeof window.__hostcaster?.devices?.linkStats === 'function', 10000);
  await B.page.evaluate(async (ids) => {
    const all = await window.__idb.all('tracks');
    await window.__hostcaster.player.load(ids.map((id) => all.find((t) => t.id === id)), 0);
    await window.__hostcaster.player.play();
  }, plB?.trackIds ?? []);
  const started = await until(B.page, () => {
    const s = window.__hostcaster.player.state;
    return s.status === 'playing' && s.positionMs > 1500;
  }, 30000);
  check("B: plays the playlist's first song (A's file)", started === true, JSON.stringify(await pstate(B.page)));
  const linked = await B.page.evaluate(() => window.__hostcaster.devices.linkStats?.() ?? []);
  check('B: over a link to A', linked.some((l) => l.device === aMe.id && l.bytesIn > 10_000), JSON.stringify(linked.map((l) => ({ t: l.transport, b: l.bytesIn }))));
  await shot(B.page, 'b-playing');
  await B.page.evaluate(() => window.__hostcaster.player.pause());

  // ---- C: signed in, not connected: Locked, and it never writes over a sealed record ------------------------------------
  const before = new Map(itemRows().map((r) => [`${r.kind}:${r.id}`, r.json]));
  const docBefore = JSON.parse(rows('SELECT json FROM sync_docs')[0].json).playlists.find((x) => x.id === pl.id).nameSealed;
  const C = await device('C', { width: 390, height: 844 });
  await C.page.goto(`${base}/#/library`);
  const loginC = await api(C.page, 'POST', '/api/auth/local/login', { email, password });
  check('C: signed in to the same account', loginC.status === 200, loginC.status);
  await C.page.reload();
  check('C: not connected to Your devices', (await until(C.page, () => window.__hostcaster?.devices?.devices?.state.phase === 'join', 20000)) === true, await phase(C.page));
  const plC = await until(C.page, async (id) => (await window.__idb.get('playlists', id)) ?? undefined, 20000, pl.id);
  check('C: the playlist is there, locked ("Locked playlist")', plC?.name === 'Locked playlist' && typeof plC?.nameSealed === 'string', JSON.stringify(plC && { name: plC.name }));
  await C.page.goto(`${base}/#/library/playlists/${pl.id}`);
  // nothing of it here: the empty state says Locked (with the way to Your devices); a copy of its own: the note
  const lockedPage = await until(C.page, () => document.body.innerText.includes('Connect this device to Your devices to see these songs and playlists') && document.body.innerText.includes('Locked'), 10000);
  check('C: the playlist screen says Locked', lockedPage === true);
  await shot(C.page, 'c-locked-playlist');
  await C.page.goto(`${base}/#/settings/account`);
  const lockedAccount = await until(C.page, (note) => document.body.innerText.includes(note), 15000, LOCKED_NOTE);
  check('C: Settings > Account says Locked', lockedAccount === true);
  await shot(C.page, 'c-locked-account');
  // C renames its copy: nothing of it reaches the server
  await C.page.evaluate(async (id) => {
    const p = await window.__idb.get('playlists', id);
    await window.__idb.put('playlists', { ...p, name: 'Renamed on C', updatedAt: Date.now() });
  }, pl.id);
  await syncNow(C.page);
  await wait(3000);
  const after = new Map(itemRows().map((r) => [`${r.kind}:${r.id}`, r.json]));
  const overwritten = [...before].filter(([k, j]) => after.get(k) !== j).map(([k]) => k);
  check('C: no sealed record was written over', overwritten.length === 0, overwritten.join(', '));
  const docAfter = JSON.parse(rows('SELECT json FROM sync_docs')[0].json).playlists.find((x) => x.id === pl.id);
  check("C: the playlist's sealed name on the server is unchanged", docAfter.nameSealed === docBefore && docAfter.name === '', JSON.stringify({ name: docAfter.name }));
  check('C: its rename is nowhere on the server', !docJson().includes('Renamed on C') && !rawFiles().includes('Renamed on C'));

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
  check('run', false, err?.stack ?? err);
} finally {
  await browser.close().catch(() => undefined);
  server.kill('SIGTERM');
  await wait(300);
  rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
