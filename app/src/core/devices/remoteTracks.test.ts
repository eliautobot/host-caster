import { describe, expect, it } from 'vitest';
import { hash53 } from '../library/text';
import type { Track } from '../types';
import { catalogSongId, cleanSong, diffCatalog, parseRemoteRef, remoteRef, remoteTrackId, songToTrack } from './remoteTracks';
import type { CatalogSong } from './types';

const DEV = '0b7c3a52-6f41-4c1e-9d0a-5f3e2b1a9c88';

const song = (i: number, patch: Partial<CatalogSong> = {}): CatalogSong => ({
  id: `s${i.toString(16).padStart(14, '0')}`,
  t: `Song ${i}`,
  a: `Artist ${i % 50}`,
  al: `Album ${i % 200}`,
  ms: 180_000 + i,
  s: 4_000_000 + i,
  m: 'audio/mpeg',
  f: `${i}.mp3`,
  add: 1_700_000_000_000 + i,
  ...patch,
});

describe('remote ids and refs', () => {
  it('are deterministic and parse back', () => {
    expect(remoteTrackId(DEV, 's00ab')).toBe(`rmt-${DEV}-s00ab`);
    expect(remoteRef(DEV, 's00ab')).toBe(`${DEV}/s00ab`);
    expect(parseRemoteRef(`${DEV}/s00ab`)).toEqual({ deviceId: DEV, songId: 's00ab' });
    expect(parseRemoteRef('nope')).toBeUndefined();
    expect(parseRemoteRef(`${DEV}/`)).toBeUndefined();
    expect(parseRemoteRef(`/s1`)).toBeUndefined();
    expect(parseRemoteRef(`${DEV}/a/b`)).toBeUndefined();
  });

  it("this device's song id is 's' + hash53(source + ':' + ref)", () => {
    expect(catalogSongId({ source: 'device', ref: 'desktop:1/a.mp3' })).toBe(`s${hash53('device:desktop:1/a.mp3')}`);
    expect(catalogSongId({ source: 'local', ref: 'blob1' })).not.toBe(catalogSongId({ source: 'device', ref: 'blob1' }));
  });
});

describe('cleanSong', () => {
  it('keeps a good song and fills what is missing', () => {
    expect(cleanSong(song(1))).toEqual(song(1));
    expect(cleanSong({ id: 's1' })).toMatchObject({ id: 's1', t: 'Unknown title', a: 'Unknown artist', al: 'Unknown album', ms: 0 });
  });

  it('drops what is not a song', () => {
    expect(cleanSong(null)).toBeUndefined();
    expect(cleanSong({ t: 'x' })).toBeUndefined();
    expect(cleanSong({ id: '../../etc' })).toBeUndefined();
    expect(cleanSong({ id: 's1', art: 'bad key/../x' })?.art).toBeUndefined();
    expect(cleanSong({ id: 's1', ms: -5, y: 'x' })).toMatchObject({ ms: 0 });
  });
});

describe('diffCatalog', () => {
  it('adds, updates and removes; keeps liked, play count, added at and the cover', () => {
    const now = 2_000_000_000_000;
    const first = diffCatalog([], DEV, { songs: [song(1), song(2, { art: 'art-1' }), song(3)] }, now);
    expect(first).toMatchObject({ added: 3, updated: 0, unchanged: 0, remove: [] });
    expect(first.missingArt).toEqual({ 'art-1': [song(2).id] });
    const t1 = first.put.find((t) => t.id === remoteTrackId(DEV, song(1).id))!;
    expect(t1).toMatchObject({ source: 'remote', ref: `${DEV}/${song(1).id}`, title: 'Song 1', playCount: 0, addedAt: song(1).add, file: { name: '1.mp3', size: song(1).s, mime: 'audio/mpeg' } });

    // this device played, liked and got the cover of song 2
    const here: Track[] = first.put.map((t) =>
      t.id === remoteTrackId(DEV, song(2).id) ? { ...t, liked: true, playCount: 4, lastPlayedAt: 5, addedAt: 42, artworkId: 'rart-art-1' } : t,
    );
    const second = diffCatalog(here, DEV, { songs: [song(2, { art: 'art-1', t: 'Song 2 (Live)' }), song(3), song(4)] }, now + 1);
    expect(second).toMatchObject({ added: 1, updated: 1, unchanged: 1 });
    expect(second.remove).toEqual([remoteTrackId(DEV, song(1).id)]);
    const t2 = second.put.find((t) => t.id === remoteTrackId(DEV, song(2).id))!;
    expect(t2).toMatchObject({ title: 'Song 2 (Live)', liked: true, playCount: 4, lastPlayedAt: 5, addedAt: 42, artworkId: 'rart-art-1' });
    expect(second.missingArt).toEqual({});

    // a new cover key: the old cover goes, the new one is fetched
    const third = diffCatalog([t2], DEV, { songs: [song(2, { art: 'art-2', t: 'Song 2 (Live)' })] }, now + 2);
    expect(third.put[0]!.artworkId).toBeUndefined();
    expect(third.missingArt).toEqual({ 'art-2': [song(2).id] });
  });

  it('uses covers already stored here and ignores duplicate ids', () => {
    const d = diffCatalog([], DEV, { songs: [song(1, { art: 'art-9' }), song(1, { t: 'dup' })] }, 1, new Set(['rart-art-9']));
    expect(d.put).toHaveLength(1);
    expect(d.put[0]).toMatchObject({ title: 'Song 1', artworkId: 'rart-art-9' });
    expect(d.missingArt).toEqual({});
  });

  it('leaves unchanged songs alone', () => {
    const now = 5;
    const first = diffCatalog([], DEV, { songs: [song(1), song(2)] }, now);
    const again = diffCatalog(first.put, DEV, { songs: [song(2), song(1)] }, now + 10);
    expect(again).toMatchObject({ put: [], remove: [], added: 0, updated: 0, unchanged: 2 });
  });

  it('handles a 20,000-song catalog in well under a few seconds', () => {
    const songs = Array.from({ length: 20_000 }, (_, i) => song(i, i % 3 ? {} : { art: `art-${i % 700}` }));
    let t0 = performance.now();
    const first = diffCatalog([], DEV, { songs }, 1);
    const addMs = performance.now() - t0;
    expect(first.added).toBe(20_000);
    const changed = songs.map((s, i) => (i % 10 === 0 ? { ...s, t: `${s.t}!` } : s)).slice(0, 19_000);
    t0 = performance.now();
    const second = diffCatalog(first.put, DEV, { songs: changed }, 2);
    const diffMs = performance.now() - t0;
    expect(second).toMatchObject({ added: 0, updated: 1_900, unchanged: 17_100 });
    expect(second.remove).toHaveLength(1_000);
    expect(addMs + diffMs).toBeLessThan(3000);
  });

  it('songToTrack keeps this device fields only when there is a previous track', () => {
    const t = songToTrack(DEV, song(7), 99);
    expect(t).toMatchObject({ playCount: 0, createdAt: 99, updatedAt: 99 });
    expect(t.liked).toBeUndefined();
  });
});
