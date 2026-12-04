import { describe, expect, it } from 'vitest';
import type { Break, Track } from '../types';
import { creditedArtists, focusPacket, focusSuggestions, focusSummary, focusWords, matchesPick, splitCredit, withPick, withoutPick, type StationFocus } from './focus';
import { focusFact, mayMentionFocus } from './focusLines';
import { albumOrder, focusOrder } from './focusOrder';

let n = 0;
function song(title: string, artist: string, album: string, extra: Partial<Track> = {}): Track {
  n++;
  return { id: extra.id ?? `t${n}`, title, artist, album, durationMs: 200_000, source: 'local', ref: `r${n}`, playCount: 0, addedAt: n, createdAt: 0, updatedAt: 0, ...extra };
}

const FM = 'Fleetwood Mac';
const rumours = [
  song('Go Your Own Way', FM, 'Rumours', { id: 'r5', trackNo: 5 }),
  song('Dreams', FM, 'Rumours', { id: 'r2', trackNo: 2 }),
  song('Second Hand News', FM, 'Rumours', { id: 'r1', trackNo: 1 }),
];
const tusk = [song('Sara', FM, 'Tusk', { id: 'k1', trackNo: 1 }), song('Tusk', FM, 'Tusk', { id: 'k2', trackNo: 2 })];
const others = [
  song('Levitating', 'Dua Lipa feat. DaBaby', 'Future Nostalgia', { id: 'd1', trackNo: 1 }),
  song('Physical', 'Dua Lipa', 'Future Nostalgia', { id: 'd2', trackNo: 2 }),
  song('Run (feat. Stevie Nicks)', 'Rosa Vale', 'Night Roads', { id: 'v1' }),
];
const all = [...rumours, ...tusk, ...others];
const ids = (ts: Track[]) => ts.map((t) => t.id);
const seq = (...xs: number[]) => {
  let i = 0;
  return () => xs[i++ % xs.length]!;
};

describe('which songs a focus plays', () => {
  it('splits feat. credits, and the parts of a shared credit', () => {
    expect(splitCredit('Dua Lipa feat. DaBaby')).toEqual({ main: 'Dua Lipa', featured: ['DaBaby'] });
    expect(splitCredit('Rosa Vale (ft. Ana & Bo)').featured).toEqual(['Ana & Bo', 'Ana', 'Bo']);
    expect(creditedArtists(others[2]!)).toContain('Stevie Nicks');
  });

  it('an artist: the track artist, the part before feat., featured artists and the album artist', () => {
    const p = { kind: 'artist', name: 'dua lipa' } as const;
    expect(all.filter((t) => matchesPick(t, p)).map((t) => t.id)).toEqual(['d1', 'd2']);
    expect(all.filter((t) => matchesPick(t, { kind: 'artist', name: 'DaBaby' })).map((t) => t.id)).toEqual(['d1']);
    expect(all.filter((t) => matchesPick(t, { kind: 'artist', name: 'Stevie Nicks' })).map((t) => t.id)).toEqual(['v1']);
    const comp = song('Hit', 'Someone', 'Best Of', { albumArtist: 'Sam Lee' });
    expect(matchesPick(comp, { kind: 'artist', name: 'Sam Lee' })).toBe(true);
  });

  it('an album: its name and its artist (any artist for Various artists or none)', () => {
    expect(all.filter((t) => matchesPick(t, { kind: 'album', name: 'rumours', artist: FM })).length).toBe(3);
    expect(all.filter((t) => matchesPick(t, { kind: 'album', name: 'Rumours', artist: 'Someone Else' })).length).toBe(0);
    expect(all.filter((t) => matchesPick(t, { kind: 'album', name: 'Rumours' })).length).toBe(3);
    expect(all.filter((t) => matchesPick(t, { kind: 'album', name: 'Rumours', artist: 'Various artists' })).length).toBe(3);
  });

  it('picks add once and the last one gone means everything', () => {
    let f = withPick(undefined, { kind: 'artist', name: FM });
    f = withPick(f, { kind: 'artist', name: 'fleetwood mac' });
    expect(f.picks.length).toBe(1);
    f = withPick(f, { kind: 'album', name: 'Rumours', artist: FM }, 'library');
    expect(f).toEqual({ picks: [{ kind: 'artist', name: FM }, { kind: 'album', name: 'Rumours', artist: FM }], scope: 'library' });
    expect(withoutPick(withoutPick(f, f.picks[0]!), f.picks[1]!)).toBeUndefined();
  });

  it('words for it', () => {
    const f: StationFocus = { picks: [{ kind: 'artist', name: FM }, { kind: 'album', name: 'Rumours' }], scope: 'library' };
    expect(focusWords(f)).toBe('Fleetwood Mac and the album Rumours');
    expect(focusSummary(f)).toBe('Playing only Fleetwood Mac and the album Rumours, from your library');
  });
});

describe('the search suggestions', () => {
  it('artists and albums of the station with song counts and covers, best match first', () => {
    const withArt = [...all, song('Landslide', FM, 'Fleetwood Mac', { id: 'f1', artworkId: 'art-fm' })];
    const s = focusSuggestions(withArt, 'fleet');
    expect(s.artists.map((a) => [a.pick.name, a.count])).toEqual([[FM, 6]]);
    expect(s.artists[0]!.artworkId).toBe('art-fm');
    // the album named so first, then that artist's albums
    expect(s.albums.map((a) => a.pick.name)).toEqual(['Fleetwood Mac', 'Rumours', 'Tusk']);
    const r = focusSuggestions(all, 'ru');
    expect(r.albums.map((a) => [a.pick, a.count])).toEqual([[{ kind: 'album', name: 'Rumours', artist: FM }, 3]]);
    expect(r.artists).toEqual([]);
  });

  it('a big station stays quick: its songs are indexed once, then each key only filters', () => {
    const big: Track[] = [];
    for (let i = 0; i < 20_000; i++) big.push(song(`Song ${i}`, `Artist ${i % 2500}${i % 7 === 0 ? ` feat. Artist ${(i * 3) % 2500}` : ''}`, `Album ${i % 4000}`));
    const t0 = performance.now();
    for (const q of ['', 'a', 'ar', 'art', 'artist 1', 'album 12']) focusSuggestions(big, q);
    // was about a minute (every artist recounted over every song, on each key)
    expect(performance.now() - t0).toBeLessThan(5000);
    const s = focusSuggestions(big, 'artist 12');
    expect(s.artists[0]!.pick.name).toBe('Artist 12');
    // its 8 songs plus the songs that feature it
    expect(s.artists[0]!.count).toBe(big.filter((t) => matchesPick(t, { kind: 'artist', name: 'Artist 12' })).length);
  });

  it('an album found by its artist lists only that artist\'s songs of a compilation', () => {
    const comp = [song('A', 'One', 'Summer Mix', { id: 'c1', file: { name: '01.mp3', path: 'Summer Mix/01.mp3', size: 1, mime: 'audio/mpeg' } }), song('B', 'Two', 'Summer Mix', { id: 'c2', file: { name: '02.mp3', path: 'Summer Mix/02.mp3', size: 1, mime: 'audio/mpeg' } })];
    expect(focusSuggestions(comp, '').albums.map((a) => [a.pick, a.count])).toEqual([[{ kind: 'album', name: 'Summer Mix', artist: 'Various artists' }, 2]]);
    expect(focusSuggestions(comp, 'two').albums.map((a) => [a.pick, a.count])).toEqual([[{ kind: 'album', name: 'Summer Mix', artist: 'Two' }, 1]]);
  });

  it('lists featured artists on their own; no query = the biggest first', () => {
    const s = focusSuggestions(all, '');
    expect(s.artists.map((a) => a.pick.name)).toEqual([FM, 'Dua Lipa', 'DaBaby', 'Rosa Vale', 'Stevie Nicks']);
    expect(s.albums[0]!.pick.name).toBe('Rumours');
  });
});

describe('the order a focus plays in', () => {
  it('an album in album order (disc, track, else the order added), repeating until cleared', () => {
    const f: StationFocus = { picks: [{ kind: 'album', name: 'Rumours', artist: FM }], scope: 'station' };
    expect(ids(focusOrder(all, f, true, { minCount: 7 }))).toEqual(['r1', 'r2', 'r5', 'r1', 'r2', 'r5', 'r1']);
    const loose = [song('B', 'X', 'Y', { addedAt: 2 }), song('A', 'X', 'Y', { addedAt: 1 }), song('C', 'X', 'Y', { discNo: 2, trackNo: 1 })];
    expect([...loose].sort(albumOrder).map((t) => t.title)).toEqual(['A', 'B', 'C']);
  });

  it('an artist shuffles per the station (a new order each time round), else the station order', () => {
    const f: StationFocus = { picks: [{ kind: 'artist', name: 'Dua Lipa' }], scope: 'station' };
    expect(ids(focusOrder(all, f, false, { minCount: 4 }))).toEqual(['d1', 'd2', 'd1', 'd2']);
    const shuffledRun = ids(focusOrder(rumours, { picks: [{ kind: 'artist', name: FM }], scope: 'station' }, true, { minCount: 9, rand: seq(0.1, 0.9, 0.5, 0.3) }));
    expect(new Set(shuffledRun.slice(0, 3)).size).toBe(3);
    for (let i = 1; i < shuffledRun.length; i++) expect(shuffledRun[i]).not.toBe(shuffledRun[i - 1]);
  });

  it('mixed picks take turns in the order picked; each album keeps its order; artists are one pool', () => {
    const f: StationFocus = { picks: [{ kind: 'album', name: 'Rumours', artist: FM }, { kind: 'artist', name: 'Dua Lipa' }, { kind: 'album', name: 'Tusk' }], scope: 'station' };
    expect(ids(focusOrder(all, f, false, { minCount: 9 }))).toEqual(['r1', 'd1', 'k1', 'r2', 'd2', 'k2', 'r5', 'd1', 'k1']);
    // a song in an album pick plays as part of the album, never twice
    const both: StationFocus = { picks: [{ kind: 'artist', name: FM }, { kind: 'album', name: 'Rumours' }], scope: 'station' };
    expect(ids(focusOrder(all, both, false, { minCount: 6 }))).toEqual(['k1', 'r1', 'k2', 'r2', 'k1', 'r5']);
  });

  it('goes on after the song on now (an album continues where it is)', () => {
    const f: StationFocus = { picks: [{ kind: 'album', name: 'Rumours' }, { kind: 'artist', name: 'Dua Lipa' }], scope: 'station' };
    expect(ids(focusOrder(all, f, false, { minCount: 6, after: 'r2' }))).toEqual(['d1', 'r5', 'd2', 'r1', 'd1', 'r2']);
    // the song on now is not played again at the end of the first time round
    const album: StationFocus = { picks: [{ kind: 'album', name: 'Rumours' }], scope: 'station' };
    expect(ids(focusOrder(all, album, true, { minCount: 6, after: 'r1' }))).toEqual(['r2', 'r5', 'r1', 'r2', 'r5', 'r1']);
    expect(ids(focusOrder(all, album, true, { minCount: 4, after: 'r5' }))).toEqual(['r1', 'r2', 'r5', 'r1']);
    const artist = focusOrder(rumours, { picks: [{ kind: 'artist', name: FM }], scope: 'station' }, true, { minCount: 2, after: 'r2', rand: seq(0.2, 0.7) });
    expect(ids(artist)).not.toContain('r2');
  });

  it('nothing matching = nothing', () => {
    expect(focusOrder(all, { picks: [{ kind: 'artist', name: 'Nobody' }], scope: 'station' }, true)).toEqual([]);
  });
});

describe("the hosts' context line", () => {
  const brk = (at: number, text: string) => ({ at, lines: [{ hostId: 'h', text }] }) as unknown as Break;
  const focus = focusPacket({ picks: [{ kind: 'album', name: 'Rumours', artist: FM }], scope: 'station' }, 1000);

  it('says what plays and that the listener asked; may mention it when just set', () => {
    const line = focusFact({ focus, recentBreaks: [brk(500, 'Rumours is a classic.')] });
    expect(line).toMatch(/^PLAYING ONLY the album Rumours: the listener asked for it/);
    expect(line).toMatch(/You may mention it once/);
  });

  it('not every break: once a recent break named it, not again until none of the last three did', () => {
    expect(mayMentionFocus({ focus, recentBreaks: [brk(2000, 'More from Rumours after this.')] })).toBe(false);
    expect(focusFact({ focus, recentBreaks: [brk(2000, 'More from Rumours.')] })).toMatch(/No need to bring it up/);
    expect(mayMentionFocus({ focus, recentBreaks: [brk(4000, 'Hi'), brk(3000, 'Hello'), brk(2000, 'Hey')] })).toBe(true);
  });

  it('the whole library, and no line without a focus', () => {
    expect(focusFact({ focus: { ...focus, scope: 'library' }, recentBreaks: [] })).toMatch(/from their whole music library/);
    expect(focusFact({ recentBreaks: [] })).toBe('');
  });
});
