import { describe, expect, it } from 'vitest';
import type { Track } from '../types';
import { parseMusicAsk, resolveAsk, type MusicAsk } from './focusAsk';

let n = 0;
function song(title: string, artist: string, album: string, extra: Partial<Track> = {}): Track {
  n++;
  return { id: `a${n}`, title, artist, album, durationMs: 200_000, source: 'local', ref: `r${n}`, playCount: 0, addedAt: n, createdAt: 0, updatedAt: 0, ...extra };
}
const FM = 'Fleetwood Mac';
const tracks = [
  song('Dreams', FM, 'Rumours', { trackNo: 2 }),
  song('The Chain', FM, 'Rumours', { trackNo: 7 }),
  song('Landslide', FM, 'Fleetwood Mac', { trackNo: 3 }),
  song('Physical', 'Dua Lipa', 'Future Nostalgia'),
  song('Help!', 'The Beatles', 'Help!'),
  song('Yesterday', 'The Beatles', 'Help!'),
];
const ask = (said: string, opts?: { intent?: boolean }) => parseMusicAsk(said, opts) as Extract<MusicAsk, { kind: 'ask' }>;
const resolve = (said: string) => {
  const a = parseMusicAsk(said);
  return a?.kind === 'ask' ? resolveAsk(a, tracks) : a;
};

describe('reading a request about the music', () => {
  it('everything again', () => {
    for (const said of ['Play everything again', 'play everything', 'Can you go back to the whole station?', 'back to the whole station please', 'Everything again!', 'stop playing only Fleetwood Mac', 'go back to normal'])
      expect(parseMusicAsk(said), said).toEqual({ kind: 'clear' });
    expect(parseMusicAsk('play everything by Fleetwood Mac')).toMatchObject({ kind: 'ask', query: 'fleetwood mac', hint: 'artist' });
    expect(parseMusicAsk('how do I play everything again?')).toBeUndefined();
    expect(parseMusicAsk("how's everything going?")).toBeUndefined();
  });

  it('album words -> album; "some", "songs by", "artist", "only" -> artist', () => {
    expect(ask('play the Rumours album')).toEqual({ kind: 'ask', query: 'the rumours', named: 'the rumours album', hint: 'album', only: false, add: false });
    expect(ask('put on the record Rumours by Fleetwood Mac')).toMatchObject({ query: 'rumours by fleetwood mac', hint: 'album' });
    expect(ask('nothing but Dua Lipa please')).toMatchObject({ query: 'dua lipa', hint: 'artist', only: true });
    expect(ask('play some Fleetwood Mac')).toMatchObject({ query: 'fleetwood mac', hint: 'artist' });
    expect(ask('Could you play songs by Dua Lipa?')).toMatchObject({ query: 'dua lipa', hint: 'artist' });
    expect(ask('only Fleetwood Mac')).toMatchObject({ query: 'fleetwood mac', hint: 'artist', only: true });
    expect(ask('just play Rumours')).toEqual({ kind: 'ask', query: 'rumours', only: true, add: false });
    expect(ask('play Dreams')).toEqual({ kind: 'ask', query: 'dreams', only: false, add: false });
  });

  it('"also" adds; "only" replaces', () => {
    expect(ask('also play some Dua Lipa')).toMatchObject({ query: 'dua lipa', add: true });
    expect(ask('also play the Rumours album')).toMatchObject({ hint: 'album', add: true });
    expect(ask('only Dua Lipa')).toMatchObject({ add: false, only: true });
  });

  it('not a request: questions, moods, chat', () => {
    expect(parseMusicAsk('do you have any Fleetwood Mac?')).toBeUndefined();
    expect(parseMusicAsk('play something upbeat')).toBeUndefined();
    expect(parseMusicAsk('just checking in, how are you')).toBeUndefined();
    expect(parseMusicAsk('only if you have time, tell me about my day')).toBeUndefined();
    expect(parseMusicAsk('Rumours', { intent: true })).toMatchObject({ kind: 'ask', query: 'rumours' });
  });
});

describe('song, artist or album', () => {
  it('an exact name: title -> song, artist -> artist, album -> album', () => {
    expect(resolve('play Dreams')).toEqual({ kind: 'song' });
    expect(resolve('play Fleetwood Mac')).toMatchObject({ kind: 'pick', pick: { kind: 'artist', name: FM }, count: 3 });
    expect(resolve('play Rumours')).toMatchObject({ kind: 'pick', pick: { kind: 'album', name: 'Rumours', artist: FM }, count: 2 });
    expect(resolve('play the Beatles')).toMatchObject({ pick: { kind: 'artist', name: 'The Beatles' } });
  });

  it('the words decide first: the album named like the band, the artist after "some"', () => {
    expect(resolve('play the Fleetwood Mac album')).toMatchObject({ pick: { kind: 'album', name: FM } });
    expect(resolve('play some Fleetwood Mac')).toMatchObject({ pick: { kind: 'artist', name: FM } });
    expect(resolve('play the Help! album')).toMatchObject({ pick: { kind: 'album', name: 'Help!' } });
    // "only X": an artist, else the album when only an album has that name
    expect(resolve('only Help')).toMatchObject({ pick: { kind: 'album', name: 'Help!' } });
    expect(resolve('only the Beatles')).toMatchObject({ pick: { kind: 'artist', name: 'The Beatles' } });
  });

  it('names that hold a kind word: "Album 120", "Artist 060", "The Band" (found on the phone with a test library)', () => {
    const more = [song('Song 1', 'Artist 060', 'Album 120'), song('Song 2', 'Artist 060', 'Album 120'), song('The Weight', 'The Band', 'Music from Big Pink')];
    const res = (said: string) => {
      const a = parseMusicAsk(said);
      return a?.kind === 'ask' ? resolveAsk(a, [...tracks, ...more]) : a;
    };
    expect(res('play the Album 120 album')).toMatchObject({ pick: { kind: 'album', name: 'Album 120' }, count: 2 });
    expect(res('play the album Album 120')).toMatchObject({ pick: { kind: 'album', name: 'Album 120' } });
    expect(res('play Album 120')).toMatchObject({ pick: { kind: 'album', name: 'Album 120' } });
    expect(res('play some Artist 060')).toMatchObject({ pick: { kind: 'artist', name: 'Artist 060' }, count: 2 });
    expect(res('play The Band')).toMatchObject({ pick: { kind: 'artist', name: 'The Band' } });
    // the plain cases stay as they were
    expect(res('play the Rumours album')).toMatchObject({ pick: { kind: 'album', name: 'Rumours' } });
  });

  it('"just play X": an artist or album by that name, else the song', () => {
    expect(resolve('just play Rumours')).toMatchObject({ pick: { kind: 'album', name: 'Rumours' } });
    expect(resolve('just play Dreams')).toEqual({ kind: 'song' });
    expect(resolve('play some Dreams')).toEqual({ kind: 'song' });
  });

  it('else the best match: a title with its artist is the song, an album with its artist the album', () => {
    expect(resolve('play Dreams by Fleetwood Mac')).toEqual({ kind: 'song' });
    expect(resolve('play Rumours by Fleetwood Mac please')).toMatchObject({ pick: { kind: 'album', name: 'Rumours' } });
    expect(resolve('play the chain next')).toEqual({ kind: 'song' });
    expect(resolve('I want to hear Dua Lipa right now')).toMatchObject({ pick: { kind: 'artist', name: 'Dua Lipa' } });
    expect(resolve('play the album Dreams')).toBeUndefined();
    expect(resolve('play Nobody Knows')).toBeUndefined();
  });
});
