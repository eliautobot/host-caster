// "Update now": the download and its checks against a local server, which method each computer uses, the installer
// arguments, the AppImage swap, the .deb opener, the marker, cleanup, and that the data folder is never touched.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, symlinkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, closeSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import {
  cleanAppImageEnv,
  cleanup,
  createInstaller,
  downloadDir,
  installMethod,
  MARKER,
  NSIS_ARGS,
  openWithSystemInstaller,
  privateUpdateRoot,
  relaunchAppImage,
  runWindowsInstaller,
  swapAppImage,
  takeMarker,
  UNINSTALLER,
  updateFileName,
  UPDATE_DIR,
  writeMarker,
} from '../main/install.js';
import { downloadUpdate } from '../main/download.js';

const sandbox = mkdtempSync(join(tmpdir(), 'hc-install-test-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));
let n = 0;
const fresh = (name = 'd') => {
  const d = join(sandbox, `${name}-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const sha = (b) => createHash('sha256').update(b).digest('hex');
const BODY = Buffer.alloc(300_000, 7);
BODY.write('Host-Caster 0.2.0');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A file server on 127.0.0.1: /good, /redirect (to /good), /to-http, /cut (stops half way), /more, /stall, /missing. */
const hits = [];
const server = createServer((req, res) => {
  hits.push(req.url);
  if (['/good', '/Host-Caster-0.2.0-linux-x86_64.AppImage', '/Host-Caster-0.2.0-linux-amd64.deb', '/Host-Caster-Setup-0.2.0-x64.exe'].includes(req.url)) {
    res.writeHead(200, { 'content-length': BODY.length });
    res.end(BODY);
  } else if (req.url === '/redirect') {
    res.writeHead(302, { location: '/good' });
    res.end();
  } else if (req.url === '/to-http') {
    res.writeHead(302, { location: 'http://host-caster.invalid/good' });
    res.end();
  } else if (req.url === '/cut') {
    res.writeHead(200, { 'content-length': BODY.length });
    res.write(BODY.subarray(0, 100_000), () => setTimeout(() => res.destroy(), 20));
  } else if (req.url === '/more') {
    res.writeHead(200); // no length: chunked
    res.write(BODY);
    res.end(Buffer.alloc(10));
  } else if (req.url === '/stall') {
    res.writeHead(200, { 'content-length': BODY.length });
    res.write(BODY.subarray(0, 10));
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(() => {
  server.closeAllConnections();
  server.close();
});
const base = `http://127.0.0.1:${server.address().port}`;

const dl = (path, over = {}) => {
  const dir = fresh('dl');
  return { dir, run: () => downloadUpdate({ url: `${base}${path}`, sha256: sha(BODY), size: BODY.length, dir, name: 'Host-Caster.AppImage', ...over }) };
};
const rejectsWith = (p, code) => assert.rejects(p, (err) => err.code === code || assert.fail(`expected ${code}, got ${err.code}: ${err.message}`));

test('download: a good file is saved, its progress told, the size and SHA-256 checked', async () => {
  const progress = [];
  let verified = false;
  const { dir, run } = dl('/good', { onProgress: (r, t) => progress.push([r, t]), onVerify: () => (verified = true) });
  const file = await run();
  assert.equal(file, join(dir, 'Host-Caster.AppImage'));
  assert.deepEqual(readFileSync(file), BODY);
  assert.deepEqual(readdirSync(dir), ['Host-Caster.AppImage']); // no .part left
  assert.deepEqual(progress.at(-1), [BODY.length, BODY.length]);
  assert.equal(verified, true);
});

test('download: redirects are followed on this computer; a redirect to plain http elsewhere is refused', async () => {
  assert.deepEqual(readFileSync(await dl('/redirect').run()), BODY);
  const bad = dl('/to-http');
  await rejectsWith(bad.run(), 'insecure');
  assert.deepEqual(readdirSync(bad.dir), []);
});

test('download: a wrong hash or size is refused and nothing stays', async () => {
  const wrongHash = dl('/good', { sha256: 'b'.repeat(64) });
  await rejectsWith(wrongHash.run(), 'hash');
  assert.deepEqual(readdirSync(wrongHash.dir), []);
  // the server announces another size than the release
  const wrongSize = dl('/good', { size: BODY.length - 1 });
  await rejectsWith(wrongSize.run(), 'size');
  assert.deepEqual(readdirSync(wrongSize.dir), []);
  // more bytes than the release says, without a length header
  const more = dl('/more');
  await rejectsWith(more.run(), 'size');
  assert.deepEqual(readdirSync(more.dir), []);
});

test('download: too large, no checksum and not found are refused (too large before asking anything)', async () => {
  const before = hits.length;
  await rejectsWith(dl('/good', { maxBytes: 1000 }).run(), 'too_large');
  await rejectsWith(dl('/good', { size: 700 * 1024 * 1024 }).run(), 'too_large');
  assert.equal(hits.length, before);
  await rejectsWith(dl('/good', { sha256: undefined }).run(), 'no_checksum');
  await rejectsWith(dl('/good', { size: undefined }).run(), 'no_checksum');
  await rejectsWith(dl('/missing').run(), 'http');
  await rejectsWith(downloadUpdate({ url: 'http://host-caster.invalid/a', sha256: sha(BODY), size: 3, dir: fresh(), name: 'a' }), 'insecure');
});

test('download: an interrupted or stalled download fails cleanly', async () => {
  const cut = dl('/cut');
  await rejectsWith(cut.run(), 'interrupted');
  assert.deepEqual(readdirSync(cut.dir), []);
  const stall = dl('/stall', { idleMs: 300 });
  await rejectsWith(stall.run(), 'interrupted');
  assert.deepEqual(readdirSync(stall.dir), []);
});

const update = (over = {}) => ({
  version: '0.2.0',
  versionCode: 20000,
  url: 'https://github.com/o/r/releases/download/v0.2.0/Host-Caster-Setup-0.2.0-x64.exe',
  sha256: 'a'.repeat(64),
  size: 100,
  file: 'windows-x64',
  ...over,
});

test('plan: the Setup on Windows, AppImage and .deb on Linux; the zip, macOS and unchecked files download', () => {
  const winDir = 'C:\\Users\\a\\AppData\\Local\\Programs\\Host-Caster';
  const installed = (p) => p.endsWith(UNINSTALLER);
  const win = { platform: 'win32', execPath: join(winDir, 'Host-Caster.exe'), env: {} };
  assert.equal(installMethod(update(), { ...win, exists: installed }), 'windows');
  assert.equal(installMethod(update(), { ...win, exists: () => false }), undefined); // the zip
  assert.equal(installMethod(update({ url: 'https://h.example/Host-Caster-0.2.0-win-x64.zip' }), { ...win, exists: installed }), undefined);
  assert.equal(installMethod(update({ sha256: undefined }), { ...win, exists: installed }), undefined);
  assert.equal(installMethod(update({ size: undefined }), { ...win, exists: installed }), undefined);
  assert.equal(installMethod(update(), { ...win, exists: installed, isPackaged: false }), undefined);
  const mac = update({ file: 'mac-universal', url: 'https://h.example/Host-Caster-0.2.0-mac-universal.dmg' });
  assert.equal(installMethod(mac, { platform: 'darwin', execPath: '/Applications/Host-Caster.app/Contents/MacOS/Host-Caster', env: {}, exists: () => true }), undefined);
  const appImage = update({ file: 'linux-x64-appimage', url: 'https://h.example/Host-Caster-0.2.0-linux-x86_64.AppImage' });
  const deb = update({ file: 'linux-x64-deb', url: 'https://h.example/Host-Caster-0.2.0-linux-amd64.deb' });
  const asAppImage = { platform: 'linux', execPath: '/tmp/.mount_HostXY/host-caster', env: { APPIMAGE: '/home/a/Apps/Host-Caster.AppImage' }, exists: () => false };
  assert.equal(installMethod(appImage, asAppImage), 'appimage');
  assert.equal(installMethod(deb, asAppImage), undefined);
  const asDeb = { platform: 'linux', execPath: '/opt/Host-Caster/host-caster', env: {}, exists: (p) => p === '/var/lib/dpkg/info/host-caster.list' };
  assert.equal(installMethod(deb, asDeb), 'deb');
  assert.equal(installMethod(appImage, asDeb), undefined);
  assert.equal(installMethod(deb, { ...asDeb, execPath: '/home/a/host-caster/host-caster' }), undefined); // unpacked
  assert.equal(installMethod(deb, { ...asDeb, execPath: '/tmp/x/host-caster', exists: () => false, env: { HOSTCASTER_INSTALLED_FROM: 'deb' } }), 'deb');
  assert.equal(updateFileName(appImage, 'appimage'), 'Host-Caster-0.2.0-linux-x86_64.AppImage');
  assert.equal(updateFileName(update({ url: 'https://h.example/a%2F..%2FSetup.exe' }), 'windows'), 'Setup.exe');
  assert.equal(updateFileName(update({ url: 'https://h.example/Host%20Caster%3B.exe' }), 'windows'), 'Host-Caster-0.2.0.exe');
  assert.equal(downloadDir('/tmp', '../../etc'), join('/tmp', UPDATE_DIR, 'next'));
});

/** A stand-in for child_process.spawn: records the call, starts (and exits with `code`) on the next ticks. */
function fakeSpawn(calls, { code = 0, fail } = {}) {
  return (cmd, args, options) => {
    const child = new EventEmitter();
    child.unref = () => (child.unrefed = true);
    calls.push({ cmd, args, options, child });
    setImmediate(() => {
      if (fail) child.emit('error', Object.assign(new Error(fail), { code: fail }));
      else {
        child.emit('spawn');
        setImmediate(() => child.emit('exit', code));
      }
    });
    return child;
  };
}

test('Windows: the installer runs detached with the silent update arguments', async () => {
  assert.deepEqual(NSIS_ARGS, ['--updated', '/S', '--force-run']);
  const calls = [];
  await runWindowsInstaller('C:\\Temp\\host-caster-update\\0.2.0\\Setup.exe', { spawn: fakeSpawn(calls) });
  assert.equal(calls[0].cmd, 'C:\\Temp\\host-caster-update\\0.2.0\\Setup.exe');
  assert.deepEqual(calls[0].args, NSIS_ARGS);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].child.unrefed, true);
  await rejectsWith(runWindowsInstaller('x.exe', { spawn: fakeSpawn([], { fail: 'EACCES' }) }), 'start');
});

test('AppImage: replaced in one step, permissions kept, the running copy keeps reading the old file', async () => {
  const apps = fresh('apps');
  const target = join(apps, 'Host-Caster.AppImage');
  writeFileSync(target, 'old version');
  chmodSync(target, 0o775);
  writeFileSync(join(apps, 'notes.txt'), 'mine');
  const newFile = join(fresh('dl'), 'Host-Caster-0.2.0-linux-x86_64.AppImage');
  writeFileSync(newFile, BODY);
  const fd = openSync(target, 'r'); // like the running AppImage
  const r = await swapAppImage({ file: newFile, target, sha256: sha(BODY), downloadsDir: fresh('downloads') });
  assert.deepEqual(r, { replaced: target });
  assert.deepEqual(readFileSync(target), BODY);
  assert.equal(statSync(target).mode & 0o777, 0o775);
  assert.deepEqual(readdirSync(apps).sort(), ['Host-Caster.AppImage', 'notes.txt']);
  const buf = Buffer.alloc(11);
  readSync(fd, buf, 0, 11, 0);
  closeSync(fd);
  assert.equal(buf.toString(), 'old version');
  // a plain 644 file becomes runnable
  writeFileSync(target, 'old');
  chmodSync(target, 0o644);
  await swapAppImage({ file: newFile, target, sha256: sha(BODY), downloadsDir: fresh('downloads') });
  assert.equal(statSync(target).mode & 0o777, 0o755);
  // the copy is checked again before it replaces anything
  writeFileSync(target, 'old');
  await rejectsWith(swapAppImage({ file: newFile, target, sha256: 'c'.repeat(64), downloadsDir: fresh('downloads') }), 'hash');
  assert.equal(readFileSync(target, 'utf8'), 'old');
  assert.deepEqual(readdirSync(apps).sort(), ['Host-Caster.AppImage', 'notes.txt']);
});

test('AppImage: a folder that cannot be written keeps the old file; the new one goes to Downloads', { skip: process.getuid?.() === 0 }, async () => {
  const apps = fresh('ro');
  const target = join(apps, 'Host-Caster.AppImage');
  writeFileSync(target, 'old version');
  chmodSync(target, 0o755);
  chmodSync(apps, 0o555);
  const newFile = join(fresh('dl'), 'Host-Caster-0.2.0-linux-x86_64.AppImage');
  writeFileSync(newFile, BODY);
  const downloads = join(fresh('home'), 'Downloads');
  try {
    const r = await swapAppImage({ file: newFile, target, sha256: sha(BODY), downloadsDir: downloads });
    assert.deepEqual(r, { saved: join(downloads, 'Host-Caster-0.2.0-linux-x86_64.AppImage') });
    assert.equal(readFileSync(target, 'utf8'), 'old version');
    assert.deepEqual(readdirSync(apps), ['Host-Caster.AppImage']);
    assert.deepEqual(readFileSync(r.saved), BODY);
    assert.equal(statSync(r.saved).mode & 0o111, 0o111);
    assert.deepEqual(readdirSync(downloads), ['Host-Caster-0.2.0-linux-x86_64.AppImage']);
  } finally {
    chmodSync(apps, 0o755);
  }
});

test('AppImage: the new one starts only after this process is gone, without the old mount in its environment', async () => {
  const dir = fresh('relaunch');
  const out = join(dir, 'started.txt');
  const target = join(dir, 'Host-Caster.AppImage');
  writeFileSync(target, `#!/bin/sh\nheld=$(for f in /proc/$$/fd/*; do readlink "$f"; done | grep -c held.txt)\necho "$APPDIR|$PATH|$*|$held" > "${out}"\n`);
  chmodSync(target, 0o755);
  const old = spawn('sleep', ['1.2']);
  const env = { ...process.env, APPDIR: '/tmp/.mount_old', APPIMAGE: target, PATH: `/tmp/.mount_old:/tmp/.mount_old/usr/bin:${process.env.PATH}` };
  // files this app holds without close-on-exec (here fds 3 and 12 handed over by spawn) never reach the new one
  const held = openSync(join(dir, 'held.txt'), 'w');
  const leaky = (cmd, args, options) => spawn(cmd, args, { ...options, stdio: ['ignore', 'ignore', 'ignore', held, ...Array(8).fill('ignore'), held] });
  await relaunchAppImage({ target, args: ['--no-sandbox', '--a b'], pid: old.pid, env, spawn: leaky });
  closeSync(held);
  await wait(600);
  assert.equal(existsSync(out), false);
  await new Promise((r) => old.on('exit', r));
  for (let i = 0; i < 40 && !existsSync(out); i++) await wait(100);
  const [appdir, path, args, fds] = readFileSync(out, 'utf8').trim().split('|');
  assert.equal(appdir, '');
  assert.equal(args, '--no-sandbox --a b');
  assert.equal(fds, '0'); // the held file is not open in the new one
  assert.equal(path.includes('.mount_old'), false);
  assert.deepEqual(cleanAppImageEnv({ APPDIR: '/m', APPIMAGE: '/a', OWD: '/h', ARGV0: 'x', LD_LIBRARY_PATH: '/m/usr/lib', PATH: '/m:/usr/bin', HOME: '/h' }), {
    PATH: '/usr/bin',
    HOME: '/h',
  });
});

test('.deb: the system installer opens the file; a failing opener is reported', async () => {
  const dir = fresh('deb');
  const log = join(dir, 'opened.txt');
  const opener = join(dir, 'fake-xdg-open');
  writeFileSync(opener, `#!/bin/sh\necho "$1" > "${log}"\n`);
  chmodSync(opener, 0o755);
  await openWithSystemInstaller('/tmp/x/Host-Caster-0.2.0-linux-amd64.deb', { env: { ...process.env, HOSTCASTER_XDG_OPEN: opener } });
  assert.equal(readFileSync(log, 'utf8').trim(), '/tmp/x/Host-Caster-0.2.0-linux-amd64.deb');
  await rejectsWith(openWithSystemInstaller('/x.deb', { spawn: fakeSpawn([], { code: 3 }) }), 'opener');
  await rejectsWith(openWithSystemInstaller('/x.deb', { spawn: fakeSpawn([], { fail: 'ENOENT' }) }), 'opener');
});

test('marker: "Updated to" once for the version it names; a pending .deb waits, old or broken markers go', async () => {
  const data = fresh('data');
  await writeMarker(data, { from: '0.1.12', to: '0.1.13', method: 'appimage' });
  assert.deepEqual(await takeMarker(data, '0.1.13'), { version: '0.1.13', from: '0.1.12' });
  assert.equal(existsSync(join(data, MARKER)), false);
  assert.equal(await takeMarker(data, '0.1.13'), undefined);
  // the .deb still in the system's installer: this start is the old version, the marker waits
  await writeMarker(data, { from: '0.1.12', to: '0.1.13', method: 'deb' });
  assert.equal(await takeMarker(data, '0.1.12'), undefined);
  assert.equal(existsSync(join(data, MARKER)), true);
  assert.equal(await takeMarker(data, '0.1.12', Date.now() + 15 * 24 * 3600e3), undefined);
  assert.equal(existsSync(join(data, MARKER)), false);
  // a failed Windows install left it: the old version starts, it goes
  await writeMarker(data, { from: '0.1.12', to: '0.1.13', method: 'windows' });
  assert.equal(await takeMarker(data, '0.1.12'), undefined);
  assert.equal(existsSync(join(data, MARKER)), false);
  writeFileSync(join(data, MARKER), '{nope');
  assert.equal(await takeMarker(data, '0.1.13'), undefined);
  assert.equal(existsSync(join(data, MARKER)), false);
});

test('cleanup: download folders and an AppImage temp file go; an update on its way and other files stay', async () => {
  const temp = fresh('temp');
  const apps = fresh('apps');
  for (const v of ['0.1.13', '0.1.14']) {
    mkdirSync(join(temp, UPDATE_DIR, v), { recursive: true });
    writeFileSync(join(temp, UPDATE_DIR, v, 'f'), 'x');
  }
  writeFileSync(join(apps, '.host-caster-update-123.AppImage'), 'x');
  writeFileSync(join(apps, 'Host-Caster.AppImage'), 'x');
  await cleanup({ tempDir: temp, keep: join(temp, UPDATE_DIR, '0.1.14') });
  assert.deepEqual(readdirSync(join(temp, UPDATE_DIR)), ['0.1.14']);
  await cleanup({ tempDir: temp, appImage: join(apps, 'Host-Caster.AppImage') });
  assert.equal(existsSync(join(temp, UPDATE_DIR)), false);
  assert.deepEqual(readdirSync(apps), ['Host-Caster.AppImage']);
});

test('the update folder is private (700) and never a link someone put in a shared temp folder', async () => {
  const temp = fresh('shared-tmp');
  const root = await privateUpdateRoot(temp, 'linux');
  assert.equal(statSync(root).mode & 0o777, 0o700);
  chmodSync(root, 0o777);
  await privateUpdateRoot(temp, 'linux');
  assert.equal(statSync(root).mode & 0o777, 0o700);
  // a link planted where the folder goes: refused for downloads, and cleanup leaves what it points to alone
  const victim = fresh('my-documents');
  writeFileSync(join(victim, 'keep.txt'), 'mine');
  const temp2 = fresh('shared-tmp');
  symlinkSync(victim, join(temp2, UPDATE_DIR));
  await rejectsWith(privateUpdateRoot(temp2, 'linux'), 'disk');
  await cleanup({ tempDir: temp2, platform: 'linux' });
  assert.deepEqual(readdirSync(victim), ['keep.txt']);
});

/** every file under `root`: path -> sha256 + mode */
function snapshot(root) {
  const out = new Map();
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(relative(root, p), `${sha(readFileSync(p))}:${statSync(p).mode}`);
    }
  };
  walk(root);
  return out;
}

function lab() {
  const root = fresh('lab');
  const dirs = Object.fromEntries(['data', 'temp', 'apps', 'downloads', 'opt'].map((k) => [k, join(root, k)]));
  for (const d of Object.values(dirs)) mkdirSync(d);
  writeFileSync(join(dirs.data, 'desktop-settings.json'), '{"checkUpdates":true}');
  mkdirSync(join(dirs.data, 'IndexedDB', 'app_host-caster_0.indexeddb.leveldb'), { recursive: true });
  writeFileSync(join(dirs.data, 'IndexedDB', 'app_host-caster_0.indexeddb.leveldb', '000003.log'), 'stations, hosts, library');
  writeFileSync(join(dirs.data, 'music-folders.json'), '[{"id":"a","path":"/home/a/Music"}]');
  return { root, ...dirs };
}

/** what changed under the lab between two snapshots */
const changes = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).sort();

test('Update now (AppImage): downloads, checks, replaces, relaunches; only temp, the AppImage and the marker change', async () => {
  const L = lab();
  const target = join(L.apps, 'Host-Caster.AppImage');
  writeFileSync(target, 'old');
  chmodSync(target, 0o755);
  const before = snapshot(L.root);
  const calls = [];
  const states = [];
  let quits = 0;
  const installer = createInstaller({
    version: '0.1.12',
    platform: 'linux',
    env: { ...process.env, APPIMAGE: target, APPDIR: '/tmp/.mount_x' },
    execPath: '/tmp/.mount_x/host-caster',
    tempDir: L.temp,
    userData: L.data,
    downloadsDir: L.downloads,
    spawn: fakeSpawn(calls),
    relaunchArgs: () => ['--no-sandbox'],
    quit: () => quits++,
    onState: (s) => states.push(s.phase),
    progressEveryMs: 0,
  });
  const u = update({ file: 'linux-x64-appimage', url: `${base}/Host-Caster-0.2.0-linux-x86_64.AppImage`, sha256: sha(BODY), size: BODY.length });
  assert.equal(installer.method(u), 'appimage');
  const end = await installer.install(u);
  assert.equal(end.phase, 'restarting', end.message);
  assert.equal(quits, 1);
  assert.deepEqual([...new Set(states)], ['downloading', 'verifying', 'restarting']);
  assert.deepEqual(readFileSync(target), BODY);
  assert.match(calls[0].cmd, /^\/bin\/(ba)?sh$/);
  assert.deepEqual(calls[0].args.slice(-2), [target, '--no-sandbox']);
  assert.equal(calls[0].options.env.APPDIR, undefined);
  const changed = changes(before, snapshot(L.root));
  const allowed = (p) => p.startsWith(join('temp', UPDATE_DIR) + '/') || p === join('apps', 'Host-Caster.AppImage') || p === join('data', MARKER);
  assert.deepEqual(changed.filter((p) => !allowed(p)), []);
  assert.ok(changed.includes(join('data', MARKER)));
  assert.equal(JSON.parse(readFileSync(join(L.data, MARKER), 'utf8')).to, '0.2.0');
  // the next start: the download folder goes, the toast once
  await installer.cleanup();
  assert.equal(existsSync(join(L.temp, UPDATE_DIR)), false);
  assert.deepEqual(await takeMarker(L.data, '0.2.0'), { version: '0.2.0', from: '0.1.12' });
  assert.deepEqual(changes(before, snapshot(L.root)), [join('apps', 'Host-Caster.AppImage')]);
});

test('Update now (Windows, .deb, failures): installer + quit, installer opened, wrong file refused with no marker', async () => {
  const L = lab();
  const exe = join(L.opt, 'Host-Caster.exe');
  writeFileSync(join(L.opt, UNINSTALLER), '');
  const calls = [];
  let quits = 0;
  const common = { version: '0.1.12', tempDir: L.temp, userData: L.data, downloadsDir: L.downloads, spawn: fakeSpawn(calls), quit: () => quits++ };
  const win = createInstaller({ ...common, platform: 'win32', execPath: exe, env: {} });
  // the URL must name the Setup (.exe): a query does not count
  const query = update({ url: `${base}/good?f=Host-Caster-Setup-0.2.0-x64.exe`, sha256: sha(BODY), size: BODY.length });
  assert.equal(win.method(query), undefined);
  assert.equal((await win.install(query)).code, 'no_method');
  const setup = update({ url: `${base}/Host-Caster-Setup-0.2.0-x64.exe`, sha256: sha(BODY), size: BODY.length });
  const r1 = await win.install(setup);
  assert.equal(r1.phase, 'restarting', r1.message);
  const run = calls.at(-1);
  assert.equal(run.cmd, join(L.temp, UPDATE_DIR, '0.2.0', 'Host-Caster-Setup-0.2.0-x64.exe'));
  assert.deepEqual(run.args, NSIS_ARGS);
  assert.equal(quits, 1);
  assert.equal(JSON.parse(readFileSync(join(L.data, MARKER), 'utf8')).method, 'windows');
  // the installer could not start (blocked): no marker, nothing quits
  rmSync(join(L.data, MARKER));
  const blocked = createInstaller({ ...common, spawn: fakeSpawn([], { fail: 'EACCES' }), platform: 'win32', execPath: exe, env: {} });
  const r0 = await blocked.install(setup);
  assert.equal(r0.code, 'start');
  assert.equal(quits, 1);
  assert.equal(existsSync(join(L.data, MARKER)), false);

  const deb = createInstaller({ ...common, platform: 'linux', execPath: '/tmp/x/host-caster', env: { HOSTCASTER_INSTALLED_FROM: 'deb' } });
  const debUpdate = update({ file: 'linux-x64-deb', url: `${base}/Host-Caster-0.2.0-linux-amd64.deb`, sha256: sha(BODY), size: BODY.length });
  const r2 = await deb.install(debUpdate);
  assert.equal(r2.phase, 'opened', r2.message);
  assert.equal(r2.path, join(L.temp, UPDATE_DIR, '0.2.0', 'Host-Caster-0.2.0-linux-amd64.deb'));
  assert.equal(calls.at(-1).cmd, 'xdg-open');
  assert.equal(quits, 1); // only the Windows install quit
  assert.equal(JSON.parse(readFileSync(join(L.data, MARKER), 'utf8')).method, 'deb');

  const bad = createInstaller({ ...common, platform: 'linux', execPath: '/tmp/x/host-caster', env: { HOSTCASTER_INSTALLED_FROM: 'deb' } });
  rmSync(join(L.data, MARKER));
  const r3 = await bad.install({ ...debUpdate, sha256: 'd'.repeat(64) });
  assert.equal(r3.phase, 'failed');
  assert.equal(r3.code, 'hash');
  assert.equal(existsSync(join(L.data, MARKER)), false);
  assert.equal(existsSync(join(L.temp, UPDATE_DIR, '0.2.0', 'Host-Caster-0.2.0-linux-amd64.deb.part')), false);
});
