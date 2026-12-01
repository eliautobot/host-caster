// Song requests, play_song and music_search with Your devices: this device's copy plays, a song on a device that is
// offline is never promised (the answer says where it is), each song is one music_search result with where/available.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '../types';

const lib = vi.hoisted(() => ({ tracks: [] as Track[], queued: [] as Track[][] }));
vi.mock('../db', async (orig) => ({ ...(await orig<typeof import('../db')>()), listTracks: async () => lib.tracks }));
vi.mock('../db/library', async (orig) => ({ ...(await orig<typeof import('../db/library')>()), listTracks: async () => lib.tracks }));
vi.mock('../player', () => ({
  player: {
    state: { queue: [] as Track[] },
    playNext: async (t: Track[]) => void lib.queued.push(t),
  },
}));

const { pickRequest, queueRequest, queueTrack, offlineAnswer } = await import('./requests');
const { setRemoteLookup } = await import('../devices/remoteInfo');
const { musicSearchEntry, musicSearchPool, searchSongs, lookupTools } = await import('../agent/kit/sources/lookups');
const { appTools } = await import('../agent/kit/sources/app');

let n = 0;
function track(source: Track['source'], title: string, extra: Partial<Track> = {}): Track {
  n++;
  return { id: extra.id ?? `${source}-${n}`, title, artist: 'Queen', album: 'A Night at the Opera', durationMs: 355_000, source, ref: source === 'remote' ? `devPC/s${n}` : `ref-${n}`, playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0, ...extra };
}

const online = new Set<string>();
beforeEach(() => {
  online.clear();
  lib.queued = [];
  setRemoteLookup({ name: (id) => ({ devPC: "Sam's PC", devLaptop: 'the laptop' })[id], available: (id) => online.has(id) });
});

describe('song requests and Your devices', () => {
  it("prefers this device's copy over the same song on another device (even one never played here)", async () => {
    const mine = track('device', 'Bohemian Rhapsody', { playCount: 9 });
    const theirs = track('remote', 'Bohemian Rhapsody', { ref: 'devPC/s1' });
    online.add('devPC');
    for (let i = 0; i < 20; i++) expect(pickRequest('bohemian rhapsody', [theirs, mine]).track).toBe(mine);
    lib.tracks = [theirs, mine];
    expect((await queueRequest('bohemian rhapsody by queen')).found?.id).toBe(mine.id);
    expect(lib.queued.at(-1)?.[0]?.id).toBe(mine.id);
  });

  it('never promises a song of a device that is offline: says where it is', async () => {
    const theirs = track('remote', 'Bohemian Rhapsody', { ref: 'devPC/s1' });
    const other = track('local', 'Killer Queen');
    lib.tracks = [theirs, other];
    // the title matches only the offline one: another Queen song (artist only) is not a stand-in
    const r = await queueRequest('bohemian rhapsody by queen');
    expect(r).toEqual({ query: 'bohemian rhapsody by queen', offline: "Sam's PC" });
    expect(lib.queued).toEqual([]);
    expect(offlineAnswer(r.offline!)).toBe("That one is on Sam's PC, which is offline right now.");
    // its device is back: it plays
    online.add('devPC');
    expect((await queueRequest('bohemian rhapsody by queen')).found?.id).toBe(theirs.id);
  });

  it('a copy on another device that is online plays instead of the offline one', async () => {
    const pc = track('remote', 'Bohemian Rhapsody', { ref: 'devPC/s1' });
    const lap = track('remote', 'Bohemian Rhapsody', { ref: 'devLaptop/s3' });
    online.add('devLaptop');
    lib.tracks = [pc, lap];
    expect((await queueRequest('bohemian rhapsody')).found?.id).toBe(lap.id);
    // play_song with the offline copy's id (from an old search): the online copy plays
    expect((await queueTrack(pc.id, '')).found?.id).toBe(lap.id);
  });

  it("play_song by id: this device's copy plays; only on an offline device: nothing queued, a plain answer", async () => {
    const mine = track('local', 'Bohemian Rhapsody');
    const theirs = track('remote', 'Bohemian Rhapsody', { ref: 'devPC/s1' });
    const away = track('remote', 'Love of My Life', { ref: 'devPC/s2', durationMs: 219_000 });
    lib.tracks = [mine, theirs, away];
    expect((await queueTrack(theirs.id, '')).found?.id).toBe(mine.id);
    expect(await queueTrack(away.id, '')).toEqual({ query: 'Love of My Life', offline: "Sam's PC" });

    const tool = appTools().find((t) => t.name === 'play_song')!;
    const env = { turn: 'call', music: { canQueue: () => true, queue: (q: string, id?: string) => queueTrack(id, q) } };
    const run = { env } as unknown as Parameters<typeof tool.run>[1];
    const res = await tool.run({ track_id: away.id }, run);
    expect(res.ok).toBe(false);
    expect(res.content).toEqual({ error: "That one is on Sam's PC, which is offline right now." });
    const ok = await tool.run({ track_id: theirs.id }, run);
    expect(ok.ok).toBe(true);
    expect(lib.queued.at(-1)?.[0]?.id).toBe(mine.id);
  });
});

describe('music_search and Your devices', () => {
  it('one entry per song, with where it is and whether it can play now', async () => {
    const mine = track('device', 'Bohemian Rhapsody');
    const theirs = track('remote', 'Bohemian Rhapsody', { ref: 'devPC/s1' });
    const away = track('remote', 'Love of My Life', { ref: 'devPC/s2', durationMs: 219_000 });
    const lap = track('remote', 'Love of My Life', { ref: 'devLaptop/s9', durationMs: 219_000 });
    online.add('devLaptop');
    const pool = musicSearchPool([mine, theirs, away, lap]);
    expect(pool.map((t) => t.id).sort()).toEqual([mine.id, lap.id].sort());
    expect(musicSearchEntry(mine)).toMatchObject({ track_id: mine.id, where: 'here', available: true });
    expect(musicSearchEntry(lap)).toMatchObject({ where: 'the laptop', available: true });
    expect(musicSearchEntry(away)).toMatchObject({ where: "Sam's PC", available: false });

    lib.tracks = [mine, theirs, away];
    const tool = lookupTools().find((t) => t.name === 'music_search')!;
    const res = await tool.run({ query: 'queen' }, {} as Parameters<typeof tool.run>[1]);
    const songs = (res.content as { songs: { track_id: string; where: string; available: boolean }[] }).songs;
    expect(songs.map((s) => [s.track_id, s.where, s.available]).sort()).toEqual(
      [
        [mine.id, 'here', true],
        [away.id, "Sam's PC", false],
      ].sort(),
    );
    expect(searchSongs('bohemian', pool)).toHaveLength(1);
  });
});
