// Server upgrade test: a self-hosted server's data survives updating it to this version. CI runs it before a release is
// published (.github/workflows/release.yml). The previous release's server makes an account and data through the API
// (a local account with a name, a synced doc with a station, its host, a brain with an API key and the theme, a
// library song), then stops. This server starts on the same DATA_DIR and must still have all of it: the sign-in (the
// password and the session from before the update), the data, the sealed key, and, when the update changed the
// database, the backup it made first (DATA_DIR/backups, the old database inside). A second start makes no new backup.
//   node test/upgrade.mjs --from <checkout of the previous release> [--data <empty folder>] [--keep]
// The previous checkout needs its server's packages (cd <it>/server && npm ci --omit=dev). Ports: free ones on
// 127.0.0.1; nothing goes outside (UPDATE_CHECK=off, no sign-in providers).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS } from '../src/db.js';

const { values: opts } = parseArgs({ options: { from: { type: 'string' }, data: { type: 'string' }, keep: { type: 'boolean' } } });
if (!opts.from) {
  console.error('Usage: node test/upgrade.mjs --from <checkout of the previous release> [--data <empty folder>] [--keep]');
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const newDir = resolve(here, '..');
const oldDir = existsSync(join(resolve(opts.from), 'server/src/index.js')) ? join(resolve(opts.from), 'server') : resolve(opts.from);
if (!existsSync(join(oldDir, 'src/index.js'))) {
  console.error(`No server at ${oldDir}`);
  process.exit(2);
}
const version = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
const dataDir = resolve(opts.data ?? mkdtempSync(join(tmpdir(), 'hc-server-upgrade-')));
if (existsSync(join(dataDir, 'hostcaster.db'))) {
  console.error(`${dataDir} already has a database: give an empty folder`);
  process.exit(2);
}

const results = [];
let failed = 0;
const t0 = Date.now();
const check = (name, ok, detail = '') => {
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${String(detail).slice(0, 300)})` : ''}`);
  if (!ok) failed++;
  console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${results.at(-1)}`);
  return ok;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

/** Starts the server in `dir` on DATA_DIR; resolves once /api/health answers (or rejects with its last log lines). */
async function start(dir) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // a clean environment: no sign-in providers, keys or edition from the machine running the test
  const keep = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'LANG'];
  const env = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  Object.assign(env, {
    PORT: String(port),
    HOST: '127.0.0.1',
    PUBLIC_URL: base,
    DATA_DIR: dataDir,
    LOG_LEVEL: 'info',
    UPDATE_CHECK: 'off',
    ALLOW_LOCAL_ACCOUNTS: 'true',
    ALLOW_SIGNUPS: 'true',
  });
  const child = spawn(process.execPath, ['src/index.js'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const take = (d) => (log = (log + d).slice(-200_000));
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  let exited;
  child.on('exit', (code) => (exited = code));
  for (let i = 0; i < 120 && exited === undefined; i++) {
    const h = await fetch(`${base}/api/health`).then((r) => (r.ok ? r.json() : undefined), () => undefined);
    if (h?.ok) return { child, base, health: h, log: () => log, stop: () => stop(child) };
    await wait(250);
  }
  child.kill();
  throw new Error(`the server in ${dir} did not start (exit ${exited}): ${log.split('\n').filter(Boolean).slice(-4).join(' | ').slice(0, 600)}`);
}
async function stop(child) {
  if (child.exitCode !== null) return;
  const done = new Promise((r) => child.once('exit', r));
  child.kill('SIGTERM');
  await Promise.race([done, wait(10000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}
const api = (base, token) => async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'x-hostcaster': '1', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
};
const appliedIn = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT id FROM migrations ORDER BY id').all().map((r) => r.id);
  } finally {
    db.close();
  }
};
const backups = () => (existsSync(join(dataDir, 'backups')) ? readdirSync(join(dataDir, 'backups')).filter((f) => f.endsWith('.db')).sort() : []);

const marker = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const email = `upgrade-${marker}@example.com`;
const password = `upgrade test ${marker} password`;
const now = Date.now();
const doc = {
  hosts: [{ id: `upgrade-host-${marker}`, name: `Upgrade Host ${marker}`, createdAt: now, updatedAt: now }],
  stations: [
    {
      id: `upgrade-station-${marker}`,
      name: `Upgrade Test FM ${marker}`,
      frequency: '99.9',
      hostIds: [`upgrade-host-${marker}`],
      createdAt: now,
      updatedAt: now,
    },
  ],
  brains: [{ id: `upgrade-brain-${marker}`, name: 'OpenAI', kind: 'openai', apiKey: `sk-upgrade-${marker}`, model: 'gpt-4o-mini', transport: 'server' }],
  voices: [],
  playlists: [],
  settings: { id: 'app', theme: 'light', connections: {}, onboarded: true, createdAt: now, updatedAt: now },
};
const track = {
  kind: 'track',
  id: `upgrade-track-${marker}`,
  updatedAt: now,
  data: {
    title: `Upgrade Song ${marker}`,
    artist: 'Upgrade Test',
    album: 'Upgrade',
    source: 'stream',
    ref: 'https://example.invalid/upgrade.mp3',
    durationMs: 180000,
    addedAt: now,
  },
};

let server;
try {
  // ------------------------------------------------------------------------------------------ the previous release
  const fromVersion = version(oldDir);
  server = await start(oldDir);
  check(`previous server ${fromVersion} started on an empty DATA_DIR`, true, `${server.base}, ${dataDir}`);
  const anon = api(server.base);
  const signup = await anon('POST', '/api/auth/local/signup', { email, password, name: 'Upgrade Tester', app: true });
  const token = signup.json?.token;
  const signedUp = check('a local account signed up (app session)', signup.status === 201 && Boolean(token), `${signup.status} ${signup.text.slice(0, 120)}`);
  if (!signedUp) throw new Error('no account');
  const userId = signup.json.user?.id;
  const as = api(server.base, token);
  const named = await as('PATCH', '/api/me', { name: `Upgrade Tester ${marker}` });
  check('its name saved', named.status === 200 && named.json?.user?.name === `Upgrade Tester ${marker}`, named.status);
  const put = await as('PUT', '/api/sync', { rev: 0, doc });
  check('a synced doc pushed (station, host, brain with a key, the theme)', put.status === 200 && put.json?.rev === 1, `${put.status} ${put.text.slice(0, 120)}`);
  const items = await as('POST', '/api/sync/items', { items: [track] });
  check('a library song pushed', items.status === 200, `${items.status} ${items.text.slice(0, 120)}`);
  const before = (await as('GET', '/api/sync')).json;
  const station = before?.doc?.stations?.[0];
  check('the previous server returns it', station?.name === `Upgrade Test FM ${marker}`, JSON.stringify(station ?? null).slice(0, 120));
  await server.stop();
  server = undefined;
  const oldApplied = appliedIn(join(dataDir, 'hostcaster.db'));
  const pending = MIGRATIONS.filter((m) => !oldApplied.includes(m.id)).map((m) => m.id);
  console.log(`previous database: migrations ${oldApplied[0]}..${oldApplied.at(-1)}; this version adds ${pending.length ? pending.join(', ') : 'none'}`);

  // ------------------------------------------------------------------------------------------ this version
  const toVersion = version(newDir);
  server = await start(newDir);
  check(`this server ${toVersion} started on the same DATA_DIR`, server.health.version === toVersion, JSON.stringify(server.health));
  const made = backups();
  if (pending.length) {
    const one = made.length === 1 && /^hostcaster-before-.+\.db$/.test(made[0]);
    check('it backed the database up before changing it (DATA_DIR/backups)', one, made.join(', ') || 'no backup');
    if (made.length === 1) {
      const copy = join(dataDir, 'backups', made[0]);
      const inCopy = appliedIn(copy);
      const was = `migrations ${inCopy.at(-1)} in the backup, ${oldApplied.at(-1)} before`;
      check('the backup is the database from before the update', inCopy.join(',') === oldApplied.join(','), was);
      const db = new DatabaseSync(copy, { readOnly: true });
      const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      db.close();
      check('the backup has the account', user?.id === userId);
    }
    check('the server log names the backup', /backed up before/.test(server.log()), server.log().split('\n').find((l) => /backup/i.test(l))?.slice(0, 200));
  } else {
    check('no database change, so no backup', made.length === 0, made.join(', '));
  }
  const nowApplied = appliedIn(join(dataDir, 'hostcaster.db'));
  check(`the database has every change of ${toVersion}`, MIGRATIONS.every((m) => nowApplied.includes(m.id)), `${nowApplied.at(-1)} of ${MIGRATIONS.at(-1).id}`);

  const same = api(server.base, token);
  const me = await same('GET', '/api/me');
  check('the session from before the update still signs in', me.status === 200 && me.json?.user?.id === userId, `${me.status}`);
  check('the account name is kept', me.json?.user?.name === `Upgrade Tester ${marker}`, me.json?.user?.name);
  const login = await api(server.base)('POST', '/api/auth/local/login', { email, password, app: true });
  check('the password still signs in', login.status === 200 && login.json?.user?.id === userId, `${login.status}`);
  const after = await same('GET', '/api/sync');
  const d = after.json?.doc;
  check('the synced doc is at the same revision', after.status === 200 && after.json?.rev === 1, `${after.status} rev ${after.json?.rev}`);
  check('the station is there', d?.stations?.some((s) => s.id === doc.stations[0].id && s.name === doc.stations[0].name && s.hostIds?.[0] === doc.hosts[0].id));
  check('the host is there', d?.hosts?.some((h) => h.id === doc.hosts[0].id && h.name === doc.hosts[0].name));
  check('the theme setting is kept', d?.settings?.theme === 'light', JSON.stringify(d?.settings ?? null).slice(0, 120));
  const brain = d?.brains?.find((b) => b.id === doc.brains[0].id);
  const sealed = Boolean(brain?.secretRef) && brain.apiKey === undefined;
  check('the brain is there, its key still sealed (not in the doc)', sealed, JSON.stringify(brain ?? null).slice(0, 160));
  const files = ['hostcaster.db', 'hostcaster.db-wal'].map((f) => join(dataDir, f)).filter((f) => existsSync(f));
  check('the key never shows in the database files', !files.some((f) => readFileSync(f).includes(Buffer.from(doc.brains[0].apiKey))));
  const pulled = await same('GET', '/api/sync/items');
  const song = pulled.json?.items?.find((i) => i.id === track.id);
  check('the library song is there', song?.data?.title === track.data.title, `${pulled.status} ${JSON.stringify(song ?? null).slice(0, 120)}`);
  await server.stop();

  // a second start: nothing pending, no new backup
  server = await start(newDir);
  check('a second start makes no new backup', backups().length === made.length, backups().join(', '));
  const again = await api(server.base, token)('GET', '/api/me');
  check('and still signs in', again.status === 200 && again.json?.user?.id === userId, `${again.status}`);
} catch (err) {
  check('the upgrade test finished', false, String(err?.message ?? err).split('\n')[0]);
} finally {
  if (server) await server.stop();
  if (!opts.keep && !opts.data) rmSync(dataDir, { recursive: true, force: true });
}
console.log(`${results.length - failed}/${results.length} passed${opts.keep || opts.data ? ` (data kept in ${dataDir})` : ''}`);
if (failed) console.log(`::error title=Server upgrade test::${results.filter((r) => r.startsWith('FAIL')).join('; ').slice(0, 900)}`);
process.exit(failed ? 1 : 0);
