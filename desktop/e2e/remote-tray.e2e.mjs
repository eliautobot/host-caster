// Your devices in the desktop app, for real in Electron (no server needed):
//  - the remote stream bridge: a page fetch of app://host-caster/_remote/<device>/<song> with a Range header gets bytes
//    the page itself supplies through hostcasterDesktop.remote (head, chunks, end; credit granted by consumed), a
//    whole-file 200, a 3 MB song that only completes when consumed reports flow, an <audio> element playing and
//    seeking a WAV through it, cancel when a reader lets go (also before the head), not_found 404, bad_range 416, and
//    30 seeks in a row leaving nothing open;
//  - the tray: closing the window hides it (the page keeps serving), the one-time notice is recorded, a second launch
//    brings it back, File > Quit really quits; --hidden starts in the tray; with no tray closing quits;
//  - open at sign-in on Linux: ~/.config/autostart/host-caster.desktop written and removed from Settings > Desktop app
//    (screenshots at 1440x900 and 390x844).
//   desktop/scripts/build-app.sh (or: vite build --outDir /tmp/airwave-native-dist; node scripts/stage.mjs --app-dist
//   /tmp/airwave-native-dist); HC_E2E=desktop/e2e/remote-tray.e2e.mjs desktop/e2e/run-xvfb.sh
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const { _electron } = createRequire(resolve(desktopDir, '../app/package.json'))('playwright');
const EXE = process.env.HC_ELECTRON ?? join(desktopDir, 'node_modules/electron/dist/electron');
const STAGE = process.env.HC_STAGE ?? join(desktopDir, '.build/stage');
const shots = process.env.SHOTS ?? '/tmp/hc-native-shots';
mkdirSync(shots, { recursive: true });
let failed = 0;
const t0 = Date.now();
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${String(detail).slice(0, 300)})` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const home = mkdtempSync(join(tmpdir(), 'hc-remote-home-'));
const userData = join(home, 'user-data');
const baseEnv = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  HOSTCASTER_USER_DATA: userData,
  HOSTCASTER_SERVER: 'http://127.0.0.1:9',
  HOSTCASTER_NO_PROTOCOL: '1',
  HOSTCASTER_UPDATE_URL: 'http://127.0.0.1:9/latest.json',
  HOSTCASTER_TRAY: 'on',
};

async function launch({ args = [], env = {} } = {}) {
  const app = await _electron.launch({ executablePath: EXE, args: [STAGE, ...args], env: { ...baseEnv, ...env }, timeout: 60000 });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message ?? e).slice(0, 200)));
  return { app, page, errors };
}

/** A second start of the app: it hands over to the running one and exits. */
function secondLaunch(args = []) {
  return new Promise((res) => {
    // like Playwright's own launch: no Chromium sandbox on Linux test machines (chrome-sandbox is not setuid here)
    const sandbox = process.platform === 'linux' ? ['--no-sandbox'] : [];
    const p = spawn(EXE, [...sandbox, STAGE, ...args], { env: baseEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err = (err + d).slice(-600)));
    const timer = setTimeout(() => {
      p.kill();
      res('timeout');
    }, 30000);
    p.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) console.log(`second launch: code ${code} signal ${signal} ${err.replace(/\s+/g, ' ').slice(-300)}`);
      res(code);
    });
  });
}

const visible = (app) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
async function until(fn, timeout = 10000, every = 200) {
  for (const end = Date.now() + timeout; Date.now() < end; await wait(every)) if (await fn()) return true;
  return Boolean(await fn());
}
const exited = (app) => new Promise((r) => app.process().once('exit', () => r(true)));

/** The page side for the test: a pretend serving device answering from songs made in the page (credit window 256 KB). */
function installServer() {
  const r = window.hostcasterDesktop.remote;
  const log = { requests: [], consumed: {}, cancels: [], ends: [], active: new Map(), offs: [] };
  window.__remote = log;
  const pattern = (n, seed) => {
    const b = new Uint8Array(n);
    for (let i = 0; i < n; i++) b[i] = (i * 31 + seed + (i >> 8)) & 255;
    return b;
  };
  const wav = (seconds, rate) => {
    const n = seconds * rate;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF');
    v.setUint32(4, 36 + n * 2, true);
    w(8, 'WAVE');
    w(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    w(36, 'data');
    v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin((i * 2 * Math.PI * 440) / rate) * 6000), true);
    return new Uint8Array(buf);
  };
  const songs = new Map([
    ['dev-1/s1', { bytes: pattern(300_000, 1), mime: 'audio/mpeg' }],
    ['dev-1/big', { bytes: pattern(3 * 1024 * 1024 + 123, 2), mime: 'audio/flac' }],
    ['dev-1/wav', { bytes: wav(60, 48000), mime: 'audio/wav' }],
  ]);
  log.expected = (song, start, end) => {
    const b = songs.get(song).bytes;
    return Array.from(b.slice(start, end + 1));
  };
  const WINDOW = 256 * 1024;
  const CHUNK = 64 * 1024;
  const pump = (st) => {
    while (!st.done && st.sent < st.length && st.sent - st.consumed < WINDOW) {
      const n = Math.min(CHUNK, st.length - st.sent);
      r.chunk(st.req, st.bytes.subarray(st.start + st.sent, st.start + st.sent + n));
      st.sent += n;
    }
    if (!st.done && st.sent >= st.length) {
      st.done = true;
      log.ends.push(st.req);
      r.end(st.req);
      log.active.delete(st.req);
    }
  };
  log.offs.push(
    r.onConsumed(({ req, bytes }) => {
      log.consumed[req] = (log.consumed[req] ?? 0) + bytes;
      const st = log.active.get(req);
      if (st) {
        st.consumed += bytes;
        pump(st);
      }
    }),
    r.onCancel(({ req }) => {
      log.cancels.push(req);
      const st = log.active.get(req);
      if (st) st.done = true;
      log.active.delete(req);
    }),
    r.onRequest((q) => {
      log.requests.push(q);
      const song = songs.get(q.song);
      if (!song) return r.fail(q.req, 'not_found', 'No such song on that device');
      const total = song.bytes.length;
      if (q.start >= total) return r.fail(q.req, 'bad_range', 'Past the end');
      const end = Math.min(q.end ?? total - 1, total - 1);
      const go = () => {
        if (log.cancels.includes(q.req)) return;
        r.head(q.req, { total, start: q.start, end, mime: song.mime });
        const st = { req: q.req, bytes: song.bytes, start: q.start, length: end - q.start + 1, sent: 0, consumed: 0, done: false };
        log.active.set(q.req, st);
        pump(st);
      };
      // a slow device: its head comes after 1.5 s
      if (q.song === 'dev-1/big' && q.start === 7) setTimeout(go, 1500);
      else go();
    }),
  );
  return [...songs.keys()];
}

try {
  // ------------------------------------------------------------------------------------------- the remote stream
  let { app, page, errors } = await launch();
  const shape = await page.evaluate(() => {
    const d = window.hostcasterDesktop;
    return { remote: Object.keys(d.remote ?? {}).sort(), tray: Object.keys(d.tray ?? {}).sort(), name: typeof d.deviceName === 'function' ? d.deviceName() : null };
  });
  check(
    'preload exposes hostcasterDesktop.remote, .tray {get,set} and .deviceName()',
    shape.remote.join() === 'chunk,end,fail,head,onCancel,onConsumed,onRequest' && shape.tray.join() === 'get,set' && typeof shape.name === 'string' && shape.name.length > 0,
    JSON.stringify(shape),
  );
  await page.evaluate(installServer);

  const ranged = await page.evaluate(async () => {
    const res = await fetch('app://host-caster/_remote/dev-1/s1', { headers: { Range: 'bytes=1000-2999' } });
    const body = new Uint8Array(await res.arrayBuffer());
    const want = window.__remote.expected('dev-1/s1', 1000, 2999);
    return {
      status: res.status,
      range: res.headers.get('content-range'),
      length: res.headers.get('content-length'),
      type: res.headers.get('content-type'),
      accept: res.headers.get('accept-ranges'),
      same: body.length === want.length && body.every((b, i) => b === want[i]),
      req: window.__remote.requests.at(-1),
    };
  });
  check(
    'a page fetch with Range gets 206 and the bytes the page itself supplied',
    ranged.status === 206 && ranged.range === 'bytes 1000-2999/300000' && ranged.length === '2000' && ranged.type === 'audio/mpeg' && ranged.accept === 'bytes' && ranged.same,
    JSON.stringify(ranged),
  );
  check('the page was asked {req, song, start, end}', ranged.req?.song === 'dev-1/s1' && ranged.req.start === 1000 && ranged.req.end === 2999 && /^d\d+$/.test(ranged.req.req), JSON.stringify(ranged.req));

  const whole = await page.evaluate(async () => {
    const res = await fetch('app://host-caster/_remote/dev-1/s1');
    const body = new Uint8Array(await res.arrayBuffer());
    const want = window.__remote.expected('dev-1/s1', 0, 299_999);
    return { status: res.status, range: res.headers.get('content-range'), n: body.length, same: body.every((b, i) => b === want[i]) };
  });
  check('without Range: 200 and the whole song', whole.status === 200 && whole.range === null && whole.n === 300_000 && whole.same, JSON.stringify(whole));

  const big = await page.evaluate(async () => {
    const t = performance.now();
    const res = await fetch('app://host-caster/_remote/dev-1/big', { headers: { Range: 'bytes=0-' } });
    const body = new Uint8Array(await res.arrayBuffer());
    const req = window.__remote.requests.at(-1).req;
    const want = window.__remote.expected('dev-1/big', 0, body.length - 1);
    return { status: res.status, n: body.length, same: body.every((b, i) => b === want[i]), consumed: window.__remote.consumed[req] ?? 0, ms: Math.round(performance.now() - t) };
  });
  check(
    'a 3 MB song streams through a 256 KB credit window (consumed reports flow back as it is read)',
    big.status === 206 && big.n === 3 * 1024 * 1024 + 123 && big.same && big.consumed >= 3 * 1024 * 1024 - 256 * 1024,
    JSON.stringify(big),
  );

  const errs = await page.evaluate(async () => {
    const a = await fetch('app://host-caster/_remote/dev-1/nothing', { headers: { Range: 'bytes=0-' } });
    const b = await fetch('app://host-caster/_remote/dev-1/s1', { headers: { Range: 'bytes=400000-' } });
    const c = await fetch('app://host-caster/_remote/bad');
    return [a.status, b.status, c.status];
  });
  check('not_found -> 404, bad_range -> 416, a bad path -> 404', errs.join() === '404,416,404', errs.join());

  const cancel = await page.evaluate(async () => {
    const res = await fetch('app://host-caster/_remote/dev-1/big', { headers: { Range: 'bytes=1000-' } });
    const req = window.__remote.requests.at(-1).req;
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel();
    for (let i = 0; i < 50 && !window.__remote.cancels.includes(req); i++) await new Promise((r) => setTimeout(r, 100));
    return { cancelled: window.__remote.cancels.includes(req), active: window.__remote.active.has(req) };
  });
  check('a reader letting go = cancel on the page', cancel.cancelled && !cancel.active, JSON.stringify(cancel));

  const early = await page.evaluate(async () => {
    const ctl = new AbortController();
    const p = fetch('app://host-caster/_remote/dev-1/big', { headers: { Range: 'bytes=7-' }, signal: ctl.signal }).catch((e) => e.name);
    await new Promise((r) => setTimeout(r, 300));
    const req = window.__remote.requests.at(-1).req;
    ctl.abort();
    const outcome = await p;
    // the head comes after 1.5 s; then the bridge finds nobody reading
    for (let i = 0; i < 60 && !window.__remote.cancels.includes(req); i++) await new Promise((r) => setTimeout(r, 100));
    return { outcome: String(outcome), cancelled: window.__remote.cancels.includes(req), active: window.__remote.active.has(req) };
  });
  check('a request dropped before its head is cancelled once the head comes', early.cancelled && !early.active, JSON.stringify(early));

  const seeks = await page.evaluate(async () => {
    const before = window.__remote.requests.length;
    for (let i = 0; i < 30; i++) {
      const start = (i * 99_991) % 2_000_000;
      const res = await fetch('app://host-caster/_remote/dev-1/big', { headers: { Range: `bytes=${start}-` } });
      const reader = res.body.getReader();
      await reader.read();
      await reader.cancel();
    }
    for (let i = 0; i < 30 && window.__remote.active.size; i++) await new Promise((r) => setTimeout(r, 100));
    const reqs = window.__remote.requests.slice(before).map((q) => q.req);
    return { asked: reqs.length, ended: reqs.filter((q) => window.__remote.cancels.includes(q) || window.__remote.ends.includes(q)).length, open: window.__remote.active.size };
  });
  check('30 seeks in a row: every request ends or is cancelled, nothing left open', seeks.asked === 30 && seeks.ended === 30 && seeks.open === 0, JSON.stringify(seeks));

  const audio = await page.evaluate(async () => {
    const el = new Audio();
    el.muted = true;
    el.src = 'app://host-caster/_remote/dev-1/wav';
    const before = window.__remote.requests.length;
    await el.play().catch((e) => (window.__playErr = String(e)));
    const t = performance.now();
    while (el.currentTime < 1 && performance.now() - t < 15000) await new Promise((r) => setTimeout(r, 100));
    const first = el.currentTime;
    el.currentTime = 50;
    const t2 = performance.now();
    while (el.currentTime < 51 && performance.now() - t2 < 15000) await new Promise((r) => setTimeout(r, 100));
    const after = el.currentTime;
    const reqs = window.__remote.requests.slice(before);
    el.pause();
    el.removeAttribute('src');
    el.load();
    return { first, after, duration: el.duration, err: el.error?.message ?? window.__playErr ?? null, starts: reqs.map((q) => q.start) };
  });
  check('an <audio> element plays a song from the bridge', audio.first >= 1 && !audio.err, JSON.stringify(audio));
  check('and seeks (a range request from the middle, playing on from 50 s)', audio.after >= 51 && audio.starts.some((s) => s > 4_000_000), JSON.stringify(audio));

  // a frame of another origin (sandboxed, opaque) asking for the app's songs is refused before the page hears of it
  const foreign = await page.evaluate(async () => {
    const before = window.__remote.requests.length;
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', '');
    f.srcdoc = '<audio src="app://host-caster/_remote/dev-1/s1" preload="auto" autoplay muted></audio><img src="app://host-caster/_remote/dev-1/s1">';
    document.body.append(f);
    await new Promise((r) => setTimeout(r, 2500));
    f.remove();
    return { asked: window.__remote.requests.length - before };
  });
  check('a frame of another origin cannot use the bridge (refused before the page is asked)', foreign.asked === 0, JSON.stringify(foreign));

  // ------------------------------------------------------------------------------------------- the tray
  await page.goto('app://host-caster/#/settings/desktop');
  const card = page.getByRole('heading', { name: 'Keep Host-Caster running' });
  const cardOk = await card.waitFor({ timeout: 30000 }).then(() => true, () => false);
  const keepSwitch = page.getByRole('switch', { name: /Keep running in the tray when I close the window/ });
  const loginSwitch = page.getByRole('switch', { name: /Open Host-Caster when I sign in to this computer/ });
  check(
    'Settings > Desktop app: "Keep running in the tray" on, "Open Host-Caster when I sign in" off',
    cardOk && (await keepSwitch.getAttribute('aria-checked')) === 'true' && (await loginSwitch.getAttribute('aria-checked')) === 'false',
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(shots, 'desktop-tray-settings-1440.png') });
  const autostartFile = join(home, '.config/autostart/host-caster.desktop');
  await loginSwitch.click();
  const written = await until(() => existsSync(autostartFile));
  const entry = written ? readFileSync(autostartFile, 'utf8') : '';
  check(
    'turning on "Open Host-Caster when I sign in" writes ~/.config/autostart/host-caster.desktop with --hidden',
    written && entry.includes(`Exec=${realpathSync(EXE)} ${STAGE} --hidden`) && (await loginSwitch.getAttribute('aria-checked')) === 'true',
    entry.split('\n').find((l) => l.startsWith('Exec=')),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(shots, 'desktop-tray-settings-390.png') });
  await loginSwitch.click();
  check('turning it off removes the file', await until(() => !existsSync(autostartFile)));
  await page.setViewportSize({ width: 1440, height: 900 });

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  const hidden = await until(async () => (await visible(app)).join() === 'false', 5000);
  check('closing the window hides it to the tray (the app keeps running)', hidden && !app.process().killed, JSON.stringify(await visible(app)));
  // the notice counts as shown only once the desktop showed it (run-xvfb.sh's stand-in notification server, when there)
  const settingsNow = () => JSON.parse(readFileSync(join(userData, 'desktop-settings.json'), 'utf8'));
  const notifyLog = process.env.HC_NOTIFY_LOG;
  const shownNotices = () => (notifyLog && existsSync(notifyLog) ? readFileSync(notifyLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  if (notifyLog) await until(() => settingsNow().trayNoticeShown === true, 8000);
  else await wait(5000);
  const saved = settingsNow();
  const notices = shownNotices().filter((n) => n.summary === 'Host-Caster is still running');
  check(
    notifyLog ? 'the first close shows the one-time notice, then records it' : 'with no notification server the notice is not recorded (tried again next time)',
    saved.keepInTray === true && (notifyLog ? saved.trayNoticeShown === true && notices.length === 1 && /tray icon/.test(notices[0].body) : saved.trayNoticeShown === false),
    JSON.stringify({ saved, notices }),
  );
  const logText = readFileSync(join(userData, 'logs/desktop.log'), 'utf8');
  check(
    'the tray icon was made without errors; the log says tray=yes and the first close',
    /started \S+ .*tray=yes/.test(logText) && !/ tray: /.test(logText) && /window closed to the tray \(first time\)/.test(logText),
    logText.split('\n').filter((l) => /tray|started/.test(l)).join(' | ').slice(0, 300),
  );
  const servesHidden = await page.evaluate(async () => {
    const res = await fetch('app://host-caster/_remote/dev-1/s1', { headers: { Range: 'bytes=0-99' } });
    return { status: res.status, n: (await res.arrayBuffer()).byteLength, visible: document.visibilityState };
  });
  check('while in the tray the page still runs and serves', servesHidden.status === 206 && servesHidden.n === 100, JSON.stringify(servesHidden));
  // an encoded slash (or underscore) would skip the request gate: routed on the raw path, it is not found
  const encoded = await page.evaluate(async () => {
    const out = [];
    for (const u of ['app://host-caster/_remote%2Fdev-1/s1', 'app://host-caster/%5Fremote/dev-1/s1']) {
      const res = await fetch(u, { headers: { Range: 'bytes=0-99' } }).catch(() => undefined);
      out.push(res ? res.status : 0);
    }
    return out;
  });
  check('an encoded /_remote/ path is not served (404)', encoded.every((s) => s === 404), JSON.stringify(encoded));
  const code = await secondLaunch();
  const back = await until(async () => (await visible(app)).join() === 'true', 10000);
  check('a second launch hands over and brings the window back', code === 0 && back, `exit ${code}, visible ${JSON.stringify(await visible(app))}`);
  const hiddenLaunch = await secondLaunch(['--hidden']);
  check('a second launch with --hidden leaves the window as it is', hiddenLaunch === 0 && (await visible(app)).join() === 'true');

  const gone = exited(app);
  await app.evaluate(({ Menu }) => {
    const find = (items) => {
      for (const i of items) {
        if (i.role === 'quit') return i;
        const sub = i.submenu && find(i.submenu.items);
        if (sub) return sub;
      }
      return null;
    };
    find(Menu.getApplicationMenu().items).click();
  });
  check('File > Quit really quits (not just hides)', await Promise.race([gone, wait(15000).then(() => false)]));
  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  // ------------------------------------------------------------------------------------------- --hidden start
  ({ app, page } = await launch({ args: ['--hidden'] }));
  await page.waitForFunction(() => Boolean(window.hostcasterDesktop?.remote), null, { timeout: 30000 });
  await wait(2500);
  check('--hidden starts in the tray (no window shown)', (await visible(app)).join() === 'false', JSON.stringify(await visible(app)));
  await page.evaluate(installServer);
  const hiddenServe = await page.evaluate(async () => {
    const res = await fetch('app://host-caster/_remote/dev-1/s1', { headers: { Range: 'bytes=10-19' } });
    return res.status;
  });
  check('started hidden, it serves', hiddenServe === 206);
  const shown = await secondLaunch();
  check('opening it again shows the window', shown === 0 && (await until(async () => (await visible(app)).join() === 'true', 10000)));
  await app.close();

  // ------------------------------------------------------------------------------------------- no tray
  ({ app, page } = await launch({ env: { HOSTCASTER_TRAY: 'off' } }));
  await page.waitForFunction(() => Boolean(window.hostcasterDesktop?.tray), null, { timeout: 30000 });
  const noTray = await page.evaluate(() => window.hostcasterDesktop.tray.get());
  check('a desktop without a tray says so', noTray.trayAvailable === false && noTray.keepInTray === true, JSON.stringify(noTray));
  await page.goto('app://host-caster/#/settings/desktop');
  const noTrayNote = await page.getByText('This desktop shows no tray icons, so closing the window quits Host-Caster.').waitFor({ timeout: 20000 }).then(() => true, () => false);
  check('Settings says closing quits on this desktop', noTrayNote);
  await page.screenshot({ path: join(shots, 'desktop-tray-settings-no-tray.png') });
  const quits = exited(app);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  check('without a tray, closing the window quits', await Promise.race([quits, wait(15000).then(() => false)]));

  // ------------------------------------------------------------------------------------------- the setting off
  ({ app, page } = await launch());
  await page.waitForFunction(() => Boolean(window.hostcasterDesktop?.tray), null, { timeout: 30000 });
  const viaSettings = await page.evaluate(async () => {
    const s = await window.hostcasterDesktop.setSettings({ keepInTray: false, trayNoticeShown: false });
    return { page: 'keepInTray' in s, tray: (await window.hostcasterDesktop.tray.get()).keepInTray };
  });
  check('setSettings neither shows nor changes the tray keys', !viaSettings.page && viaSettings.tray === true, JSON.stringify(viaSettings));
  const off = await page.evaluate(() => window.hostcasterDesktop.tray.set({ keepInTray: false }));
  check('the tray setting can be turned off', off.keepInTray === false && off.trayAvailable === true, JSON.stringify(off));
  const quits2 = exited(app);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  check('with it off, closing the window quits', await Promise.race([quits2, wait(15000).then(() => false)]));
  const after = JSON.parse(readFileSync(join(userData, 'desktop-settings.json'), 'utf8'));
  check('the tray bridge saved it (and the notice stays as it was)', after.keepInTray === false && after.trayNoticeShown === saved.trayNoticeShown, JSON.stringify(after));
} catch (err) {
  check('run', false, err instanceof Error ? err.stack?.split('\n').slice(0, 4).join(' | ') : String(err));
} finally {
  rmSync(home, { recursive: true, force: true });
}
console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
process.exit(failed ? 1 : 0);
