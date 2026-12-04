// Upgrade test of a PACKAGED Host-Caster desktop app: what people keep in the app (stations, hosts, library rows, a
// setting, the desktop settings) is still there after an update made the way people update. CI runs it on every system
// before a release is published (.github/workflows/desktop.yml); it needs no keys and no network.
//   HC_EXE=<app binary> node e2e/upgrade.mjs seed     the installed (older) version writes recognisable data and quits
//   HC_EXE=<app binary> node e2e/upgrade.mjs verify   the new version on the same data: its own database upgrade ran,
//                                                     the version is the new one, every seeded thing is there
//   HC_EXE=<installed version N> HC_UPDATE_FILE=<version N+1: the Setup .exe or the AppImage> node e2e/upgrade.mjs update
//     Update as people get it (Windows installed with the Setup, the Linux AppImage): N reads a manifest served here
//     on 127.0.0.1, downloads and checks N+1 by itself (Download updates by themselves), Restart to update installs it
//     and quits; N+1 starts by itself; then the verify checks on a fresh start. Run seed with N on the same data first.
// env: HC_STATE           what seed wrote, for verify and update (default <tmp>/hc-upgrade/state.json)
//      HC_USER_DATA       the data folder (default: the app's own place, as people have it; keep the default for update
//                         on Windows: the installer starts the new version without this test's environment)
//      HC_EXPECT_VERSION  verify: the version that must run (default app/package.json's, the version this build has)
//      HC_UPDATE_VERSION  update: N+1's version (default: from the file name)
//      HC_ARGS            extra app arguments (e.g. --no-sandbox where the system wants it)
//      SHOTS (screenshots, default <tmp>/hc-upgrade-shots), OUT (result JSON), HC_LABEL (names both)
// The data is written and read with the plain IndexedDB API in the page (no app code), so the test sees what is stored.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const { _electron, chromium } = createRequire(join(repo, 'app/package.json'))('playwright');

const MODES = ['seed', 'verify', 'update'];
const mode = process.argv[2];
const EXE = process.env.HC_EXE;
if (!MODES.includes(mode) || !EXE) {
  console.error('Usage: HC_EXE=<packaged app binary> node e2e/upgrade.mjs seed|verify|update');
  process.exit(2);
}
const label = process.env.HC_LABEL ?? `${process.platform}-${mode}`;
const shots = process.env.SHOTS ?? join(tmpdir(), 'hc-upgrade-shots');
const out = process.env.OUT ?? join(shots, `upgrade-${label}.json`);
const stateFile = resolve(process.env.HC_STATE ?? join(tmpdir(), 'hc-upgrade', 'state.json'));
const userDataOverride = process.env.HC_USER_DATA ? resolve(process.env.HC_USER_DATA) : undefined;
const extraArgs = (process.env.HC_ARGS ?? '').split(/\s+/).filter(Boolean);
const buildVersion = JSON.parse(readFileSync(join(repo, 'app/package.json'), 'utf8')).version;
mkdirSync(shots, { recursive: true });

const results = [];
let failed = 0;
const t0 = Date.now();
const check = (name, ok, detail = '') => {
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${String(detail).slice(0, 300)})` : ''}`);
  if (!ok) failed++;
  console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${results.at(-1)}`);
  return ok;
};
const note = (text) => console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${text}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, every = 250) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(every)) {
    const v = await Promise.resolve()
      .then(fn)
      .catch(() => undefined);
    if (v) return v;
  }
  return undefined;
};
const shot = (page, name) => page.screenshot({ path: join(shots, `${label}-${name}.png`) }).catch(() => undefined);
/** Same scheme as the app (desktop/main/updates.js): MAJOR*1e6 + MINOR*1e4 + PATCH*100. */
const versionCode = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''));
  return m ? Number(m[1]) * 1e6 + Number(m[2]) * 1e4 + Number(m[3]) * 100 : 0;
};
const freePort = () =>
  new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
/** The database version this build's app opens (Dexie: the highest version() in core/db/schema.ts, times 10). */
const appDbVersion = (() => {
  try {
    const src = readFileSync(join(repo, 'app/src/core/db/schema.ts'), 'utf8');
    const n = Math.max(...[...src.matchAll(/this\.version\((\d+)\)/g)].map((m) => Number(m[1])));
    return Number.isFinite(n) && n > 0 ? n * 10 : undefined;
  } catch {
    return undefined;
  }
})();

// nothing to sign in to (the data is on this computer) and no outside calls: a port on this computer nobody listens on
const deadPort = await freePort();
const appEnv = (extra = {}) => ({
  ...process.env,
  HOSTCASTER_SERVER: `http://127.0.0.1:${deadPort}`,
  HOSTCASTER_UPDATE_URL: `http://127.0.0.1:${deadPort}/latest.json`,
  HOSTCASTER_NO_PROTOCOL: '1',
  HOSTCASTER_PASSWORD_STORE: 'basic',
  ...(userDataOverride ? { HOSTCASTER_USER_DATA: userDataOverride } : {}),
  ...extra,
});

// ---------------------------------------------------------------------------------------------- in the page
// These run in the app's page (serialised by Playwright): the app's database 'hostcaster' with the plain IndexedDB API.

/** Writes the marker's station, host, three library songs and a changed theme; the marker in localStorage too. */
async function seedInPage(marker) {
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('hostcaster');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error('opening the database was blocked'));
  });
  db.onversionchange = () => db.close();
  const req = (r) =>
    new Promise((res, rej) => {
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  try {
    const tx = db.transaction(['stations', 'hosts', 'tracks', 'settings'], 'readwrite');
    const done = new Promise((res, rej) => {
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error ?? new Error('aborted'));
    });
    const store = (name) => tx.objectStore(name);
    const now = Date.now();
    const [stations, hosts, settings] = await Promise.all([
      req(store('stations').getAll()),
      req(store('hosts').getAll()),
      req(store('settings').get('app')),
    ]);
    if (!stations.length || !hosts.length) {
      tx.abort();
      return { error: `the app has no starter station or host to copy (stations ${stations.length}, hosts ${hosts.length})` };
    }
    // copies of the app's own starter rows (every field the app expects), renamed with the marker
    const host = { ...hosts[0], id: `upgrade-test-host-${marker}`, name: `Upgrade Host ${marker}`, createdAt: now, updatedAt: now };
    const station = {
      ...stations[0],
      id: `upgrade-test-station-${marker}`,
      name: `Upgrade Test FM ${marker}`,
      hostIds: [host.id],
      createdAt: now,
      updatedAt: now,
    };
    const tracks = [1, 2, 3].map((i) => ({
      id: `upgrade-test-track-${marker}-${i}`,
      title: `Upgrade Test Song ${i}`,
      artist: 'Upgrade Test',
      album: `Marker ${marker}`,
      durationMs: 180000 + i * 1000,
      source: 'stream',
      ref: `https://example.invalid/upgrade-test/${marker}/${i}.mp3`,
      playCount: i,
      addedAt: now + i,
      createdAt: now,
      updatedAt: now,
    }));
    const theme = settings?.theme === 'light' ? 'dark' : 'light';
    store('hosts').put(host);
    store('stations').put(station);
    for (const t of tracks) store('tracks').put(t);
    store('settings').put({ ...(settings ?? { id: 'app', connections: {}, onboarded: false, createdAt: now }), theme, updatedAt: now });
    await done;
    localStorage.setItem('hc-upgrade-test', marker);
    return { dbVersion: db.version, theme, stores: [...db.objectStoreNames] };
  } finally {
    db.close();
  }
}

/** Reads back what seedInPage wrote (and the database version) without changing anything. */
async function readInPage(marker) {
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('hostcaster');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error('opening the database was blocked'));
    // no version given: never creates or upgrades anything; a missing database would come back empty (version 1)
  });
  db.onversionchange = () => db.close();
  const req = (r) =>
    new Promise((res, rej) => {
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  try {
    const names = [...db.objectStoreNames];
    const need = ['stations', 'hosts', 'tracks', 'settings'];
    if (!need.every((n) => names.includes(n))) return { dbVersion: db.version, stores: names, error: 'the app database has no stores' };
    const tx = db.transaction(need, 'readonly');
    const store = (name) => tx.objectStore(name);
    const [station, host, tracks, settings, stationCount] = await Promise.all([
      req(store('stations').get(`upgrade-test-station-${marker}`)),
      req(store('hosts').get(`upgrade-test-host-${marker}`)),
      Promise.all([1, 2, 3].map((i) => req(store('tracks').get(`upgrade-test-track-${marker}-${i}`)))),
      req(store('settings').get('app')),
      req(store('stations').count()),
    ]);
    return {
      dbVersion: db.version,
      stores: names,
      station: station ? { name: station.name, hostIds: station.hostIds } : null,
      host: host ? { name: host.name } : null,
      tracks: tracks.map((t) => (t ? `${t.title}|${t.album}|${t.ref}` : null)),
      theme: settings?.theme ?? null,
      stationCount,
      local: localStorage.getItem('hc-upgrade-test'),
    };
  } finally {
    db.close();
  }
}

/** The app's database version as stored (0 when there is none yet). */
const dbVersionInPage = () => indexedDB.databases().then((l) => l.find((d) => d.name === 'hostcaster')?.version ?? 0);

// ---------------------------------------------------------------------------------------------- shared steps
function loadState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    console.error(`No seed state at ${stateFile}: run "node e2e/upgrade.mjs seed" with the older version first`);
    process.exit(2);
  }
}

/** Starts the app with Playwright (as smoke.mjs does) and waits for its page with the database open. */
async function launch(exe = EXE) {
  const app = await _electron.launch({ executablePath: exe, args: extraArgs, timeout: 120000, env: appEnv() });
  const page = await app.firstWindow({ timeout: 60000 });
  await page.waitForLoadState('domcontentloaded');
  // the app opens (and upgrades) its database before its first render (app/src/core/db/db.ts initDb)
  try {
    await page.locator('#root *').first().waitFor({ timeout: 60000 });
  } catch (err) {
    // say why: what the window shows and the app's own log, so a failure on a CI system can be read without a rerun
    await shot(page, 'no-render');
    const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    const userData = await app.evaluate(({ app: a }) => a.getPath('userData')).catch(() => undefined);
    console.log(`the page did not render: url ${page.url()}, text ${JSON.stringify(text.slice(0, 300))}`);
    if (userData) console.log(`last app log lines:\n${logLines(userData).slice(-15).join('\n')}`);
    await app.close().catch(() => undefined);
    throw err;
  }
  return { app, page };
}

const desktopSettingsOf = (userData) => {
  try {
    return JSON.parse(readFileSync(join(userData, 'desktop-settings.json'), 'utf8'));
  } catch (err) {
    return { error: err.code ?? err.message };
  }
};
const logLines = (userData) => {
  try {
    return readFileSync(join(userData, 'logs', 'desktop.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

/** Every check on the seeded data, in a page of the version that must run now. */
async function checkData(page, st, { expectVersion, at }) {
  const bridge = await page.evaluate(() => ({ version: window.hostcasterDesktop?.version, platform: window.hostcasterDesktop?.platform }));
  check(`${at}: the app runs version ${expectVersion}`, bridge.version === expectVersion, JSON.stringify(bridge));
  // the app upgrades its database when it opens it; reading before that would hold the upgrade up
  // (this build's schema when the version is this build or its Update now copy; else at least what was seeded)
  const want = appDbVersion && versionCode(expectVersion) >= versionCode(buildVersion) ? appDbVersion : st.dbVersion;
  const dbv = await until(async () => {
    const v = await page.evaluate(dbVersionInPage);
    return v >= want ? v : undefined;
  }, 30000);
  check(
    `${at}: the app's database is at version ${want}${st.dbVersion < want ? ` (upgraded from ${st.dbVersion})` : ''}`,
    dbv === want,
    `stored ${dbv ?? (await page.evaluate(dbVersionInPage).catch(() => '?'))}, seeded ${st.dbVersion}`,
  );
  const got = await page.evaluate(readInPage, st.marker);
  if (got.error) return check(`${at}: the data can be read`, false, `${got.error}: ${JSON.stringify(got.stores)}`);
  check(`${at}: the station "${st.stationName}" is there`, got.station?.name === st.stationName, JSON.stringify(got.station));
  check(`${at}: its host is there`, got.host?.name === st.hostName && got.station?.hostIds?.[0] === st.hostId, JSON.stringify(got.host));
  const missing = st.tracks.filter((t, i) => got.tracks[i] !== t);
  check(`${at}: the ${st.tracks.length} library songs are there`, missing.length === 0, missing.length ? `missing or changed: ${missing.join(', ')}` : '');
  check(`${at}: the theme setting (${st.theme}) is kept`, got.theme === st.theme, `theme ${got.theme}`);
  check(`${at}: the page's localStorage is kept`, got.local === st.marker, `got ${got.local}`);
  check(`${at}: the starter stations are there too`, got.stationCount >= st.stationCount, `${got.stationCount} stations, seeded ${st.stationCount}`);
  if (st.desktopSetting) {
    const tray = await page.evaluate(() => window.hostcasterDesktop?.tray?.get?.()).catch(() => undefined);
    check(`${at}: the desktop setting "Keep running in the tray" (off) is kept`, tray?.keepInTray === false, JSON.stringify(tray));
  }
  return true;
}

// ---------------------------------------------------------------------------------------------- seed
async function seed() {
  const marker = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const { app, page } = await launch();
  try {
    const version = await page.evaluate(() => window.hostcasterDesktop?.version);
    const userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    check(`seed: version ${version} started (data folder ${userData})`, Boolean(version), version);
    if (userDataOverride) check('seed: the app uses the given data folder', resolve(userData) === userDataOverride, userData);
    const dbVersion = await until(() => page.evaluate(dbVersionInPage), 30000);
    check('seed: the app made its database', dbVersion > 0, `version ${dbVersion}`);
    const s = await page.evaluate(seedInPage, marker);
    if (!check('seed: station, host, 3 library songs and the theme written', !s.error, s.error ?? `theme ${s.theme}, database ${s.dbVersion}`)) return;
    let desktopSetting = false;
    const tray = await page.evaluate(() => window.hostcasterDesktop?.tray?.set?.({ keepInTray: false })).catch(() => undefined);
    desktopSetting = check('seed: desktop setting "Keep running in the tray" turned off', tray?.keepInTray === false, JSON.stringify(tray));

    const st = {
      marker,
      version,
      userData,
      exe: EXE,
      platform: process.platform,
      dbVersion: s.dbVersion,
      theme: s.theme,
      stationName: `Upgrade Test FM ${marker}`,
      hostName: `Upgrade Host ${marker}`,
      hostId: `upgrade-test-host-${marker}`,
      tracks: [1, 2, 3].map((i) => `Upgrade Test Song ${i}|Marker ${marker}|https://example.invalid/upgrade-test/${marker}/${i}.mp3`),
      stationCount: 0,
      desktopSetting,
      seededAt: new Date().toISOString(),
    };
    // the app reads it all back after a reload (nothing it does at start drops it)
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#root *').first().waitFor({ timeout: 60000 });
    const back = await page.evaluate(readInPage, marker);
    st.stationCount = back.stationCount ?? 0;
    await shot(page, 'seeded');
    const ok =
      back.station?.name === st.stationName &&
      back.host?.name === st.hostName &&
      back.tracks?.every((t, i) => t === st.tracks[i]) &&
      back.theme === st.theme &&
      back.local === marker;
    check('seed: the app still has it all after a reload', ok, ok ? '' : JSON.stringify(back).slice(0, 300));
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, `${JSON.stringify(st, null, 2)}\n`);
  } finally {
    await app.close().catch(() => undefined);
  }
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  if (st.desktopSetting) {
    const ds = desktopSettingsOf(st.userData);
    check('seed: desktop-settings.json in the data folder has it', ds.keepInTray === false, JSON.stringify(ds));
  }
}

// ---------------------------------------------------------------------------------------------- verify
async function verify({ expectVersion = process.env.HC_EXPECT_VERSION ?? buildVersion, afterUpdate = false } = {}) {
  const st = loadState();
  note(`verify: seeded by ${st.version} at ${st.seededAt}, marker ${st.marker}; expecting ${expectVersion}`);
  if (versionCode(expectVersion) < versionCode(st.version)) check('verify: the version to check is not older than the seeding one', false, `${expectVersion} < ${st.version}`);
  const startedAt = new Date().toISOString();
  const { app, page } = await launch();
  try {
    const userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    check('verify: the same data folder', resolve(userData) === resolve(st.userData), `${userData} (seeded ${st.userData})`);
    await checkData(page, st, { expectVersion, at: 'verify' });
    if (afterUpdate) {
      await wait(3000);
      const again = await page.getByText(`Updated to ${expectVersion}`).count();
      check('verify: "Updated to" is not shown again', again === 0, `${again} shown`);
    }
    await shot(page, 'verified');
    const started = logLines(st.userData).some((l) => l >= startedAt && l.includes(` started ${expectVersion} `));
    check(`verify: desktop.log says "started ${expectVersion}"`, started);
  } finally {
    await app.close().catch(() => undefined);
  }
  if (st.desktopSetting) {
    const ds = desktopSettingsOf(st.userData);
    check('verify: desktop-settings.json still has it', ds.keepInTray === false, JSON.stringify(ds));
  }
}

// ---------------------------------------------------------------------------------------------- update (Update now)
/** The update package served on 127.0.0.1 with a manifest that offers it (sha256 and size, like a release's). */
async function serveUpdate(file, version) {
  const name = basename(file);
  const size = statSync(file).size;
  const sha256 = await new Promise((res, rej) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => res(h.digest('hex')))
      .on('error', rej);
  });
  const key = process.platform === 'win32' ? 'windows-x64' : 'linux-x64-appimage';
  const served = { manifest: 0, file: 0 };
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path === '/latest.json') {
      served.manifest++;
      const base = `http://127.0.0.1:${server.address().port}`;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({
          version,
          versionCode: versionCode(version),
          released: new Date().toISOString().slice(0, 10),
          notes: ['Upgrade test build (never published)'],
          minimumSupported: 0,
          page: `${base}/download`,
          files: { [key]: { url: `${base}/${encodeURIComponent(name)}`, sha256, size, name } },
        }),
      );
    } else if (path === `/${name}` && req.method === 'GET') {
      served.file++;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size });
      createReadStream(file).pipe(res);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, served, sha256, size, url: `http://127.0.0.1:${server.address().port}/latest.json` };
}

const cdpUp = (port) => fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);

async function appPageOver(browser) {
  return until(() => browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith('app://host-caster/')), 60000);
}

/** The app's main (browser) process id, from the app itself over CDP; Linux: from /proc when CDP can't say. */
async function browserPid(browser, port) {
  try {
    const s = await browser.newBrowserCDPSession();
    const info = await s.send('SystemInfo.getProcessInfo');
    const pid = info.processInfo?.find((p) => p.type === 'browser')?.id;
    if (pid) return pid;
  } catch {
    // older or trimmed CDP: below
  }
  if (process.platform !== 'linux') return undefined;
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try {
      const args = readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0');
      if (args.includes(`--remote-debugging-port=${port}`) && !args.some((a) => a.startsWith('--type='))) return Number(d);
    } catch {
      // gone meanwhile
    }
  }
  return undefined;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const windowsAppPids = () => {
  try {
    const csv = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Host-Caster.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    return [...csv.matchAll(/^"Host-Caster\.exe","(\d+)"/gim)].map((m) => Number(m[1]));
  } catch {
    return [];
  }
};

/**
 * Windows: the installer started the new version without a debugging port, so this test can't drive it. It closes
 * its window like a person (this data has "Keep running in the tray" off, so closing quits); stopped hard only when it
 * does not go.
 */
async function stopWindowsApp() {
  await wait(10000); // its page loads and opens the database first
  spawnSync('taskkill', ['/IM', 'Host-Caster.exe'], { stdio: 'ignore' });
  const gone = await until(() => windowsAppPids().length === 0, 30000, 500);
  if (!gone) {
    note('WARN the new version did not close its window in 30 s; stopping it');
    spawnSync('taskkill', ['/F', '/T', '/IM', 'Host-Caster.exe'], { stdio: 'ignore' });
    await until(() => windowsAppPids().length === 0, 15000, 500);
  }
  check('update: the new version closed', windowsAppPids().length === 0, gone ? 'closed its window' : 'stopped');
}

async function update() {
  if (!['win32', 'linux'].includes(process.platform)) {
    console.log(`::notice title=Update now::Update now is not offered on ${process.platform} (the Mac keeps Download); nothing to test`);
    return;
  }
  const st = loadState();
  const file = process.env.HC_UPDATE_FILE ? resolve(process.env.HC_UPDATE_FILE) : '';
  const next = process.env.HC_UPDATE_VERSION ?? /(\d+\.\d+\.\d+)/.exec(basename(file))?.[1];
  if (!file || !existsSync(file) || !next) {
    console.error('Set HC_UPDATE_FILE to the next version\'s package (Windows: the Setup .exe; Linux: the AppImage)');
    process.exit(2);
  }
  const before = process.platform === 'linux' ? statSync(EXE) : undefined;
  const upd = await serveUpdate(file, next);
  note(`update: serving ${basename(file)} (${(upd.size / 1e6).toFixed(0)} MB, sha256 ${upd.sha256.slice(0, 12)}...) at ${upd.url}`);
  const port = await freePort();
  // version N, started the way a person starts it (plus a debugging port to click through its page)
  const child = spawn(EXE, [...extraArgs, `--remote-debugging-port=${port}`], {
    env: appEnv({ HOSTCASTER_UPDATE_URL: upd.url }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let childErr = '';
  child.stderr.on('data', (d) => (childErr = (childErr + d).slice(-3000)));
  let exited;
  child.on('exit', (code, signal) => (exited = { code, signal }));
  let browser;
  try {
    const up = await until(() => cdpUp(port), 90000);
    if (!check('update: version N started', up, up ? '' : `exit ${JSON.stringify(exited)}: ${childErr.split('\n').slice(-3).join(' ')}`)) return;
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const page = await appPageOver(browser);
    if (!check('update: its window is on app://host-caster', Boolean(page))) return;
    await page.locator('#root *').first().waitFor({ timeout: 60000 });
    const from = await page.evaluate(() => window.hostcasterDesktop?.version);
    check(`update: N is ${from}, older than ${next}`, versionCode(from) < versionCode(next), from);

    // Settings > Desktop app: Check for updates (unless the check at start found it already), then the update
    // (DOM clicks: animations never settle under Xvfb)
    await page.goto('app://host-caster/#/settings/desktop');
    const checkNow = page.getByRole('button', { name: 'Check for updates' });
    const offeredButton = page.getByRole('button', { name: /^(Update now|Restart to update)$/ }).first();
    const shown = (l) => l.isVisible().catch(() => false);
    await until(async () => (await shown(checkNow)) || (await shown(offeredButton)), 30000);
    if (await shown(checkNow)) await checkNow.evaluate((el) => el.click());
    const offered = await offeredButton.waitFor({ timeout: 30000 }).then(() => true, () => false);
    await shot(page, 'offered');
    if (!check(`update: Settings, Desktop app offers ${next}`, offered, `manifest read ${upd.served.manifest}x`)) return;
    // "Download updates by themselves" (on unless turned off): it downloads and checks in the background, then says
    // it is ready; nothing installs before the click
    const restart = page.getByRole('button', { name: 'Restart to update' }).first();
    const ready = await restart.waitFor({ timeout: 180000 }).then(() => true, () => false);
    await shot(page, 'ready');
    const readyText = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
    check(
      'update: it downloaded and checked the update by itself, then offered Restart to update',
      ready && readyText.includes('Downloaded and checked') && !exited,
      `${upd.served.file} download(s)${exited ? '; it quit without a click' : ''}`,
    );
    if (!ready) return;
    const clickedAt = new Date(Date.now() - 1000).toISOString();
    await restart.evaluate((el) => el.click());
    // its states until it quits: the file checked again, installing / restarting (or a failure in plain words)
    const seen = new Set();
    let failure = '';
    const quit = await until(async () => {
      if (exited) return true;
      const text = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
      for (const s of ['Downloading', 'Checking the file', 'Installing', 'Restarting']) if (text.includes(s)) seen.add(s);
      if (/Try again/.test(text)) failure = text.split('\n').find((l) => /couldn|didn|not|wrong|fail/i.test(l)) ?? 'Try again shown';
      return failure ? true : undefined;
    }, 300000, 200);
    check('update: Restart to update checked and installed the file', !failure && Boolean(quit), failure || [...seen].join(' > ') || 'no state seen');
    if (failure || !quit) return;
    const gone = await until(() => exited, 30000);
    check('update: version N quit for the update', Boolean(gone), `${JSON.stringify(exited)}; states seen: ${[...seen].join(' > ')}`);
    await browser.close().catch(() => undefined);
    browser = undefined;
    check('update: the package was downloaded once (Restart to update used the background download)', upd.served.file === 1, `${upd.served.file} download(s)`);

    // N+1 starts by itself (Windows: the installer starts it; AppImage: the new file, with the same arguments)
    const lines = () => logLines(st.userData).filter((l) => l >= clickedAt);
    const started = await until(() => lines().some((l) => l.includes(` started ${next} `)), 300000, 1000);
    check(`update: version ${next} started by itself`, Boolean(started), lines().slice(-4).join(' | '));
    if (!started) return;
    const updated = await until(() => lines().some((l) => l.includes(`updated to ${next} from ${from}`)), 30000, 500);
    check(`update: it knows it was updated from ${from} (desktop.log)`, Boolean(updated));
    check('update: the "Updated to" marker was taken', !existsSync(join(st.userData, 'update-installed.json')));

    if (process.platform === 'linux') {
      const now = statSync(EXE);
      const sum = createHash('sha256').update(readFileSync(EXE)).digest('hex');
      check('update: the AppImage file is the new one, in the same place', sum === upd.sha256 && now.ino !== before.ino, `${sum.slice(0, 12)}...`);
      check('update: the AppImage can still be run (755)', (now.mode & 0o777) === 0o755, (now.mode & 0o777).toString(8));
    }
    if (await until(() => cdpUp(port), 20000)) {
      // the AppImage started the new version with the same arguments: look at it as it is now
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const page2 = await appPageOver(browser);
      if (check(`update: version ${next}'s window`, Boolean(page2))) {
        await page2.locator('#root *').first().waitFor({ timeout: 60000 });
        const toast = await page2.getByText(`Updated to ${next}`).first().waitFor({ timeout: 20000 }).then(() => true, () => false);
        await shot(page2, 'updated');
        check(`update: it says "Updated to ${next}"`, toast);
        await checkData(page2, st, { expectVersion: next, at: 'update' });
      }
      const pid = await browserPid(browser, port);
      await browser.close().catch(() => undefined);
      browser = undefined;
      // quit it like the system does at sign-out (Electron quits cleanly on SIGTERM)
      if (pid) process.kill(pid, 'SIGTERM');
      const down = await until(async () => !(await cdpUp(port)) && (!pid || !alive(pid)), 30000, 500);
      check('update: the new version quit', Boolean(pid) && Boolean(down), `pid ${pid}`);
    } else if (process.platform === 'win32') {
      await stopWindowsApp();
    } else {
      check('update: the new version answers on its debugging port', false, 'it did not start with the same arguments');
      return;
    }
  } finally {
    await browser?.close().catch(() => undefined);
    if (!exited) child.kill();
    await new Promise((r) => upd.server.close(r));
  }
  // and a fresh start of what is installed now: the same data, the new version
  await verify({ expectVersion: next, afterUpdate: true });
}

// ---------------------------------------------------------------------------------------------- run
try {
  if (mode === 'seed') await seed();
  else if (mode === 'verify') await verify();
  else await update();
} catch (err) {
  check(`${mode} finished`, false, String(err?.message ?? err).split('\n')[0]);
}
writeFileSync(out, `${JSON.stringify({ mode, exe: EXE, platform: process.platform, state: stateFile, failed, results }, null, 2)}\n`);
console.log(`${mode}: ${results.length - failed}/${results.length} passed`);
if (failed) console.log(`::error title=Upgrade test (${label})::${results.filter((r) => r.startsWith('FAIL')).join('; ').slice(0, 900)}`);
process.exit(failed ? 1 : 0);
