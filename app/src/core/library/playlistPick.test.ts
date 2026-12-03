import { beforeEach, describe, expect, it } from 'vitest';
import { db, initDb } from '../db';
import type { Playlist, Track } from '../types';
import {
  PICK_SEARCH_FROM,
  addSongsToPlaylist,
  createPlaylistWith,
  pickAction,
  pickList,
  pickState,
  playlistLockedReason,
  removeSongsFromPlaylist,
  restoreToPlaylist,
} from './playlistPick';

const now = Date.now();
const track = (id: string, over: Partial<Track> = {}): Track => ({
  id,
  title: `Song ${id}`,
  artist: 'Artist',
  album: 'Album',
  durationMs: 180_000,
  source: 'server',
  ref: `srv-${id}`,
  playCount: 0,
  addedAt: now,
  createdAt: now,
  updatedAt: now,
  ...over,
});
const playlist = (id: string, name: string, trackIds: string[], over: Partial<Playlist> = {}): Playlist => ({
  id,
  name,
  trackIds,
  source: 'local',
  createdAt: now,
  updatedAt: now,
  ...over,
});
const ids = async (id: string) => (await db.playlists.get(id))!.trackIds;

describe('pickState', () => {
  it('checks a playlist that has the song, leaves the others empty', () => {
    expect(pickState(['a', 'b'], ['a'])).toBe('in');
    expect(pickState(['b'], ['a'])).toBe('out');
    expect(pickState([], ['a'])).toBe('out');
  });

  it('several songs: in when all are there, some (a dash) when only some are', () => {
    expect(pickState(['a', 'b', 'c'], ['a', 'b'])).toBe('in');
    expect(pickState(['a', 'c'], ['a', 'b'])).toBe('some');
    expect(pickState(['c'], ['a', 'b'])).toBe('out');
    // the same song twice in the selection counts once
    expect(pickState(['a'], ['a', 'a'])).toBe('in');
    expect(pickState(['a'], [])).toBe('out');
  });

  it('a tap removes when every song is in, adds otherwise (a dash fills up first)', () => {
    expect(pickAction('in')).toBe('remove');
    expect(pickAction('some')).toBe('add');
    expect(pickAction('out')).toBe('add');
  });
});

describe('pickList', () => {
  const lists = [
    playlist('p1', 'Road trip', ['a']),
    playlist('p2', 'Évening', ['b']),
    playlist('p3', 'chill', []),
    playlist('sp', 'Discover Weekly', ['a'], { source: 'spotify', remoteKey: 'spotify:dw' }),
    playlist('yt', 'Liked videos', [], { source: 'youtube', remoteKey: 'youtube:LL' }),
    playlist('ss', 'Server mix', [], { source: 'subsonic' }),
    playlist('lk', 'Locked playlist', ['a'], { nameSealed: 'sealed' }),
    playlist('m3', 'Imported', ['a'], { source: 'm3u' }),
  ];

  it('playlists of this device (and imported files) can be changed, in name order, each with its state', () => {
    const l = pickList(lists, ['a']);
    expect(l.rows.map((r) => [r.playlist.id, r.state])).toEqual([
      ['p3', 'out'],
      ['p2', 'out'],
      ['m3', 'in'],
      ['p1', 'in'],
    ]);
    expect(l.rows.every((r) => !r.lockedReason)).toBe(true);
  });

  it('playlists that follow Spotify, YouTube or a music server, and locked ones, are shown apart with the reason', () => {
    const l = pickList(lists, ['a']);
    expect(l.locked.map((r) => [r.playlist.id, r.state, r.lockedReason])).toEqual([
      ['sp', 'in', 'Follows Spotify, change it there'],
      ['yt', 'out', 'Follows YouTube, change it there'],
      ['lk', 'in', 'Locked on this device'],
      ['ss', 'out', 'Follows your music server'],
    ]);
    expect(playlistLockedReason({ source: 'local' })).toBeUndefined();
    expect(playlistLockedReason({ source: 'm3u' })).toBeUndefined();
  });

  it('search finds by name with accents and case ignored; the search field shows from enough playlists', () => {
    expect(pickList(lists, ['a'], 'EVEN').rows.map((r) => r.playlist.id)).toEqual(['p2']);
    expect(pickList(lists, ['a'], 'weekly').locked.map((r) => r.playlist.id)).toEqual(['sp']);
    expect(pickList(lists, ['a'], 'nothing like it').rows).toEqual([]);
    expect(pickList(lists, ['a']).searchable).toBe(lists.length >= PICK_SEARCH_FROM);
    expect(pickList(lists.slice(0, 3), ['a']).searchable).toBe(false);
  });

  it('playlists made in the picker come first, newest first', () => {
    expect(pickList(lists, ['a'], '', ['p1', 'p3']).rows.map((r) => r.playlist.id)).toEqual(['p1', 'p3', 'p2', 'm3']);
  });
});

describe('toggling songs in a playlist', () => {
  beforeEach(async () => {
    await db.delete();
    await initDb();
    await db.tracks.bulkPut([track('a'), track('b'), track('c')]);
    await db.playlists.bulkPut([
      playlist('p1', 'Road trip', ['c', 'a', 'b', 'a']),
      playlist('p2', 'Chill', ['c']),
      playlist('sp', 'Discover Weekly', ['c'], { source: 'spotify', remoteKey: 'spotify:dw' }),
    ]);
  });

  it('adds the song at the end, once', async () => {
    expect(await addSongsToPlaylist('p2', [track('a')])).toEqual({ added: 1 });
    expect(await ids('p2')).toEqual(['c', 'a']);
    expect(await addSongsToPlaylist('p2', [track('a')])).toEqual({ added: 0 });
    expect(await ids('p2')).toEqual(['c', 'a']);
  });

  it('a dash fills up: only the missing songs are added', async () => {
    expect(pickState(await ids('p2'), ['a', 'b', 'c'])).toBe('some');
    expect(await addSongsToPlaylist('p2', [track('a'), track('b'), track('c')])).toEqual({ added: 2 });
    expect(await ids('p2')).toEqual(['c', 'a', 'b']);
    expect(pickState(await ids('p2'), ['a', 'b', 'c'])).toBe('in');
  });

  it('removes the song everywhere it is in the playlist, and undo puts it back in its places', async () => {
    const removed = await removeSongsFromPlaylist('p1', ['a']);
    expect(await ids('p1')).toEqual(['c', 'b']);
    expect(pickState(await ids('p1'), ['a'])).toBe('out');
    await restoreToPlaylist(removed);
    expect(await ids('p1')).toEqual(['c', 'a', 'b', 'a']);
  });

  it('undo after the song was added again keeps it once', async () => {
    const removed = await removeSongsFromPlaylist('p1', ['b']);
    await addSongsToPlaylist('p1', [track('b')]);
    await restoreToPlaylist(removed);
    expect(await ids('p1')).toEqual(['c', 'a', 'a', 'b']);
  });

  it('a song the player plays that is not in the library yet is saved with it', async () => {
    const fromList = track('srv-new', { title: 'From the server list' });
    await addSongsToPlaylist('p2', [fromList]);
    expect(await ids('p2')).toEqual(['c', 'srv-new']);
    expect((await db.tracks.get('srv-new'))?.title).toBe('From the server list');
  });

  it('a song from another device keeps its id (it syncs as that device\'s song)', async () => {
    const remote = track('rmt-dev1-s42', { source: 'remote', ref: 'dev1/s42' });
    await addSongsToPlaylist('p2', [remote]);
    expect(await ids('p2')).toEqual(['c', 'rmt-dev1-s42']);
  });

  it('a playlist that follows another app is not changed', async () => {
    await expect(addSongsToPlaylist('sp', [track('a')])).rejects.toThrow(/Follows Spotify/);
    await expect(removeSongsFromPlaylist('sp', ['c'])).rejects.toThrow(/Follows Spotify/);
    expect(await ids('sp')).toEqual(['c']);
  });

  it('New playlist is made with the songs in it (checked in the picker)', async () => {
    const p = await createPlaylistWith('  Sorting  ', [track('a'), track('b'), track('a')]);
    expect(p.name).toBe('Sorting');
    expect(p.source).toBe('local');
    expect(await ids(p.id)).toEqual(['a', 'b']);
    const l = pickList(await db.playlists.toArray(), ['a', 'b'], '', [p.id]);
    expect([l.rows[0]!.playlist.id, l.rows[0]!.state]).toEqual([p.id, 'in']);
    expect((await createPlaylistWith('', [track('c')])).name).toBe('New playlist');
  });
});
