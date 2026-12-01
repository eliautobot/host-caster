// Your devices against the REAL server (server/src/devices/**, started on a free port with a temp data dir): two
// in-process clients of one account, each with its own session, database and hub socket (Node's WebSocket): set up,
// join, approve, catalog publish and pull, a sealed signal and a relay frame through the server's hub.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { HostCasterDB } from '../db/schema';
import type { Track } from '../types';
import { createDevicesClient, type RequestFn } from './api';
import { catalogSongId, remoteTrackId } from './remoteTracks';
import { DevicesService } from './service';
import type { AccountDevicePlatform } from './types';

// a free port (HC_C1_PORT to pin one): a fixed one clashed with whatever else listened there
let PORT = 0;
let BASE = '';
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
const SERVER = fileURLToPath(new URL('../../../../server/src/index.js', import.meta.url));
const HAS_SERVER = existsSync(fileURLToPath(new URL('../../../../server/src/devices/routes.js', import.meta.url)));

let proc: ChildProcess | undefined;
let dataDir = '';
let serverLog = '';

function requestFor(token: string): RequestFn {
  return async <T>(method: string, path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<T> => {
    const write = method !== 'GET' && method !== 'HEAD';
    const res = await fetch(BASE + path, {
      method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-HostCaster': '1', Authorization: `Bearer ${token}` },
      body: write ? JSON.stringify(body ?? {}) : undefined,
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 30_000),
    });
    if (!res.ok) {
      let code = `http_${res.status}`;
      let message = res.statusText;
      try {
        const e = (await res.json()) as { error: { code: string; message: string } };
        code = e.error.code;
        message = e.error.message;
      } catch {
        // not JSON
      }
      throw new ApiError(res.status, code, message);
    }
    if (res.status === 204 || res.status === 202) return undefined as T;
    return (await res.json()) as T;
  };
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-HostCaster': '1' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

let n = 0;
function client(token: string, userId: string, platform: AccountDevicePlatform, name: string) {
  const db = new HostCasterDB(`hc-devices-it-${process.pid}-${++n}`);
  const svc = new DevicesService({
    client: createDevicesClient(requestFor(token)),
    userId: () => userId,
    supported: () => true,
    platform: () => platform,
    canServe: () => platform === 'desktop' || platform === 'android',
    defaultName: async () => name,
    songPlatform: () => 'desktop',
    baseUrl: () => BASE,
    db,
    pullEveryMs: 1e9,
    pendingPollMs: 1e9,
  });
  return { svc, db };
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A approves B through the server's pairing relay: both show the same 6 digits, then A approves (v2 wrap) */
async function pairAndApprove(a: DevicesService, b: DevicesService): Promise<void> {
  const bId = b.state.me!.id;
  await until(() => b.state.connected, 'B hub (pending)');
  await a.refresh();
  await until(() => a.state.devices.some((d) => d.id === bId && d.status === 'pending' && d.online), 'A sees B online');
  await a.pair(bId);
  await until(() => a.state.approvals?.[bId]?.stage === 'code' && b.state.pairing?.stage === 'code', 'both show the code');
  expect(a.state.approvals![bId]!.code).toMatch(/^\d{3} \d{3}$/);
  expect(a.state.approvals![bId]!.code).toBe(b.state.pairing!.code);
  await a.approve(bId);
  await until(() => b.state.phase === 'ready', 'B approved (checked MAC)');
}

async function addLocalSong(db: HostCasterDB, i: number, patch: Partial<Track> = {}): Promise<Track> {
  const now = Date.now();
  await db.blobs.put({ id: `blob-${i}`, blob: new Blob([`song ${i}`], { type: 'audio/mpeg' }), mime: 'audio/mpeg', size: 6, createdAt: now, updatedAt: now });
  const t: Track = {
    id: `t-${i}`,
    title: `Song ${i}`,
    artist: 'Ada',
    album: 'Blue',
    durationMs: 1000 * i,
    source: 'local',
    ref: `blob-${i}`,
    playCount: 0,
    addedAt: now + i,
    file: { name: `${i}.mp3`, size: 6, mime: 'audio/mpeg' },
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
  await db.tracks.put(t);
  return t;
}

describe.skipIf(!HAS_SERVER)('Your devices with the real server', () => {
  beforeAll(async () => {
    PORT = Number(process.env.HC_C1_PORT) || (await freePort());
    BASE = `http://127.0.0.1:${PORT}`;
    dataDir = mkdtempSync(join(tmpdir(), 'hc-c1-devices-'));
    proc = spawn(process.execPath, [SERVER], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: dataDir,
        PORT: String(PORT),
        HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        PUBLIC_URL: BASE,
        ALLOW_LOCAL_ACCOUNTS: 'true',
        DEVICE_RELAY: 'on',
        ICE_SERVERS: 'none',
      },
      cwd: dataDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout?.on('data', (d: Buffer) => (serverLog += d.toString()));
    proc.stderr?.on('data', (d: Buffer) => (serverLog += d.toString()));
    await until(
      async () => {
        if (proc?.exitCode !== null) throw new Error(`server exited: ${serverLog.slice(-2000)}`);
        return fetch(`${BASE}/api/health`).then((r) => r.ok, () => false);
      },
      'the server',
      20_000,
    );
  }, 30_000);

  afterAll(async () => {
    proc?.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it('setup, join, approve, catalog publish/pull, signal and relay between two clients', async () => {
    const email = `c1-${Date.now()}@example.com`;
    const password = 'correct horse battery staple';
    const a0 = await post<{ token: string; user: { id: string } }>('/api/auth/local/signup', { email, password, name: 'DJ', app: true });
    const b0 = await post<{ token: string; user: { id: string } }>('/api/auth/local/login', { email, password, app: true });
    expect(a0.token).not.toBe(b0.token);
    const userId = a0.user.id;
    const a = client(a0.token, userId, 'desktop', 'Studio PC');
    const b = client(b0.token, userId, 'web', 'Chrome on Linux');
    const s1 = await addLocalSong(a.db, 1);
    await addLocalSong(a.db, 2, { genre: 'Jazz', year: 1999, trackNo: 3 });
    try {
      // A: off -> setup -> ready, connected
      await a.svc.start();
      expect(a.svc.state.phase).toBe('off');
      const { recoveryKey } = await a.svc.setup();
      expect(recoveryKey).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
      expect(a.svc.state.phase).toBe('ready');
      expect(a.svc.state.me).toMatchObject({ name: 'Studio PC', platform: 'desktop', status: 'approved', serves: true });
      await until(() => a.svc.state.connected, 'A hub');
      const aId = a.svc.state.me!.id;
      await until(() => a.svc.state.sharedSongs === 2 && Boolean(a.svc.state.devices.find((d) => d.id === aId)?.catalog), 'A published', 10_000);
      expect(a.svc.state.devices.find((d) => d.id === aId)!.catalog!.count).toBe(2);

      // B: join -> pending; A pairs with it through the hub (both show the same code) and approves it
      await b.svc.start();
      expect(b.svc.state.phase).toBe('join');
      await b.svc.join();
      expect(b.svc.state.phase).toBe('pending');
      const bId = b.svc.state.me!.id;
      await pairAndApprove(a.svc, b.svc);
      // the server keeps the server time in hello: both devices have an offset
      expect(b.svc.hub.clockOffsetMs).toBeDefined();

      // B pulls A's catalog into remote tracks
      await until(async () => (await b.db.tracks.where('source').equals('remote').count()) === 2, 'B pulled');
      const r1 = await b.db.tracks.get(remoteTrackId(aId, catalogSongId(s1)));
      expect(r1).toMatchObject({ source: 'remote', ref: `${aId}/${catalogSongId(s1)}`, title: 'Song 1', artist: 'Ada' });
      const r2 = (await b.db.tracks.where('source').equals('remote').toArray()).find((t) => t.title === 'Song 2')!;
      expect(r2).toMatchObject({ genre: 'Jazz', year: 1999, trackNo: 3 });

      // a change on A arrives on B
      await addLocalSong(a.db, 3);
      await a.svc.catalog.publish();
      await until(async () => (await b.db.tracks.where('source').equals('remote').count()) === 3, 'B pulled the new song');

      // presence, a sealed signal and a relay frame through the server's hub
      await until(() => a.svc.isOnline(bId) && b.svc.isOnline(aId), 'presence');
      const opened: unknown[] = [];
      a.svc.hub.on('opened', (e) => opened.push(e));
      expect(await b.svc.hub.signal(aId, { kind: 'offer', sid: 'it-1', sdp: 'v=0 test' })).toBe(true);
      await until(() => opened.length === 1, 'signal');
      expect(opened[0]).toEqual({ from: bId, payload: { kind: 'offer', sid: 'it-1', sdp: 'v=0 test' } });
      const frames: { from: string; data: Uint8Array }[] = [];
      a.svc.hub.on('binary', (e) => frames.push(e));
      expect(b.svc.hub.relay).toBe(true);
      expect(b.svc.hub.sendBinary(aId, new Uint8Array([7, 7, 7]))).toBe(true);
      await until(() => frames.length === 1, 'relay frame');
      expect(frames[0]!.from).toBe(bId);
      expect([...frames[0]!.data]).toEqual([7, 7, 7]);

      // sharing off on A: B drops its songs
      await a.svc.setServing(false);
      await until(async () => (await b.db.tracks.where('source').equals('remote').count()) === 0, 'B dropped A songs');

      // B leaves (sign-out): A sees it gone
      await b.svc.leave();
      await until(() => !a.svc.state.devices.some((d) => d.id === bId), 'A sees B gone');
    } finally {
      a.svc.stop();
      b.svc.stop();
    }
  }, 60_000);

  it('recovery key, a new recovery key, Start over and approving again', async () => {
    const email = `c1-rec-${Date.now()}@example.com`;
    const password = 'correct horse battery staple';
    const a0 = await post<{ token: string; user: { id: string } }>('/api/auth/local/signup', { email, password, app: true });
    const c0 = await post<{ token: string }>('/api/auth/local/login', { email, password, app: true });
    const a = client(a0.token, a0.user.id, 'desktop', 'Studio PC');
    const c = client(c0.token, a0.user.id, 'android', 'OnePlus LE2125');
    await addLocalSong(a.db, 1);
    await addLocalSong(c.db, 9);
    try {
      await a.svc.start();
      const { recoveryKey } = await a.svc.setup();
      await c.svc.start();
      await c.svc.join();
      await expect(c.svc.recover('0000-0000-0000-0000-0000-0000')).rejects.toThrow(/does not open/);
      await c.svc.recover(recoveryKey);
      expect(c.svc.state.phase).toBe('ready');
      await until(async () => (await c.db.tracks.where('source').equals('remote').count()) === 1, 'C pulled A');
      await until(async () => (await a.db.tracks.where('source').equals('remote').count()) === 1, 'A pulled C');

      // a new recovery key: the old one stops working
      const fresh = await c.svc.newRecoveryKey();
      expect(fresh).not.toBe(recoveryKey);

      // Start over on A: new key; C held the old one: it shows who reset (A's songs gone) and waits for the person,
      // who connects it again on C; A approves it through a pairing
      const oldKey = (await a.db.kv.get('devices:key'))?.value;
      await a.svc.resetKey();
      expect((await a.db.kv.get('devices:key'))?.value).not.toEqual(oldKey);
      expect(await a.db.tracks.where('source').equals('remote').count()).toBe(0);
      await until(() => c.svc.state.phase === 'reset', 'C reset after Start over');
      expect(c.svc.state.resetBy).toBe('Studio PC');
      await until(async () => (await c.db.tracks.where('source').equals('remote').count()) === 0, 'C dropped A songs');
      await c.svc.join();
      expect(c.svc.state.phase).toBe('pending');
      await pairAndApprove(a.svc, c.svc);
      await until(async () => (await c.db.tracks.where('source').equals('remote').count()) === 1, 'C pulled A again');
      await until(async () => (await a.db.tracks.where('source').equals('remote').count()) === 1, 'A pulled C again', 12_000);

      // removing C from A: C hears it and forgets its key
      await a.svc.remove(c.svc.state.me!.id);
      await until(() => c.svc.state.phase === 'join', 'C removed');
      expect(await c.db.kv.get('devices:key')).toBeUndefined();
    } finally {
      a.svc.stop();
      c.svc.stop();
    }
  }, 60_000);
});
