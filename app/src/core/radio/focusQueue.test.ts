import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db';
import type { Station, Track } from '../types';
import { acceptOffer, addPick, clearFocus, currentOffer, declineOffer, getFocus, makeOffer, onFocusChange, removePick, resetFocusOffer, setFocus, type FocusChange } from './focusStore';
import { playOrder, stationQueue } from './queue';

let n = 0;
function song(title: string, artist: string, album: string, extra: Partial<Track> = {}): Track {
  n++;
  return { id: `q${n}`, title, artist, album, durationMs: 200_000, source: 'local', ref: `r${n}`, playCount: 0, addedAt: 1000 - n, createdAt: 0, updatedAt: 0, ...extra };
}

const FM = 'Fleetwood Mac';
const songs = [
  song('Second Hand News', FM, 'Rumours', { trackNo: 1, liked: true }),
  song('Dreams', FM, 'Rumours', { trackNo: 2, liked: true }),
  song('Sara', FM, 'Tusk', { trackNo: 1 }),
  song('Physical', 'Dua Lipa', 'Future Nostalgia', { liked: true }),
];
const station = (over: Partial<Station> = {}) => ({ id: 'st-liked', name: 'Liked', sources: [{ kind: 'liked' }], shuffle: false, ...over }) as unknown as Station;
const titles = (ts: Track[]) => ts.map((t) => t.title);

beforeEach(async () => {
  await db.tracks.clear();
  await db.kv.clear();
  await db.tracks.bulkPut(songs);
  resetFocusOffer();
});

describe('a station focus on this device', () => {
  it('is kept per station in kv until it is cleared, and announced', async () => {
    const seen: FocusChange[] = [];
    const off = onFocusChange((c) => seen.push(c));
    await addPick('st-a', { kind: 'artist', name: FM });
    await addPick('st-a', { kind: 'album', name: 'Rumours', artist: FM });
    expect((await getFocus('st-a'))?.picks.length).toBe(2);
    expect(await getFocus('st-b')).toBeUndefined();
    expect((await db.kv.get('station:focus:st-a'))?.value).toMatchObject({ scope: 'station' });
    await removePick('st-a', { kind: 'artist', name: FM });
    expect((await getFocus('st-a'))?.picks).toEqual([{ kind: 'album', name: 'Rumours', artist: FM }]);
    await clearFocus('st-a');
    expect(await getFocus('st-a')).toBeUndefined();
    expect(seen.map((c) => c.why)).toEqual(['set', 'set', 'set', 'cleared']);
    off();
  });

  it('two quick picks both stay', async () => {
    await Promise.all([addPick('st-q', { kind: 'album', name: 'Rumours' }), addPick('st-q', { kind: 'artist', name: 'Dua Lipa' }), removePick('st-q', { kind: 'artist', name: 'Nobody' })]);
    expect((await getFocus('st-q'))?.picks.map((p) => p.name)).toEqual(['Rumours', 'Dua Lipa']);
  });

  it('ignores a damaged record', async () => {
    await db.kv.put({ id: 'station:focus:st-x', value: { picks: [{ kind: 'genre', name: 'x' }] }, fetchedAt: 0, createdAt: 0, updatedAt: 0 });
    expect(await getFocus('st-x')).toBeUndefined();
  });
});

describe('the station queue with a focus', () => {
  it("plays only the station's own songs that match, in the focus's order", async () => {
    await setFocus('st-liked', { picks: [{ kind: 'album', name: 'Rumours', artist: FM }], scope: 'station' });
    const q = await stationQueue(station());
    expect(titles(q.tracks).sort()).toEqual(['Dreams', 'Second Hand News']);
    expect(q.focus?.picks[0]?.name).toBe('Rumours');
    expect(titles(playOrder(q, true).slice(0, 4))).toEqual(['Second Hand News', 'Dreams', 'Second Hand News', 'Dreams']);
  });

  it("the whole library's songs with scope 'library'", async () => {
    await setFocus('st-liked', { picks: [{ kind: 'album', name: 'Tusk' }], scope: 'library' });
    expect(titles((await stationQueue(station())).tracks)).toEqual(['Sara']);
  });

  it('a focus with none of its songs left plays everything and says it ended', async () => {
    await setFocus('st-liked', { picks: [{ kind: 'album', name: 'Tusk' }], scope: 'station' });
    const q = await stationQueue(station());
    expect(q.focus).toBeUndefined();
    expect(q.focusEnded?.picks[0]?.name).toBe('Tusk');
    expect(titles(q.tracks)).toEqual(['Second Hand News', 'Dreams', 'Physical']);
    expect(playOrder(q, false).length).toBe(60);
  });

  it('streams and any-music-app stations have no focus', async () => {
    await setFocus('st-liked', { picks: [{ kind: 'artist', name: FM }], scope: 'station' });
    const q = await stationQueue(station({ sources: [{ kind: 'anyapp' }] } as Partial<Station>));
    expect(q.anyApp).toBe(true);
    expect(q.focus).toBeUndefined();
    const given = await stationQueue(station(), Math.random, null);
    expect(given.focus).toBeUndefined();
    expect(given.tracks.length).toBe(3);
  });
});

describe("the hosts' offer of the whole library", () => {
  it('a yes sets the focus from the library (replacing, or added when asked to add)', async () => {
    await setFocus('st-liked', { picks: [{ kind: 'artist', name: 'Dua Lipa' }], scope: 'station' });
    const o = makeOffer('st-liked', { kind: 'album', name: 'Tusk', artist: FM }, false);
    expect(currentOffer()?.id).toBe(o.id);
    const r = await acceptOffer(o.id);
    expect(r?.focus).toEqual({ picks: [{ kind: 'album', name: 'Tusk', artist: FM }], scope: 'library' });
    expect(currentOffer()).toBeUndefined();
    makeOffer('st-liked', { kind: 'artist', name: FM }, true);
    expect((await acceptOffer())?.focus.picks.map((p) => p.name)).toEqual(['Tusk', FM]);
  });

  it('a no (or another offer, or 15 minutes) ends it', async () => {
    const o = makeOffer('st-liked', { kind: 'album', name: 'Tusk' }, false);
    expect(declineOffer('other-id')).toBeUndefined();
    expect(declineOffer(o.id)?.id).toBe(o.id);
    expect(await acceptOffer(o.id)).toBeUndefined();
    makeOffer('st-liked', { kind: 'album', name: 'Tusk' }, false, 0);
    expect(currentOffer(16 * 60_000)).toBeUndefined();
  });
});
