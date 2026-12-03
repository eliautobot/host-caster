// Requests that set, end or offer a station focus (focusTake.ts), and the hosts' answers: the scripted path (no AI
// brain) of a chat, a call-in break, and the FACTS an AI host gets.
import { beforeEach, describe, expect, it } from 'vitest';
import { hostsBrain } from '../call/brain';
import { db } from '../db';
import type { Station, Track } from '../types';
import { writeBuiltinBreak } from './builtin';
import { hosts, NOW, packet, seeded, station as fixtureStation } from './fixtures';
import { focusTurnFact, focusTurnLine, type FocusTurn } from './focusLines';
import { currentOffer, getFocus, resetFocusOffer, setFocus } from './focusStore';
import { answerFocusOffer, takeFocusTurn } from './focusTake';
import { planBreak } from './planner';
import { factsSheet } from './prompt';

let n = 0;
function song(title: string, artist: string, album: string, extra: Partial<Track> = {}): Track {
  n++;
  return { id: `f${n}`, title, artist, album, durationMs: 200_000, source: 'local', ref: `r${n}`, playCount: 0, addedAt: 1000 - n, createdAt: 0, updatedAt: 0, ...extra };
}
const FM = 'Fleetwood Mac';
const songs = [
  song('Second Hand News', FM, 'Rumours', { trackNo: 1, liked: true }),
  song('Dreams', FM, 'Rumours', { trackNo: 2, liked: true }),
  song('Physical', 'Dua Lipa', 'Future Nostalgia', { liked: true }),
  song('Sara', FM, 'Tusk', { trackNo: 1 }),
  song('Night Roads', 'Rosa Vale', 'Night Roads'),
  song('Far Away', 'Ghost Band', 'Echoes', { source: 'remote', ref: 'devZ/s1' }),
];
const liked = { ...fixtureStation(), id: 'st-focus', sources: [{ kind: 'liked' }], shuffle: false } as Station;
const offline = () => false;
const take = (said: string, opts: Parameters<typeof takeFocusTurn>[2] = {}) => takeFocusTurn(said, liked, { available: offline, ...opts });

beforeEach(async () => {
  await db.tracks.clear();
  await db.kv.clear();
  await db.tracks.bulkPut(songs);
  resetFocusOffer();
});

describe('requests that set or end a focus', () => {
  it('an album, an artist, added or replacing; a single song stays a song request', async () => {
    expect(await take('play the Rumours album')).toMatchObject({ did: 'set', pick: { kind: 'album', name: 'Rumours' }, count: 2, added: false });
    expect(await take('also play some Dua Lipa')).toMatchObject({ did: 'set', added: true, focus: { picks: [{ name: 'Rumours' }, { name: 'Dua Lipa' }] } });
    expect(await take('only Fleetwood Mac')).toMatchObject({ did: 'set', pick: { kind: 'artist', name: FM }, count: 2, focus: { picks: [{ name: FM }], scope: 'station' } });
    expect(await take('play Dreams')).toBeUndefined();
    expect((await getFocus('st-focus'))?.picks).toEqual([{ kind: 'artist', name: FM }]);
  });

  it('everything again clears it; asked again, it already plays everything', async () => {
    await setFocus('st-focus', { picks: [{ kind: 'album', name: 'Rumours' }], scope: 'station' });
    expect(await take('back to the whole station')).toMatchObject({ did: 'cleared', was: { picks: [{ name: 'Rumours' }] } });
    expect(await getFocus('st-focus')).toBeUndefined();
    expect(await take('play everything again')).toEqual({ did: 'everything', from: 'listener' });
  });

  it("an AI app's request_song needs no 'play'", async () => {
    const app = await take('the album Rumours', { from: 'app', intent: true });
    expect(app).toMatchObject({ did: 'set', from: 'app', pick: { name: 'Rumours' } });
    expect(focusTurnLine(app!)).toBe('Rumours it is, on repeat until you say otherwise.');
    expect(await take('Dreams', { from: 'app', intent: true })).toBeUndefined();
  });

  it('streams and any-music-app stations: nothing here (today\'s behaviour)', async () => {
    const stream = { ...liked, sources: [{ kind: 'stream', ref: 'x' }] } as Station;
    expect(await takeFocusTurn('play the Rumours album', stream)).toBeUndefined();
  });
});

describe('not on this station: the whole library is offered', () => {
  it('a yes on the next turn sets it from the library', async () => {
    const t = await take('play some Rosa Vale');
    expect(t).toMatchObject({ did: 'offered', pick: { kind: 'artist', name: 'Rosa Vale' }, count: 1 });
    expect(await getFocus('st-focus')).toBeUndefined();
    expect(focusTurnLine(t!)).toBe("Rosa Vale isn't on this station, but it's in your library. Want me to play it from your whole library?");
    expect(await take('yes please')).toMatchObject({ did: 'accepted', focus: { picks: [{ name: 'Rosa Vale' }], scope: 'library' } });
    expect(await getFocus('st-focus')).toEqual({ picks: [{ kind: 'artist', name: 'Rosa Vale' }], scope: 'library' });
  });

  it('a no, or anything else, lets it go', async () => {
    await take('play the album Tusk');
    expect(await take('no thanks')).toMatchObject({ did: 'declined', pick: { name: 'Tusk' } });
    await take('play the album Tusk');
    expect(await take("what's the weather?")).toBeUndefined();
    expect(currentOffer()).toBeUndefined();
    expect(await getFocus('st-focus')).toBeUndefined();
  });

  it("the chat's buttons answer it once", async () => {
    const t = (await take('play the album Tusk')) as Extract<FocusTurn, { did: 'offered' }>;
    expect(await answerFocusOffer(t.offerId, true)).toMatchObject({ did: 'accepted', pick: { name: 'Tusk' } });
    expect(await answerFocusOffer(t.offerId, true)).toBeUndefined();
  });

  it('not in the music at all, or only on a device that is offline', async () => {
    expect(await take('play the album Nowhere Land')).toEqual({ did: 'missing', query: 'nowhere land', hint: 'album', from: 'listener' });
    expect(focusTurnLine({ did: 'missing', query: 'nowhere land', hint: 'album', from: 'listener' })).toBe('I looked for the album nowhere land, but it is not in your music, sorry.');
    expect(await take('play Nobody Knows')).toBeUndefined();
    expect(await take('play some Ghost Band')).toMatchObject({ did: 'offline', query: 'Ghost Band', device: 'Your other device' });
  });
});

describe("the hosts' answer", () => {
  it('a chat without an AI brain: the scripted line, the offer for the buttons, the yes', async () => {
    await db.hosts.bulkPut(hosts(2).map((h) => ({ ...h, brainId: null })));
    const st = { ...liked, hostIds: hosts(2).map((h) => h.id) } as Station;
    await db.stations.put(st);
    const brain = await hostsBrain(st, 'text', { focus: (said) => takeFocusTurn(said, st, { available: offline }) });
    const signal = new AbortController().signal;
    const turn = (said: string) => brain.reply(said, [], { signal, onLookup: () => undefined });
    expect((await turn('play the Rumours album')).lines[0]!.text).toBe('Rumours it is, on repeat until you say otherwise. It starts after this song.');
    const offer = await turn('play some Rosa Vale');
    expect(offer.offer).toMatchObject({ what: 'Rosa Vale' });
    expect((await turn('yes')).lines[0]!.text).toBe('You got it: Rosa Vale from your whole library, on repeat until you say otherwise.');
    expect((await turn('play everything again')).lines[0]!.text).toBe("Back to the whole station: everything's in the mix again.");
  });

  it('a call-in break says it (scripted), and an AI host gets the facts', () => {
    const focus: FocusTurn = { did: 'set', pick: { kind: 'album', name: 'Rumours', artist: FM }, focus: { picks: [{ kind: 'album', name: 'Rumours', artist: FM }], scope: 'station' }, count: 11, added: false, from: 'listener' };
    const p = { ...packet(), songAfter: undefined };
    const plan = planBreak(fixtureStation(), p, [], { now: NOW, kind: 'callin', callIn: 'play the Rumours album', focus, rand: seeded(3) });
    const said = writeBuiltinBreak(fixtureStation(), hosts(2), plan, p, { rand: seeded(4), now: NOW }).map((l) => l.text).join(' ');
    expect(said).toContain('Rumours it is, on repeat until you say otherwise.');
    const facts = factsSheet(plan, p, fixtureStation());
    expect(facts).toContain('PLAYING ONLY, just set because the listener asked: the album Rumours (11 songs).');
    const app = focusTurnFact({ did: 'offered', pick: { kind: 'artist', name: FM }, count: 40, offerId: 'o', from: 'app' });
    expect(app).toContain("NOT ON THIS STATION: the listener's AI assistant asked for Fleetwood Mac");
    expect(focusTurnLine({ did: 'offered', pick: { kind: 'artist', name: FM }, count: 40, offerId: 'o', from: 'app' })).toContain('Say yes on a call or in Message the hosts');
  });
});
