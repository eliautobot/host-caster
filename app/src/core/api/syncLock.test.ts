// Locked lists: sealing with K(sync), playlist entries of files on Your devices ('@<device>/<song>'), a device without
// the key, the first round with a key (everything sealed once) and Start over (sealed again with the new key).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshDevice, installSyncServer, restore, snapshot, type FakeServer } from '../../test/syncServer';
import { db } from '../db';
import { keyIdOf, newAmk, purposeKey } from '../devices/crypto';
import { catalogSongId, remoteTrackId } from '../devices/remoteTracks';
import { markUnplayable, unplayableIds } from '../player/unplayable';
import type { Playlist, SyncDoc, Track } from '../types';
import { api } from './client';
import { sync } from './sync';
import { resetItemSyncSession } from './syncItems';
import {
  isSealed,
  keepSeals,
  LOCKED_PLAYLIST_NAME,
  openData,
  openPlaylist,
  sealData,
  sealedSize,
  sealPlaylist,
  setSyncKeySource,
  viewDoc,
  wireDoc,
  type Sealed,
  type SyncKeys,
} from './syncLock';

async function keysFor(amk: Uint8Array, deviceId?: string): Promise<SyncKeys> {
  return { keyId: await keyIdOf(amk), key: await purposeKey(amk, 'sync'), ...(deviceId ? { deviceId } : {}) };
}

const meta = (id: string, name: string, extra: Partial<Playlist> = {}): Omit<Playlist, 'trackIds'> => ({ id, name, source: 'local', createdAt: 1, updatedAt: 1, ...extra }) as Omit<Playlist, 'trackIds'>;
const doc = (playlists: Omit<Playlist, 'trackIds'>[]): SyncDoc => ({ hosts: [], stations: [], brains: [], voices: [], playlists, memories: [] });

describe('seal and open', () => {
  it('opens only with the same key, kind and id; the size estimate holds', async () => {
    const k = await keysFor(newAmk());
    const other = await keysFor(newAmk());
    const data = { title: 'Ünïcode song', artist: 'Band', n: 3 };
    const s = await sealData(k.key, 'track', 'youtube:abc', data);
    expect(isSealed(s)).toBe(true);
    expect(JSON.stringify(s)).not.toContain('Band');
    expect(await openData(k.key, 'track', 'youtube:abc', s)).toEqual(data);
    expect(await openData(other.key, 'track', 'youtube:abc', s)).toBeUndefined();
    expect(await openData(k.key, 'unplayable', 'youtube:abc', s)).toBeUndefined();
    expect(await openData(k.key, 'track', 'youtube:abd', s)).toBeUndefined();
    expect(await openData(k.key, 'track', 'youtube:abc', { sealed: 'not-base64!' } as Sealed)).toBeUndefined();
    const bytes = new TextEncoder().encode(JSON.stringify(data)).length;
    expect(JSON.stringify(s).length).toBeLessThanOrEqual(sealedSize(bytes));
    // two seals of the same data differ (random iv)
    expect((await sealData(k.key, 'track', 'youtube:abc', data)).sealed).not.toBe(s.sealed);
  });

  it('playlist names: sealed for the server, opened with the key, kept with this device copy without it', async () => {
    const k = await keysFor(newAmk());
    const p = meta('pl-1', 'Road trip', { description: 'Summer', remoteKey: 'spotify:xyz', updatedAt: 5 });
    const sealed = await sealPlaylist(k.key, p);
    expect(sealed).toMatchObject({ id: 'pl-1', name: '', updatedAt: 5 });
    expect(JSON.stringify(sealed)).not.toMatch(/Road trip|Summer|spotify:xyz/);
    expect(await openPlaylist(k.key, sealed)).toEqual(p);

    // with the key: opened, nothing to seal
    const open = await viewDoc(doc([sealed]), doc([]), k);
    expect(open).toMatchObject({ locked: 0, sealDue: false });
    expect(open.doc.playlists[0]).toEqual(p);
    // a plain playlist on the server is due to be sealed
    expect((await viewDoc(doc([p]), doc([]), k)).sealDue).toBe(true);

    // without the key: this device's own name, or "Locked playlist"; the seal stays
    const mine = await viewDoc(doc([sealed, await sealPlaylist(k.key, meta('pl-2', 'Secret'))]), doc([meta('pl-1', 'My name for it')]), undefined);
    expect(mine.locked).toBe(2);
    expect(mine.doc.playlists.map((x) => x.name)).toEqual(['My name for it', LOCKED_PLAYLIST_NAME]);
    expect(mine.doc.playlists[0]!.nameSealed).toBe(sealed.nameSealed);

    // whichever copy wins the merge, the seal stays; on the wire it is the server's record, never this device's name
    const target = keepSeals(doc([{ ...meta('pl-1', 'Renamed here'), updatedAt: 9 }]), mine.doc);
    expect(target.playlists[0]!.nameSealed).toBe(sealed.nameSealed);
    const wire = await wireDoc(target, undefined);
    expect(wire.playlists[0]).toMatchObject({ name: '', nameSealed: sealed.nameSealed, updatedAt: 9 });
    expect(JSON.stringify(wire)).not.toContain('Renamed here');

    // Start over: a seal of the old key, a plain copy here: sealed again with the new key
    const k2 = await keysFor(newAmk());
    const again = await viewDoc(doc([sealed]), doc([p]), k2);
    expect(again).toMatchObject({ locked: 0, sealDue: true });
    const resealed = (await wireDoc(again.doc, k2)).playlists[0]!;
    expect(await openPlaylist(k2.key, resealed)).toMatchObject({ name: 'Road trip', description: 'Summer' });
  });
});

// ---- two and three devices against the fake server -----------------------------------------------------------------

const signIn = () => {
  api.available = true;
  api.configure({ baseUrl: '', session: { user: { id: 'u1', name: 'Sam', providers: ['google'] }, kind: 'web' } });
};

let n = 0;
const yt = (ref: string, extra: Partial<Track> = {}): Track => {
  const now = Date.now() + n++;
  return { id: `t-${ref}-${n}`, title: `Song ${ref}`, artist: 'Band', album: '', durationMs: 200000, source: 'youtube', ref, playCount: 0, addedAt: now, createdAt: now, updatedAt: now, ...extra };
};
const tracksByRef = async () => new Map((await db.tracks.toArray()).map((t) => [t.ref, t]));
const rowsWith = (s: FakeServer, text: string) => [...s.rows.values()].filter((r) => r.json?.includes(text)).map((r) => `${r.kind}:${r.id}`);

describe('locked lists across devices', () => {
  let server: FakeServer;
  beforeEach(async () => {
    await freshDevice();
    resetItemSyncSession();
    setSyncKeySource(undefined);
    server = installSyncServer();
    signIn();
  });
  afterEach(async () => {
    await sync.stop();
    setSyncKeySource(undefined);
    vi.unstubAllGlobals();
  });

  it('the first round with the key seals everything; a keyed device opens it and plays a file of A; a keyless one keeps its copy', async () => {
    // device A, before Your devices: two videos, a file, a playlist, a mark (all plain on the server)
    const [v1, v2] = [yt('vid1111aaaa'), yt('vid2222bbbb')];
    const file: Track = { ...yt('desktop:Music/demo.mp3'), id: 'file-1', source: 'device', title: 'My demo' };
    await db.tracks.bulkPut([v1, v2, file]);
    const now = Date.now();
    await db.playlists.put({ id: 'pl-1', name: 'Road trip', description: 'Summer', trackIds: [v1.id, file.id, v2.id], source: 'local', createdAt: now, updatedAt: now });
    await markUnplayable([v2], 'This YouTube video was removed or is private.', 100);
    await sync.syncNow();
    expect(rowsWith(server, 'Song vid1111aaaa')).toEqual(['track:youtube:vid1111aaaa']);
    expect(JSON.parse(server.rows.get('members\u0000pl-1')!.json!).keys).toEqual(['youtube:vid1111aaaa', '#file-1', 'youtube:vid2222bbbb']);
    const plainA = await snapshot();

    // device B (no Your devices) syncs while everything is plain
    await freshDevice();
    await sync.syncNow();
    expect(sync.state.status).toBe('idle');
    expect((await db.playlists.get('pl-1'))!.name).toBe('Road trip');
    const plainB = await snapshot();

    // A sets up Your devices: the next round re-pulls and pushes everything sealed once
    const amk = newAmk();
    const keysA = await keysFor(amk, 'dev-A');
    await restore(plainA);
    setSyncKeySource(async () => keysA);
    await sync.syncNow();
    expect(sync.state.status).toBe('idle');
    for (const r of server.rows.values()) if (r.json) expect(isSealed(JSON.parse(r.json))).toBe(true);
    expect(rowsWith(server, 'Song')).toEqual([]);
    expect(rowsWith(server, 'Band')).toEqual([]);
    expect(rowsWith(server, 'removed or is private')).toEqual([]);
    expect(JSON.stringify(server.doc)).not.toMatch(/Road trip|Summer/);
    expect(server.doc!.playlists[0]).toMatchObject({ id: 'pl-1', name: '', nameSealed: expect.any(String) });
    // the file now travels as '@<device>/<song>' (the old '#id' entry was rewritten)
    const songId = catalogSongId(file);
    const list = await openData<{ keys: string[] }>(keysA.key, 'members', 'pl-1', JSON.parse(server.rows.get('members\u0000pl-1')!.json!));
    expect(list!.keys).toEqual(['youtube:vid1111aaaa', `@dev-A/${songId}`, 'youtube:vid2222bbbb']);
    // A still has its playlist as it was
    expect((await db.playlists.get('pl-1'))!.trackIds).toEqual([v1.id, file.id, v2.id]);
    expect((await db.playlists.get('pl-1'))!.name).toBe('Road trip');
    // nothing changed: the next round sends nothing
    const posts = server.posts;
    const rev = server.rev;
    await sync.syncNow();
    expect(server.posts).toBe(posts);
    expect(server.rev).toBe(rev);
    const sealedA = await snapshot();

    // device C, approved (holds the key): opens everything; A's file is A's remote song here
    await freshDevice();
    setSyncKeySource(async () => keysFor(amk, 'dev-C'));
    await sync.syncNow();
    const onC = await tracksByRef();
    expect(onC.get('vid1111aaaa')!.title).toBe('Song vid1111aaaa');
    const plC = (await db.playlists.get('pl-1'))!;
    expect(plC).toMatchObject({ name: 'Road trip', description: 'Summer' });
    expect(plC.nameSealed).toBeUndefined();
    expect(plC.trackIds).toEqual([onC.get('vid1111aaaa')!.id, remoteTrackId('dev-A', songId), onC.get('vid2222bbbb')!.id]);
    expect((await unplayableIds()).has(onC.get('vid2222bbbb')!.id)).toBe(true);
    expect(sync.state.locked).toBeUndefined();
    // C adds a song of A's (a remote row here) to another playlist; A gets its own file in it
    await db.tracks.put({ ...yt('x'), id: remoteTrackId('dev-A', songId), source: 'remote', ref: `dev-A/${songId}` });
    await db.playlists.put({ id: 'pl-2', name: 'From C', trackIds: [remoteTrackId('dev-A', songId)], source: 'local', createdAt: now, updatedAt: Date.now() });
    await sync.syncNow();
    expect(JSON.stringify(server.doc)).not.toContain('From C');

    await restore(sealedA);
    setSyncKeySource(async () => keysA);
    await sync.syncNow();
    expect((await db.playlists.get('pl-2'))).toMatchObject({ name: 'From C', trackIds: [file.id] });

    // device B, still without the key: keeps what it has, says Locked, never pushes over a sealed record
    await restore(plainB);
    setSyncKeySource(undefined);
    const sealedPl = server.doc!.playlists.find((p) => p.id === 'pl-1')!.nameSealed;
    const v1Row = server.rows.get('track\u0000youtube:vid1111aaaa')!;
    await sync.syncNow();
    expect(sync.state.status).toBe('idle');
    expect(sync.state.locked).toBeGreaterThan(0);
    const onB = await tracksByRef();
    expect(onB.get('vid1111aaaa')!.title).toBe('Song vid1111aaaa');
    const plB = (await db.playlists.get('pl-1'))!;
    expect(plB.name).toBe('Road trip');
    expect(plB.nameSealed).toBe(sealedPl);
    expect((await db.playlists.get('pl-2'))!.name).toBe(LOCKED_PLAYLIST_NAME);
    // B renames the playlist, edits a song, adds a new song
    await db.playlists.update('pl-1', { name: 'Renamed on B', updatedAt: Date.now() + 5 });
    await db.tracks.update(onB.get('vid1111aaaa')!.id, { title: 'Changed on B', updatedAt: Date.now() + 5 });
    await db.tracks.put(yt('vid3333cccc'));
    await sync.syncNow();
    expect(JSON.stringify(server.doc)).not.toContain('Renamed on B');
    expect(server.doc!.playlists.find((p) => p.id === 'pl-1')).toMatchObject({ name: '', nameSealed: sealedPl });
    expect(server.rows.get('track\u0000youtube:vid1111aaaa')!.seq).toBe(v1Row.seq);
    expect(rowsWith(server, 'Changed on B')).toEqual([]);
    // a song new on B goes up as before (B cannot seal); a device with the key seals it at its next round
    expect(rowsWith(server, 'Song vid3333cccc')).toEqual(['track:youtube:vid3333cccc']);
    const keylessB = await snapshot();

    await restore(sealedA);
    setSyncKeySource(async () => keysA);
    await sync.syncNow();
    expect((await tracksByRef()).get('vid3333cccc')!.title).toBe('Song vid3333cccc');
    expect(rowsWith(server, 'Song vid3333cccc')).toEqual([]);
    expect(isSealed(JSON.parse(server.rows.get('track\u0000youtube:vid3333cccc')!.json!))).toBe(true);

    // B is approved later: it opens everything and keeps nothing locked
    await restore(keylessB);
    setSyncKeySource(async () => keysFor(amk, 'dev-B'));
    await sync.syncNow();
    expect(sync.state.locked).toBeUndefined();
    const plB2 = (await db.playlists.get('pl-1'))!;
    expect(plB2.name).toBe('Road trip');
    expect(plB2.nameSealed).toBeUndefined();
    expect((await db.playlists.get('pl-2'))!.name).toBe('From C');
    // the song B edited while locked is newer than the sealed copy: now that B can seal, its edit goes up (sealed)
    expect((await tracksByRef()).get('vid1111aaaa')!.title).toBe('Changed on B');
    const v1Sealed = JSON.parse(server.rows.get('track\u0000youtube:vid1111aaaa')!.json!) as Sealed;
    expect(await openData(keysA.key, 'track', 'youtube:vid1111aaaa', v1Sealed)).toMatchObject({ title: 'Changed on B' });
    expect(rowsWith(server, 'Changed on B')).toEqual([]);
  });

  it('Start over: the device that has the plain records seals them again with the new key', async () => {
    const k1 = await keysFor(newAmk(), 'dev-A');
    setSyncKeySource(async () => k1);
    const v = yt('vid4444dddd');
    await db.tracks.put(v);
    const now = Date.now();
    await db.playlists.put({ id: 'pl-9', name: 'Night', trackIds: [v.id], source: 'local', createdAt: now, updatedAt: now });
    await sync.syncNow();
    const row = () => JSON.parse(server.rows.get('track\u0000youtube:vid4444dddd')!.json!) as Sealed;
    expect(await openData(k1.key, 'track', 'youtube:vid4444dddd', row())).toBeTruthy();

    const k2 = await keysFor(newAmk(), 'dev-A');
    setSyncKeySource(async () => k2);
    await sync.syncNow();
    expect(await openData(k1.key, 'track', 'youtube:vid4444dddd', row())).toBeUndefined();
    expect(await openData<{ title: string }>(k2.key, 'track', 'youtube:vid4444dddd', row())).toMatchObject({ title: 'Song vid4444dddd' });
    const list = JSON.parse(server.rows.get('members\u0000pl-9')!.json!) as Sealed;
    expect(await openData(k2.key, 'members', 'pl-9', list)).toEqual({ keys: ['youtube:vid4444dddd'] });
    expect(await openPlaylist(k2.key, server.doc!.playlists[0]!)).toMatchObject({ name: 'Night' });
    expect((await db.playlists.get('pl-9'))!.name).toBe('Night');
  });
});
