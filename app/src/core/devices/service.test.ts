// The DevicesApi state machine end to end against an in-memory server (testing/fakeServer.ts): each device has its
// own database, session and hub socket.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { HostCasterDB } from '../db/schema';
import type { Track } from '../types';
import { createDevicesClient } from './api';
import { keyIdOf, newAmk, newDeviceKeyPair, wrapAmk, wrapAmkPaired } from './crypto';
import { pairMacKey } from './pairing';
import { catalogSongId, remoteTrackId } from './remoteTracks';
import { DevicesService, type DevicesDeps } from './service';
import { FakeDevicesServer } from './testing/fakeServer';
import type { AccountDevicePlatform } from './types';

let n = 0;
const running: DevicesService[] = [];

interface Dev {
  svc: DevicesService;
  db: HostCasterDB;
  session: string;
}

function device(
  server: FakeDevicesServer,
  userId: string,
  opts: { platform?: AccountDevicePlatform; canServe?: boolean; name?: string; db?: HostCasterDB; session?: string; now?: () => number; onWake?: (cb: () => void) => () => void } = {},
): Dev {
  const session = opts.session ?? `sess-${++n}`;
  server.session(session, userId);
  const db = opts.db ?? new HostCasterDB(`hc-devices-test-${++n}`);
  const platform = opts.platform ?? 'desktop';
  const svc = new DevicesService({
    client: createDevicesClient(server.requestFor(session)),
    userId: () => (server.sessions.has(session) ? userId : undefined),
    supported: () => true,
    platform: () => platform,
    canServe: () => opts.canServe ?? (platform === 'desktop' || platform === 'android'),
    defaultName: async () => opts.name ?? `Device ${n}`,
    songPlatform: () => 'desktop',
    baseUrl: () => 'http://fake.test',
    socket: server.socketFactory,
    db,
    pullEveryMs: 1e9,
    pendingPollMs: 1e9,
    publishDelayMs: 30,
    now: opts.now,
    onWake: opts.onWake,
  });
  running.push(svc);
  return { svc, db, session };
}

async function until(check: () => boolean | Promise<boolean>, what = 'condition', ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function addLocalSong(db: HostCasterDB, i: number, patch: Partial<Track> = {}): Promise<Track> {
  const blobId = `blob-${i}`;
  const now = Date.now();
  await db.blobs.put({ id: blobId, blob: new Blob([`song ${i}`], { type: 'audio/mpeg' }), mime: 'audio/mpeg', size: 6, createdAt: now, updatedAt: now });
  const t: Track = {
    id: `t-${i}`,
    title: `Song ${i}`,
    artist: 'Ada',
    album: 'Blue',
    durationMs: 1000 * i,
    source: 'local',
    ref: blobId,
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

const remoteOf = (db: HostCasterDB) => db.tracks.where('source').equals('remote').toArray();

/** A approves B the real way: both online, A pairs, the two codes match, A approves, B takes the key */
async function pairAndApprove(a: Dev, b: Dev): Promise<void> {
  const bId = b.svc.state.me!.id;
  await a.svc.refresh();
  await until(() => a.svc.state.devices.some((d) => d.id === bId && d.status === 'pending' && d.online), 'A sees B online and pending');
  await a.svc.pair(bId);
  await until(() => a.svc.state.approvals?.[bId]?.stage === 'code' && b.svc.state.pairing?.stage === 'code', 'both show the code');
  expect(a.svc.state.approvals![bId]!.code).toMatch(/^\d{3} \d{3}$/);
  expect(a.svc.state.approvals![bId]!.code).toBe(b.svc.state.pairing!.code);
  await a.svc.approve(bId);
  await until(() => b.svc.state.phase === 'ready', 'B ready');
}

afterEach(() => {
  for (const s of running.splice(0)) s.stop();
});

describe('DevicesService', () => {
  it('signed out, unsupported', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    server.sessions.delete(a.session);
    await a.svc.start();
    expect(a.svc.state.phase).toBe('signed-out');
    const b = new DevicesService({ ...(a.svc as unknown as { deps: DevicesDeps }).deps, supported: () => false, userId: () => 'u1' });
    await b.start();
    expect(b.state.phase).toBe('unsupported');
  });

  it('off -> setup -> ready, with a recovery key and a live hub', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1', { name: 'Linux PC' });
    await a.svc.start();
    expect(a.svc.state.phase).toBe('off');
    const { recoveryKey } = await a.svc.setup();
    expect(recoveryKey).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(a.svc.state.phase).toBe('ready');
    expect(a.svc.state.me).toMatchObject({ name: 'Linux PC', status: 'approved', serves: true });
    await until(() => a.svc.state.connected, 'hub');
    expect(a.svc.isOnline(a.svc.state.me!.id)).toBe(true);
    expect((await a.db.kv.get('devices:key'))?.value).toMatchObject({ userId: 'u1', keyId: server.keys.get('u1')!.keyId });
    expect((await a.db.kv.get('devices:identity'))?.value).toMatchObject({ userId: 'u1', deviceId: a.svc.state.me!.id });
    // the server never sees the key: only its id, the recovery blob and the wrapped copy
    expect(JSON.stringify(server.requests)).not.toContain(((await a.db.kv.get('devices:key'))!.value as { key: string }).key);
  });

  it('join -> pending -> approved on another device -> ready (codes match)', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1', { platform: 'web', name: 'Chrome on Windows' });
    await b.svc.start();
    expect(b.svc.state.phase).toBe('join');
    // B sees A in the list before connecting (the Library can offer "Connect this browser")
    expect(b.svc.state.devices.map((d) => d.id)).toEqual([a.svc.state.me!.id]);
    await b.svc.join();
    expect(b.svc.state.phase).toBe('pending');
    // no code before an approving device pairs with it
    expect(b.svc.state.pairing).toBeUndefined();
    expect(b.svc.state.me).toMatchObject({ status: 'pending', serves: false, platform: 'web' });
    const bId = b.svc.state.me!.id;
    await until(() => a.svc.state.devices.some((d) => d.id === bId), 'A sees B');
    await until(() => b.svc.state.connected, 'B hub');
    // Approve waits for the code
    await expect(a.svc.approve(bId)).rejects.toThrow(/code shows/);
    await pairAndApprove(a, b);
    // the wrap B took is a v2 one made by A, with the pairing's MAC
    const wrap = JSON.parse(server.rows.find((r) => r.id === bId)!.wrappedKey!) as { v: number; by: string; pid: string; mac: string };
    expect(wrap).toMatchObject({ v: 2, by: a.svc.state.me!.id });
    expect(a.svc.state.approvals).toBeUndefined();
    expect(await b.db.kv.get('devices:pairing')).toBeUndefined();
    expect((await b.db.kv.get('devices:key'))?.value).toMatchObject({ keyId: server.keys.get('u1')!.keyId });
    // web never shares
    await expect(b.svc.setServing(true)).rejects.toThrow(/desktop app and the Android app/);
  });

  it('setup when another device set up first falls back to join', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    const b = device(server, 'u1');
    await a.svc.start();
    await b.svc.start();
    expect(b.svc.state.phase).toBe('off');
    await a.svc.setup();
    const err = await b.svc.setup().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('key_exists');
    expect(b.svc.state.phase).toBe('pending');
  });

  it('recover with the recovery key (a wrong one fails and changes nothing)', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    const { recoveryKey } = await a.svc.setup();
    const c = device(server, 'u1', { platform: 'android' });
    await c.svc.start();
    await c.svc.join();
    await expect(c.svc.recover('AAAA-BBBB-CCCC-DDDD-EEEE-FFFF')).rejects.toThrow(/does not open/);
    await expect(c.svc.recover('ABC')).rejects.toThrow(/of the 24/);
    expect(c.svc.state.phase).toBe('pending');
    await c.svc.recover(recoveryKey.toLowerCase().replace(/-/g, ' '));
    expect(c.svc.state.phase).toBe('ready');
    expect(server.rows.find((r) => r.id === c.svc.state.me!.id)?.status).toBe('approved');
    // a new recovery key replaces the old one
    const fresh = await c.svc.newRecoveryKey();
    const d = device(server, 'u1');
    await d.svc.start();
    await expect(d.svc.recover(recoveryKey)).rejects.toThrow(/does not open/);
    await d.svc.recover(fresh);
    expect(d.svc.state.phase).toBe('ready');
  });

  it('publishes a catalog, the other device pulls remote tracks, keeps its own fields, drops them when sharing stops', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1', { name: 'Studio PC' });
    const s1 = await addLocalSong(a.db, 1, { artworkId: 'art-1' });
    await a.db.blobs.put({ id: 'art-1', blob: new Blob(['jpg'], { type: 'image/jpeg' }), mime: 'image/jpeg', size: 3, createdAt: 1, updatedAt: 1 });
    await addLocalSong(a.db, 2);
    // a local song whose file is gone is not offered
    await a.db.tracks.put({ ...(await addLocalSong(a.db, 3)), ref: 'missing-blob' });
    await a.svc.start();
    await a.svc.setup();
    const aId = a.svc.state.me!.id;
    await until(() => Boolean(server.rows.find((r) => r.id === aId)?.catalog), 'A published');
    expect(server.rows.find((r) => r.id === aId)!.catalog!.count).toBe(2);
    // the count on A follows the publish a moment later (a busy machine showed 0 here)
    await until(() => a.svc.state.sharedSongs === 2, 'A counts what it shares');
    // the sealed catalog says nothing readable
    // (only base64 characters, so no title, artist or file name can show; plain 3-letter words like 'Ada' turn up in
    // random base64 now and then, so the check looks for what base64 never holds: spaces, quotes, dots)
    const sealed = server.rows.find((r) => r.id === aId)!.catalog!.sealed;
    expect(sealed).toMatch(/^[A-Za-z0-9+/_=-]+$/);
    expect(sealed).not.toMatch(/Song \d|"artist"|"album"|\.mp3/);

    const b = device(server, 'u1', { platform: 'web' });
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(async () => (await remoteOf(b.db)).length === 2, 'B pulled');
    const id1 = remoteTrackId(aId, catalogSongId(s1));
    const r1 = (await b.db.tracks.get(id1))!;
    expect(r1).toMatchObject({ source: 'remote', ref: `${aId}/${catalogSongId(s1)}`, title: 'Song 1', artist: 'Ada', album: 'Blue' });
    expect(r1.artworkId).toBeUndefined();

    // A serves exactly what it published
    expect((await a.svc.localSong(catalogSongId(s1)))?.id).toBe('t-1');
    expect(await a.svc.localSong('s-not-there')).toBeUndefined();
    expect(await a.svc.localArt('art-1')).toBeInstanceOf(Blob);
    expect(await a.svc.localArt('blob-2')).toBeUndefined();

    // covers come over the link (C2's fetcher) once A is online
    const asked: string[] = [];
    b.svc.setArtFetcher(async (deviceId, art) => {
      asked.push(`${deviceId}:${art}`);
      return new Blob(['thumb'], { type: 'image/webp' });
    });
    await until(async () => (await b.db.tracks.get(id1))?.artworkId === 'rart-art-1', 'cover');
    expect(asked).toEqual([`${aId}:art-1`]);
    expect((await b.db.blobs.get('rart-art-1'))?.mime).toBe('image/webp');

    // B likes and plays it; A renames the song: B keeps liked, play count, added at, cover
    await b.db.tracks.update(id1, { liked: true, playCount: 3, addedAt: 42 });
    await a.db.tracks.update('t-1', { title: 'Song 1 (Live)' });
    await a.svc.catalog.publish();
    await until(async () => (await b.db.tracks.get(id1))?.title === 'Song 1 (Live)', 'B updated');
    expect(await b.db.tracks.get(id1)).toMatchObject({ liked: true, playCount: 3, addedAt: 42, artworkId: 'rart-art-1' });

    // a song removed on A leaves B; a new one arrives
    await a.db.tracks.delete('t-2');
    await addLocalSong(a.db, 4);
    await a.svc.catalog.publish();
    await until(async () => (await remoteOf(b.db)).map((t) => t.title).sort().join() === 'Song 1 (Live),Song 4', 'B diffed');

    // remote songs are never synced
    const { isSyncedTrack } = await import('../api/itemMerge');
    expect((await remoteOf(b.db)).some(isSyncedTrack)).toBe(false);

    // sharing off: the catalog goes from the server, the songs from B (and the cover nobody uses)
    await a.svc.setServing(false);
    expect(server.rows.find((r) => r.id === aId)!.catalog).toBeUndefined();
    await until(async () => (await remoteOf(b.db)).length === 0, 'B dropped A songs');
    // the songs go first, then the cover nobody uses any more
    await until(async () => !(await b.db.blobs.get('rart-art-1')), 'B dropped the cover');
    expect(a.svc.state.sharedSongs).toBe(0);
  });

  it('publishes again only when the content changed (rev grows)', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await a.svc.start();
    await a.svc.setup();
    const aId = a.svc.state.me!.id;
    await until(() => Boolean(server.rows.find((r) => r.id === aId)?.catalog), 'published');
    const puts = () => server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/devices/me/catalog').length;
    const rev1 = server.rows.find((r) => r.id === aId)!.catalog!.rev;
    await a.svc.catalog.publish();
    await a.svc.refresh();
    await a.db.tracks.update('t-1', { playCount: 9 });
    await a.svc.catalog.publish();
    expect(puts()).toBe(1);
    await a.db.tracks.update('t-1', { genre: 'Jazz' });
    await a.svc.catalog.publish();
    expect(puts()).toBe(2);
    expect(server.rows.find((r) => r.id === aId)!.catalog!.rev).toBeGreaterThan(rev1);
    // a change is published 5 s later by itself (debounced)
    expect(a.svc.catalog).toBeDefined();
  });

  it('removing this device clears its key and identity; removing another one tells it', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1', { platform: 'android' });
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(async () => (await remoteOf(b.db)).length === 1, 'B pulled');

    // B removes itself
    await b.svc.remove(b.svc.state.me!.id);
    expect(b.svc.state.phase).toBe('join');
    expect(b.svc.state.me).toBeUndefined();
    expect(await b.db.kv.get('devices:key')).toBeUndefined();
    expect(await b.db.kv.get('devices:identity')).toBeUndefined();
    expect(await remoteOf(b.db)).toHaveLength(0);
    await until(() => a.svc.state.devices.length === 1, 'A sees B gone');

    // B again; this time A removes it: B hears {t:'removed'}
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(() => b.svc.state.phase === 'ready' && b.svc.state.connected, 'B ready again');
    await a.svc.remove(b.svc.state.me!.id);
    await until(() => b.svc.state.phase === 'join', 'B removed');
    expect(await b.db.kv.get('devices:key')).toBeUndefined();
  });

  it('Start over: a new key; the other devices approve again', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await a.svc.start();
    const first = await a.svc.setup();
    const b = device(server, 'u1', { platform: 'android' });
    await addLocalSong(b.db, 7);
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(async () => (await remoteOf(a.db)).length === 1 && (await remoteOf(b.db)).length === 1, 'both pulled');
    const oldKey = server.keys.get('u1')!.keyId;

    const { recoveryKey } = await a.svc.resetKey();
    expect(recoveryKey).not.toBe(first.recoveryKey);
    expect(server.keys.get('u1')!.keyId).not.toBe(oldKey);
    expect(a.svc.state.phase).toBe('ready');
    expect(await remoteOf(a.db)).toHaveLength(0);
    // B held the old key: it does not follow the new one by itself, it says who reset and waits for the person
    await until(() => b.svc.state.phase === 'reset', 'B reset');
    expect(b.svc.state.resetBy).toBe(a.svc.state.me!.name);
    expect(b.svc.state.connected).toBe(false);
    await until(async () => (await remoteOf(b.db)).length === 0, 'B songs gone');
    // a refresh (or a restart) keeps it there
    await b.svc.refresh();
    expect(b.svc.state.phase).toBe('reset');
    // A does not see B asking: B has not connected again
    expect(a.svc.state.approvals).toBeUndefined();

    // the person connects B again on B: a pending request like a new device
    await b.svc.join();
    expect(b.svc.state.phase).toBe('pending');
    expect(await b.db.kv.get('devices:key')).toBeUndefined();
    await until(() => b.svc.state.connected, 'B hub again');
    await pairAndApprove(a, b);
    expect((await b.db.kv.get('devices:key'))?.value).toMatchObject({ keyId: server.keys.get('u1')!.keyId });
    await until(async () => (await remoteOf(b.db)).length === 1 && (await remoteOf(a.db)).length === 1, 'pulled again');
  });

  it('a renewed session takes its device back without a new approval', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    const aId = a.svc.state.me!.id;
    a.svc.stop();
    server.sessions.delete(a.session);
    const again = device(server, 'u1', { db: a.db, session: 'renewed' });
    await again.svc.start();
    expect(again.svc.state.phase).toBe('ready');
    expect(again.svc.state.me?.id).toBe(aId);
    expect(server.rows.find((r) => r.id === aId)?.sessionId).toBe('renewed');
  });

  it('cancelJoin, deny and rename', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1');
    await b.svc.start();
    await b.svc.join();
    const firstKey = b.svc.state.me!.publicKey;
    await b.svc.cancelJoin();
    expect(b.svc.state.phase).toBe('join');
    expect(server.rows).toHaveLength(1);
    await b.svc.join();
    // a new request is a new key pair
    expect(b.svc.state.me!.publicKey).not.toBe(firstKey);
    await a.svc.refresh();
    await a.svc.deny(b.svc.state.me!.id);
    await until(() => b.svc.state.phase === 'join', 'B denied');
    await a.svc.rename(a.svc.state.me!.id, '  Living   room PC ');
    expect(a.svc.state.me?.name).toBe('Living room PC');
    expect(a.svc.deviceName(a.svc.state.me!.id)).toBe('Living room PC');
    await expect(a.svc.rename(a.svc.state.me!.id, ' ')).rejects.toThrow();
  });

  it('signals and relay frames between two approved devices', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1');
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(() => b.svc.state.phase === 'ready' && b.svc.state.connected && a.svc.state.connected, 'both connected');
    const aId = a.svc.state.me!.id;
    const bId = b.svc.state.me!.id;
    await until(() => a.svc.isOnline(bId) && b.svc.isOnline(aId), 'presence');
    expect(a.svc.hub.iceServers).toEqual([{ urls: 'stun:stun.example:3478' }]);

    const opened: unknown[] = [];
    const raw: { from: string; data: string }[] = [];
    b.svc.hub.on('opened', (e) => opened.push(e));
    b.svc.hub.on('signal', (e) => raw.push(e));
    expect(await a.svc.hub.signal(bId, { kind: 'offer', sid: 'x1', sdp: 'v=0' })).toBe(true);
    await until(() => opened.length === 1, 'opened');
    expect(opened[0]).toEqual({ from: aId, payload: { kind: 'offer', sid: 'x1', sdp: 'v=0' } });
    // C2 opening the same raw signal gets the same answer; the same frame again (replay) goes nowhere
    expect(await b.svc.openSignal(raw[0]!.from, raw[0]!.data)).toEqual(opened[0]);
    server.sockets.get(bId)!.deliver(JSON.stringify({ t: 'signal', from: aId, data: raw[0]!.data }));
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toHaveLength(1);
    expect(raw).toHaveLength(1);

    const frames: { from: string; data: Uint8Array }[] = [];
    b.svc.hub.on('binary', (e) => frames.push(e));
    expect(a.svc.hub.sendBinary(bId, new Uint8Array([1, 2, 3]))).toBe(true);
    await until(() => frames.length === 1, 'binary');
    expect(frames[0]!.from).toBe(aId);
    expect([...frames[0]!.data]).toEqual([1, 2, 3]);
  });

  it('leave (sign-out) removes this device from the account, forgets the key and the remote songs, and stops', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1');
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(async () => (await remoteOf(b.db)).length === 1, 'B pulled');
    await b.svc.leave();
    expect(server.rows).toHaveLength(1);
    expect(b.svc.state.phase).toBe('signed-out');
    expect(b.svc.hub.running).toBe(false);
    expect(await b.db.kv.get('devices:key')).toBeUndefined();
    expect(await b.db.kv.get('devices:identity')).toBeUndefined();
    expect(await remoteOf(b.db)).toHaveLength(0);
  });

  it('publishes by itself shortly after the library changes (debounced)', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await a.svc.start();
    await a.svc.setup();
    const aId = a.svc.state.me!.id;
    await until(() => server.rows.find((r) => r.id === aId)?.catalog?.count === 1, 'first publish');
    const puts = () => server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/devices/me/catalog').length;
    const before = puts();
    // three quick changes: one upload
    await addLocalSong(a.db, 2);
    await addLocalSong(a.db, 3);
    await a.db.tracks.update('t-1', { title: 'Renamed' });
    await until(() => server.rows.find((r) => r.id === aId)?.catalog?.count === 3, 'published by itself');
    await new Promise((r) => setTimeout(r, 100));
    expect(puts()).toBe(before + 1);
    // play counts change nothing that is shared
    await a.db.tracks.update('t-2', { playCount: 5, lastPlayedAt: 1 });
    await new Promise((r) => setTimeout(r, 100));
    expect(puts()).toBe(before + 1);
  });

  it('a 20,000-song library goes from one device to another in a few seconds', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    const now = Date.now();
    const tracks: Track[] = Array.from({ length: 20_000 }, (_, i) => ({
      id: `d-${i}`,
      title: `Song ${i}`,
      artist: `Artist ${i % 300}`,
      album: `Album ${i % 1500}`,
      durationMs: 200_000,
      source: 'device',
      ref: `desktop:root/${i}.flac`,
      playCount: 0,
      addedAt: now - i,
      file: { name: `${i}.flac`, path: `Music/${i}.flac`, size: 30_000_000, mime: 'audio/flac' },
      createdAt: now,
      updatedAt: now,
    }));
    await a.db.tracks.bulkPut(tracks);
    const t0 = performance.now();
    await a.svc.start();
    await a.svc.setup();
    const aId = a.svc.state.me!.id;
    await until(() => server.rows.find((r) => r.id === aId)?.catalog?.count === 20_000, 'published 20,000', 20_000);
    const published = performance.now() - t0;
    // the sealed list is gzip: far smaller than its JSON
    expect(server.rows.find((r) => r.id === aId)!.catalog!.sealed.length).toBeLessThan(1_500_000);
    const b = device(server, 'u1', { platform: 'web' });
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    const t1 = performance.now();
    await until(async () => (await b.db.tracks.where('source').equals('remote').count()) === 20_000, 'pulled 20,000', 30_000);
    const pulled = performance.now() - t1;
    console.log(`20,000 songs: published in ${Math.round(published)} ms, pulled in ${Math.round(pulled)} ms (fake-indexeddb)`);
    expect(published + pulled).toBeLessThan(5000);
    // the path never leaves the device: only the file name
    const one = await b.db.tracks.get(remoteTrackId(aId, catalogSongId(tracks[5]!)));
    expect(one?.file).toEqual({ name: '5.flac', size: 30_000_000, mime: 'audio/flac' });
  }, 60_000);

  // ---- keys: never taken from the server unchecked (fix round K) -----------------------------------------------------

  it('a server that names another key: a keyed device goes to reset (nothing taken), and carries on when the real key is back', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1', { platform: 'android' });
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(async () => (await remoteOf(b.db)).length === 1, 'B pulled');
    const bId = b.svc.state.me!.id;
    const real = server.keys.get('u1')!;
    const held = (await b.db.kv.get('devices:key'))!.value;
    // the server makes its own key and wraps it for B (it knows B's public key)
    const evil = newAmk();
    const evilId = await keyIdOf(evil);
    server.keys.set('u1', { keyId: evilId, recovery: 'x', createdAt: Date.now() });
    server.rows.find((r) => r.id === bId)!.wrappedKey = await wrapAmk(evil, evilId, bId, b.svc.state.me!.publicKey);
    const asked = server.requests.filter((r) => r.session === b.session && r.path === '/api/devices/me/key').length;
    await b.svc.refresh();
    expect(b.svc.state.phase).toBe('reset');
    expect(b.svc.state.resetBy).toBeUndefined();
    expect(b.svc.state.connected).toBe(false);
    expect(server.requests.filter((r) => r.session === b.session && r.path === '/api/devices/me/key')).toHaveLength(asked);
    expect((await b.db.kv.get('devices:key'))!.value).toEqual(held);
    await until(async () => (await remoteOf(b.db)).length === 0, 'B songs gone');
    // a join() would need the person: refresh alone never takes the new key
    await b.svc.refresh();
    expect(b.svc.state.phase).toBe('reset');
    // the server names the real key again: B is the device it was
    server.keys.set('u1', real);
    await b.svc.refresh();
    expect(b.svc.state.phase).toBe('ready');
    await until(async () => (await remoteOf(b.db)).length === 1, 'B pulled again');
  });

  it('a new device never takes a key the server approved it with: no pairing, or a MAC the server made', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    const n = device(server, 'u1', { platform: 'web' });
    await n.svc.start();
    await n.svc.join();
    const firstId = n.svc.state.me!.id;
    // the server approves N by itself with a key it made (v1 wrap)
    const evil = newAmk();
    const evilId = await keyIdOf(evil);
    server.keys.set('u1', { keyId: evilId, recovery: 'x', createdAt: Date.now() });
    const row = server.rows.find((r) => r.id === firstId)!;
    row.status = 'approved';
    row.wrappedKey = await wrapAmk(evil, evilId, firstId, row.publicKey);
    await n.svc.refresh();
    expect(n.svc.state.phase).toBe('pending');
    expect(n.svc.state.pairingError).toBe('That approval could not be checked. Approve again.');
    expect(await n.db.kv.get('devices:key')).toBeUndefined();
    // it asked again with a new request (so a device with the key can approve it)
    expect(n.svc.state.me!.id).not.toBe(firstId);
    expect(n.svc.state.me!.status).toBe('pending');

    // the real key again; A pairs with N, the codes show; the server forges a v2 wrap with the pairing's pid and nonces
    // (it relays them) but its own MAC key
    const realKey = (await a.db.kv.get('devices:key'))!.value as { keyId: string };
    server.keys.set('u1', { keyId: realKey.keyId, recovery: 'x', createdAt: Date.now() });
    await until(() => n.svc.state.connected, 'N hub');
    const nId = n.svc.state.me!.id;
    await a.svc.refresh();
    await until(() => a.svc.state.devices.some((d) => d.id === nId && d.online), 'A sees N');
    await a.svc.pair(nId);
    await until(() => n.svc.state.pairing?.stage === 'code', 'N shows the code');
    expect(n.svc.state.pairingError).toBeUndefined();
    const msgs = server.pairLog.map((m) => JSON.parse(m.data) as Record<string, string>);
    const commit = msgs.find((m) => m.k === 'commit')!;
    const ra = msgs.find((m) => m.k === 'reveal')!.ra!;
    const rn = msgs.find((m) => m.k === 'nonce')!.rn!;
    const forger = await newDeviceKeyPair();
    const nRow = server.rows.find((r) => r.id === nId)!;
    nRow.status = 'approved';
    nRow.wrappedKey = await wrapAmkPaired(evil, realKey.keyId, nId, nRow.publicKey, {
      by: a.svc.state.me!.id,
      pid: commit.pid!,
      macKey: await pairMacKey(forger.privateJwk, nRow.publicKey, commit.pid!, ra, rn),
    });
    await n.svc.refresh();
    expect(n.svc.state.phase).toBe('pending');
    expect(n.svc.state.pairingError).toMatch(/could not be checked/);
    expect(await n.db.kv.get('devices:key')).toBeUndefined();
  });

  it('a renewed session takes the row back with a proof; a rebind without one is refused', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    const aId = a.svc.state.me!.id;
    const pk = a.svc.state.me!.publicKey;
    a.svc.stop();
    server.sessions.delete(a.session);
    // someone else's session of the account cannot move the row without the private key
    server.session('thief', 'u1');
    const thief = createDevicesClient(server.requestFor('thief'));
    await expect(thief.register({ id: aId, name: 'x', platform: 'desktop', publicKey: pk })).rejects.toMatchObject({ code: 'proof_required' });
    const ch = await thief.challenge();
    await expect(thief.register({ id: aId, name: 'x', platform: 'desktop', publicKey: pk, proof: { challenge: ch.id, mac: 'AAAA' } })).rejects.toMatchObject({ code: 'proof_required' });
    const again = device(server, 'u1', { db: a.db, session: 'renewed' });
    await again.svc.start();
    expect(again.svc.state.phase).toBe('ready');
    expect(again.svc.state.me?.id).toBe(aId);
    const rebind = server.requests.find((r) => r.session === 'renewed' && r.method === 'POST' && r.path === '/api/devices')!;
    expect(rebind.body).toMatchObject({ id: aId, proof: { challenge: expect.any(String), mac: expect.any(String) } });
  });

  it('a failed rebind keeps the phase, the key and the songs, and tries again on wake; Connect tries the rebind first', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1', { platform: 'android' });
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(async () => (await remoteOf(b.db)).length === 1, 'B pulled');
    const bId = b.svc.state.me!.id;
    b.svc.stop();
    server.sessions.delete(b.session);
    let wake: (() => void) | undefined;
    let blips = 1;
    server.fail = (req) => (req.session === 'b2' && req.method === 'POST' && req.path === '/api/devices' && blips-- > 0 ? new ApiError(503, 'unavailable', 'The server is busy') : undefined);
    const b2 = device(server, 'u1', { db: b.db, session: 'b2', platform: 'android', onWake: (cb) => ((wake = cb), () => undefined) });
    await b2.svc.start();
    expect(b2.svc.state.phase).toBe('error');
    expect(b2.svc.state.error).toMatch(/could not reconnect/);
    expect(await b.db.kv.get('devices:key')).toBeDefined();
    expect(await remoteOf(b.db)).toHaveLength(1);
    wake!();
    await until(() => b2.svc.state.phase === 'ready', 'ready after wake');
    expect(b2.svc.state.me!.id).toBe(bId);
    expect(await remoteOf(b.db)).toHaveLength(1);

    // once more, and this time the person taps Connect: join() takes the row back instead of asking anew
    b2.svc.stop();
    server.sessions.delete('b2');
    blips = 1;
    server.fail = (req) => (req.session === 'b3' && req.method === 'POST' && req.path === '/api/devices' && blips-- > 0 ? new ApiError(503, 'unavailable', 'busy') : undefined);
    const b3 = device(server, 'u1', { db: b.db, session: 'b3', platform: 'android' });
    await b3.svc.start();
    expect(b3.svc.state.phase).toBe('error');
    await b3.svc.join();
    expect(b3.svc.state.phase).toBe('ready');
    expect(b3.svc.state.me!.id).toBe(bId);
    expect(server.rows).toHaveLength(2);
  });

  it('a refused socket ticket never stops the hub silently: it waits (and says why) and connects when the app wakes', async () => {
    const server = new FakeDevicesServer();
    let wake: (() => void) | undefined;
    const a = device(server, 'u1', { onWake: (cb) => ((wake = cb), () => (wake = undefined)) });
    await a.svc.start();
    await a.svc.setup();
    await until(() => a.svc.state.connected, 'hub');
    let refuse = true;
    server.fail = (req) => (refuse && req.path === '/api/devices/socket' ? new ApiError(403, 'forbidden', 'Not allowed') : undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      server.sockets.get(a.svc.state.me!.id)!.serverClose(1006);
      await until(() => a.svc.hub.refused, 'hub refused');
      expect(warn.mock.calls.some((c) => /refused the socket ticket \(403 forbidden\)/.test(String(c[0])))).toBe(true);
      await a.svc.refresh();
      // still running: it asks again later or when the app wakes
      expect(a.svc.hub.running).toBe(true);
      expect(a.svc.state.connected).toBe(false);
      refuse = false;
      wake!();
      await until(() => a.svc.state.connected, 'hub again');
      expect(a.svc.hub.refused).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('a session that ended by itself: the key, remote songs and covers go, the identity stays; signing in again takes the same key back, never another', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1', { platform: 'android' });
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(async () => (await remoteOf(b.db)).length === 1, 'B pulled');
    const now = Date.now();
    await b.db.blobs.put({ id: 'rart-x', blob: new Blob(['x']), mime: 'image/jpeg', size: 1, createdAt: now, updatedAt: now });
    const bId = b.svc.state.me!.id;
    server.sessions.delete(b.session);
    await b.svc.sessionEnded();
    expect(b.svc.state.phase).toBe('signed-out');
    expect(await b.db.kv.get('devices:key')).toBeUndefined();
    expect((await b.db.kv.get('devices:identity'))?.value).toMatchObject({ deviceId: bId, keyId: server.keys.get('u1')!.keyId });
    expect(await remoteOf(b.db)).toHaveLength(0);
    expect(await b.db.blobs.get('rart-x')).toBeUndefined();

    // signed in again: the row back with a proof, the pinned key back from its wrap
    const b2 = device(server, 'u1', { db: b.db, session: 'b2', platform: 'android' });
    await b2.svc.start();
    expect(b2.svc.state.phase).toBe('ready');
    expect(b2.svc.state.me!.id).toBe(bId);
    expect((await b.db.kv.get('devices:key'))?.value).toMatchObject({ keyId: server.keys.get('u1')!.keyId });
    await until(async () => (await remoteOf(b.db)).length === 1, 'B pulled again');

    // ended again, and the server now names a key it made: B does not take it
    server.sessions.delete('b2');
    await b2.svc.sessionEnded();
    const evil = newAmk();
    const evilId = await keyIdOf(evil);
    server.keys.set('u1', { keyId: evilId, recovery: 'x', createdAt: Date.now() });
    server.rows.find((r) => r.id === bId)!.wrappedKey = await wrapAmk(evil, evilId, bId, server.rows.find((r) => r.id === bId)!.publicKey);
    const b3 = device(server, 'u1', { db: b.db, session: 'b3', platform: 'android' });
    await b3.svc.start();
    expect(b3.svc.state.phase).toBe('reset');
    expect(await b.db.kv.get('devices:key')).toBeUndefined();
  });

  it('account deleted: forgetHere removes the key, the identity and the remote songs', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    await a.svc.forgetHere();
    expect(a.svc.state.phase).toBe('signed-out');
    expect(await a.db.kv.get('devices:key')).toBeUndefined();
    expect(await a.db.kv.get('devices:identity')).toBeUndefined();
  });

  it('a signal that fails only the time test says whose clock is off; with the server time both link', async () => {
    const server = new FakeDevicesServer();
    // an older server: no time in hello / pong
    server.clock = () => undefined;
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    const b = device(server, 'u1', { platform: 'android', now: () => Date.now() - 10 * 60_000 });
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(() => b.svc.state.connected && a.svc.state.connected, 'both connected');
    const aId = a.svc.state.me!.id;
    await until(() => b.svc.isOnline(aId), 'B sees A');
    expect(await b.svc.hub.signal(aId, { kind: 'bye', sid: 's1', reason: 'closed' })).toBe(true);
    await until(() => a.svc.state.clockOffMinutes === 10, 'A says the clock is off');
    expect(a.svc.state.error).toBe("This device's clock is off by 10 minutes. Set it to the right time so your devices can connect.");
    // a refresh keeps saying it
    await a.svc.refresh();
    expect(a.svc.state.error).toMatch(/clock is off/);

    // the server tells its time: B dates its signals with it, they open, and the note goes
    server.clock = () => Date.now();
    b.svc.stop();
    await b.svc.start();
    await until(() => b.svc.state.connected && b.svc.isOnline(aId), 'B again');
    expect(Math.round(b.svc.hub.clockOffsetMs! / 60_000)).toBe(10);
    const opened: unknown[] = [];
    const off = a.svc.hub.on('opened', (e) => opened.push(e));
    expect(await b.svc.hub.signal(aId, { kind: 'bye', sid: 's2', reason: 'closed' })).toBe(true);
    await until(() => opened.length === 1, 'A opened it');
    off();
    expect(a.svc.state.error).toBeUndefined();
    expect(a.svc.state.clockOffMinutes).toBeUndefined();
  });

  it('approvals: offline device, Not now (the other side stops), deny ends it', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await a.svc.start();
    await a.svc.setup();
    const n = device(server, 'u1', { platform: 'web' });
    await n.svc.start();
    await n.svc.join();
    const nId = n.svc.state.me!.id;
    await until(() => n.svc.state.connected, 'N hub');
    n.svc.hub.stop();
    await a.svc.refresh();
    await until(() => a.svc.state.devices.some((d) => d.id === nId && !d.online), 'A sees N offline');
    await a.svc.pair(nId);
    await until(() => a.svc.state.approvals?.[nId]?.stage === 'offline', 'offline');
    n.svc.hub.start();
    await until(() => a.svc.isOnline(nId), 'N back');
    await a.svc.pair(nId);
    await until(() => n.svc.state.pairing?.stage === 'code', 'N code');
    a.svc.cancelPair(nId);
    await until(() => n.svc.state.pairing === undefined, 'N stops showing it');
    expect(n.svc.state.pairingError).toBeUndefined();
    expect(a.svc.state.approvals).toBeUndefined();
    await a.svc.pair(nId);
    await until(() => a.svc.state.approvals?.[nId]?.stage === 'code', 'A code');
    await a.svc.deny(nId);
    expect(a.svc.state.approvals).toBeUndefined();
    await until(() => n.svc.state.phase === 'join', 'N denied');
  });

  it('a server cannot roll a song list back: an older rev than the one pulled is refused, the songs stay', async () => {
    const server = new FakeDevicesServer();
    const a = device(server, 'u1');
    await addLocalSong(a.db, 1);
    await addLocalSong(a.db, 2);
    await a.svc.start();
    await a.svc.setup();
    const aId = a.svc.state.me!.id;
    await until(() => server.rows.find((r) => r.id === aId)?.catalog?.count === 2, 'A published 2');
    const old = { ...server.rows.find((r) => r.id === aId)!.catalog! };
    const b = device(server, 'u1', { platform: 'web' });
    await b.svc.start();
    await b.svc.join();
    await pairAndApprove(a, b);
    await until(async () => (await remoteOf(b.db)).length === 2, 'B pulled 2');
    await addLocalSong(a.db, 3);
    await a.svc.catalog.publish();
    await until(async () => (await remoteOf(b.db)).length === 3, 'B pulled 3');
    // the server hands the old list back under a newer rev in the list
    const row = server.rows.find((r) => r.id === aId)!;
    const newer = row.catalog!.rev;
    row.catalog = old;
    row.listRev = newer + 1000;
    await b.svc.refresh();
    await b.svc.catalog.pullAll();
    expect(await remoteOf(b.db)).toHaveLength(3);
    expect(((await b.db.kv.get(`devices:pulled:${aId}`))!.value as { rev: number }).rev).toBe(newer);
  });
});
