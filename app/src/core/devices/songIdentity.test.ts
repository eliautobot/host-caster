// Song identity across devices: a file renamed or moved on the device that has it keeps its row there (likes, plays)
// and its id on the other devices; likes and plays given on another device survive the device that stops sharing for a
// while. Two devices in one process (fake server), the sharing one runs the real device music sync with a fake scanner.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db as appDb } from '../db/db';
import { HostCasterDB } from '../db/schema';
import type { DeviceScanner, DeviceSong } from '../library/device/types';
import type { Track } from '../types';
import { createDevicesClient } from './api';
import { catalogSongId, defaultSongId, diffCatalog, freshSongId, keepMeta, REMOTE_META_KEY, REMOTE_META_MAX, remoteTrackId, songToTrack, type RemoteMeta } from './remoteTracks';
import { DevicesService } from './service';
import { FakeDevicesServer } from './testing/fakeServer';
import type { CatalogSong } from './types';

const files = vi.hoisted(() => ({ list: [] as DeviceSong[], tags: new Map<string, Partial<DeviceSong>>() }));

vi.mock('../library/device/scanners', () => {
  const scanner: DeviceScanner = {
    platform: 'desktop',
    access: async () => 'granted',
    requestAccess: async () => 'granted',
    scan: async () => files.list.map((s) => ({ ...s })),
    readTags: async (s) => ({ ...s, ...files.tags.get(s.name), needsTags: false }),
    url: async (ref) => `http://files.test/${ref}`,
  };
  return { devicePlatform: () => 'desktop', webFoldersSupported: () => false, scannerFor: async () => scanner };
});

const { deviceMusic } = await import('../library/device');

let n = 0;
const running: DevicesService[] = [];
afterEach(() => {
  for (const s of running.splice(0)) s.stop();
});

function device(server: FakeDevicesServer, userId: string, db: HostCasterDB, name: string): DevicesService {
  const session = `sess-id-${++n}`;
  server.session(session, userId);
  const svc = new DevicesService({
    client: createDevicesClient(server.requestFor(session)),
    userId: () => userId,
    supported: () => true,
    platform: () => 'desktop',
    canServe: () => true,
    defaultName: async () => name,
    songPlatform: () => 'desktop',
    baseUrl: () => 'http://fake.test',
    socket: server.socketFactory,
    db,
    pullEveryMs: 1e9,
    pendingPollMs: 1e9,
    publishDelayMs: 30,
  });
  running.push(svc);
  return svc;
}

async function until(check: () => boolean | Promise<boolean>, what = 'condition', ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const file = (rel: string, size: number, patch: Partial<DeviceSong> = {}): DeviceSong => {
  const parts = rel.split('/');
  const name = parts.pop()!;
  const folder = ['Music', ...parts].join('/');
  return { ref: `desktop:f1/${rel}`, folder, name, path: `${folder}/${name}`, size, mime: 'audio/mpeg', modifiedAt: 1000, durationMs: 0, kind: 'music', needsTags: true, ...patch };
};

const remoteOf = (db: HostCasterDB) => db.tracks.where('source').equals('remote').toArray();

describe('song ids', () => {
  it("a stored shareId is the song's catalog id; without one the id comes from where the file is", () => {
    const t = { source: 'device' as const, ref: 'desktop:f1/a.mp3' };
    expect(catalogSongId(t)).toBe(defaultSongId(t));
    expect(catalogSongId({ ...t, ref: 'desktop:f1/b.mp3', shareId: defaultSongId(t) })).toBe(defaultSongId(t));
    // not an id (another version wrote something odd): the default one
    expect(catalogSongId({ ...t, shareId: 'no/slashes' })).toBe(defaultSongId(t));
  });

  it('a new song at a place another row came from gets an id of its own', () => {
    const t = { id: 't-new', source: 'device' as const, ref: 'desktop:f1/a.mp3' };
    expect(freshSongId(t, new Set())).toBe(defaultSongId(t));
    const other = freshSongId(t, new Set([defaultSongId(t)]));
    expect(other).not.toBe(defaultSongId(t));
    expect(other).toMatch(/^s[0-9a-z]+$/);
  });
});

describe('remote:meta', () => {
  const song = (id: string, patch: Partial<CatalogSong> = {}): CatalogSong => ({ id, t: 'Dreams', a: 'Ada', al: 'Blue', ms: 200_000, s: 5000, m: 'audio/mpeg', f: 'Dreams.mp3', add: 5, ...patch });
  const row = (id: string, patch: Partial<Track> = {}): Track => ({ ...songToTrack('dev1', song(id), 1), ...patch });

  it('keeps only what this device added, newest first, at most REMOTE_META_MAX', () => {
    const now = 100;
    const meta = keepMeta({}, [row('s1', { liked: true, addedAt: 7 }), row('s2'), row('s3', { playCount: 2, lastPlayedAt: 50 })], now);
    expect(meta).toEqual({
      [remoteTrackId('dev1', 's1')]: { at: now, addedAt: 7, liked: true },
      [remoteTrackId('dev1', 's3')]: { at: now, addedAt: 5, playCount: 2, lastPlayedAt: 50 },
    });
    const big: Record<string, RemoteMeta> = {};
    for (let i = 0; i < REMOTE_META_MAX; i++) big[`old-${i}`] = { at: i, liked: true };
    const kept = keepMeta(big, [row('s9', { liked: true })], 1e9);
    expect(Object.keys(kept)).toHaveLength(REMOTE_META_MAX);
    expect(kept[remoteTrackId('dev1', 's9')]?.liked).toBe(true);
    expect(kept['old-0']).toBeUndefined();
  });

  it('a song that comes back takes its likes and plays back (and says so)', () => {
    const id = remoteTrackId('dev1', 's1');
    const kept = { [id]: { at: 1, liked: true, playCount: 4, lastPlayedAt: 9, addedAt: 3 } };
    const diff = diffCatalog([], 'dev1', { songs: [song('s1'), song('s2', { t: 'Other' })] }, 50, undefined, kept);
    expect(diff.restored).toEqual([id]);
    expect(diff.put.find((t) => t.id === id)).toMatchObject({ liked: true, playCount: 4, lastPlayedAt: 9, addedAt: 3 });
    expect(diff.put.find((t) => t.id !== id)).toMatchObject({ playCount: 0, addedAt: 5 });
    expect(diff.put.find((t) => t.id !== id)?.liked).toBeUndefined();
  });

  it('a song whose id changed (same size, length and tags) keeps what this device added', () => {
    const old = row('s-old', { liked: true, playCount: 3, addedAt: 2 });
    const diff = diffCatalog([old, row('s-gone', { title: 'Gone' })], 'dev1', { songs: [song('s-new', { ms: 201_000, f: 'renamed.mp3' })] }, 50);
    expect(diff.remove.sort()).toEqual([old.id, remoteTrackId('dev1', 's-gone')].sort());
    expect(diff.put).toHaveLength(1);
    expect(diff.put[0]).toMatchObject({ id: remoteTrackId('dev1', 's-new'), liked: true, playCount: 3, addedAt: 2 });
    // another size is another file
    const other = diffCatalog([old], 'dev1', { songs: [song('s-new', { s: 9999 })] }, 50);
    expect(other.put[0]?.liked).toBeUndefined();
  });
});

describe('a file renamed or moved on the device that has it', () => {
  it('keeps its row there (likes, plays) and its id, likes and plays on the other device', async () => {
    const server = new FakeDevicesServer();
    // A runs device music (the app database), B is another device of the account
    const a = device(server, 'u1', appDb, 'PC');
    const bDb = new HostCasterDB(`hc-identity-${++n}`);
    const b = device(server, 'u1', bDb, 'Phone');

    files.list = [file('Album/01 Dreams.mp3', 5_000_000), file('Album/02 Rain.mp3', 6_000_000)];
    files.tags.set('01 Dreams.mp3', { title: 'Dreams', artist: 'Ada', album: 'Blue', durationMs: 200_000 });
    files.tags.set('02 Rain.mp3', { title: 'Rain', artist: 'Ada', album: 'Blue', durationMs: 180_000 });
    files.tags.set('Dreams.mp3', { title: 'Dreams', artist: 'Ada', album: 'Blue', durationMs: 200_400 });
    files.tags.set('Something else.mp3', { title: 'Something else', artist: 'Bo', album: 'Red', durationMs: 150_000 });
    expect((await deviceMusic.sync({ fresh: true }))?.added).toBe(2);
    const dreams = (await appDb.tracks.where('source').equals('device').toArray()).find((t) => t.title === 'Dreams')!;
    await appDb.tracks.update(dreams.id, { liked: true, playCount: 5 });

    await a.start();
    const { recoveryKey } = await a.setup();
    const aId = a.state.me!.id;
    await until(() => Boolean(server.rows.find((r) => r.id === aId)?.catalog), 'A published');
    // published under the id of where the file is (nothing written to the row for that)
    const sid = catalogSongId((await appDb.tracks.get(dreams.id))!);
    expect(sid).toBe(defaultSongId(dreams));
    expect((await appDb.tracks.get(dreams.id))!.shareId).toBeUndefined();

    // B connects with the recovery key (the approval code is another builder's work in progress)
    await b.start();
    await b.recover(recoveryKey);
    await until(() => b.state.phase === 'ready', 'B ready');
    const rid = remoteTrackId(aId, sid);
    await until(async () => Boolean(await bDb.tracks.get(rid)), 'B pulled');
    await bDb.tracks.update(rid, { liked: true, playCount: 2, lastPlayedAt: 77 });

    // 1. renamed ("01 Dreams.mp3" -> "Dreams.mp3"): known by its size, length and tags once they are read
    files.list = [file('Album/Dreams.mp3', 5_000_000), file('Album/02 Rain.mp3', 6_000_000)];
    expect(await deviceMusic.sync({ fresh: true })).toMatchObject({ added: 0, removed: 0, updated: 1 });
    expect(await appDb.tracks.get(dreams.id)).toMatchObject({ ref: 'desktop:f1/Album/Dreams.mp3', liked: true, playCount: 5, shareId: sid, file: { name: 'Dreams.mp3' } });
    await a.catalog.publish();
    await until(async () => (await bDb.tracks.get(rid))?.file?.name === 'Dreams.mp3', 'B has the new name');
    expect(await bDb.tracks.get(rid)).toMatchObject({ liked: true, playCount: 2, lastPlayedAt: 77 });
    expect((await remoteOf(bDb)).length).toBe(2);

    // 2. its folder renamed ("Album" -> "Albums/Blue"): the same name and size
    files.list = [file('Albums/Blue/Dreams.mp3', 5_000_000), file('Albums/Blue/02 Rain.mp3', 6_000_000)];
    expect(await deviceMusic.sync({ fresh: true })).toMatchObject({ added: 0, removed: 0, updated: 2 });
    expect(await appDb.tracks.get(dreams.id)).toMatchObject({ ref: 'desktop:f1/Albums/Blue/Dreams.mp3', liked: true, playCount: 5, shareId: sid });
    // the shared list is the same as before (same ids, names, sizes): nothing changes on B
    const rev = server.rows.find((r) => r.id === aId)?.catalog?.rev;
    await a.catalog.publish();
    expect(server.rows.find((r) => r.id === aId)?.catalog?.rev).toBe(rev);
    expect(await bDb.tracks.get(rid)).toMatchObject({ liked: true, playCount: 2, lastPlayedAt: 77 });
    expect((await remoteOf(bDb)).map((t) => t.id).sort()).toContain(rid);
    expect((await remoteOf(bDb)).length).toBe(2);

    // 3. a new file at the place Dreams first had: a song of its own, with an id of its own
    files.list = [...files.list, file('Album/01 Dreams.mp3', 4_000_000)];
    files.tags.set('01 Dreams.mp3', { title: 'Something else', artist: 'Bo', album: 'Red', durationMs: 150_000 });
    expect((await deviceMusic.sync({ fresh: true }))?.added).toBe(1);
    const fresh = (await appDb.tracks.where('source').equals('device').toArray()).find((t) => t.title === 'Something else')!;
    expect(catalogSongId(fresh)).not.toBe(sid);
    await a.catalog.publish();
    await until(async () => (await remoteOf(bDb)).length === 3, 'B has three songs');
    expect(await bDb.tracks.get(rid)).toMatchObject({ title: 'Dreams', liked: true });
  });

  it("a device that stops sharing for a while: the other device's likes and plays of its songs come back", async () => {
    const server = new FakeDevicesServer();
    const aDb = new HostCasterDB(`hc-identity-${++n}`);
    const bDb = new HostCasterDB(`hc-identity-${++n}`);
    const a = device(server, 'u1', aDb, 'PC');
    const b = device(server, 'u1', bDb, 'Phone');
    const now = Date.now();
    await aDb.blobs.put({ id: 'blob-1', blob: new Blob(['song 1']), mime: 'audio/mpeg', size: 6, createdAt: now, updatedAt: now });
    const t1: Track = { id: 't-1', title: 'Dreams', artist: 'Ada', album: 'Blue', durationMs: 200_000, source: 'local', ref: 'blob-1', playCount: 0, addedAt: now, file: { name: 'Dreams.mp3', size: 6, mime: 'audio/mpeg' }, createdAt: now, updatedAt: now };
    await aDb.tracks.put(t1);
    await a.start();
    const { recoveryKey } = await a.setup();
    const aId = a.state.me!.id;
    // B connects with the recovery key (the approval code is another builder's work in progress)
    await b.start();
    await b.recover(recoveryKey);
    await until(() => b.state.phase === 'ready', 'B ready');
    const rid = remoteTrackId(aId, catalogSongId((await aDb.tracks.get('t-1'))!));
    await until(async () => Boolean(await bDb.tracks.get(rid)), 'B pulled');
    await bDb.tracks.update(rid, { liked: true, playCount: 3, lastPlayedAt: 99, addedAt: 11 });

    await a.setServing(false);
    await until(async () => (await remoteOf(bDb)).length === 0, 'B dropped the songs of A');
    expect(((await bDb.kv.get(REMOTE_META_KEY))?.value as Record<string, RemoteMeta>)[rid]).toMatchObject({ liked: true, playCount: 3, lastPlayedAt: 99, addedAt: 11 });

    await a.setServing(true);
    await until(async () => Boolean(await bDb.tracks.get(rid)), 'B pulled again');
    expect(await bDb.tracks.get(rid)).toMatchObject({ liked: true, playCount: 3, lastPlayedAt: 99, addedAt: 11 });
    // used once: the kept values are gone from the kv
    await until(async () => !((await bDb.kv.get(REMOTE_META_KEY))?.value as Record<string, RemoteMeta> | undefined)?.[rid], 'meta forgotten');
  });
});
