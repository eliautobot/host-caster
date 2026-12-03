// A request about the music that is not one song (focusAsk.ts): only an artist or album, everything again, or the
// listener's answer to the hosts' offer of the whole library. Done here before anyone answers (calls, Message the
// hosts, call-ins, AI apps' request_song), so the hosts confirm what really happened (focusLines.ts). One song is
// today's song request (requests.ts): undefined here, and the caller goes on as before.
import { classifyAnswer } from '../actions/engine';
import { listTracks } from '../db';
import { remoteAvailable, remoteDeviceName } from '../devices/remoteInfo';
import type { Station } from '../types';
import { canFocus, matchesPick, withPick } from './focus';
import { parseMusicAsk, resolveAsk } from './focusAsk';
import type { FocusTurn } from './focusLines';
import { acceptOffer, clearFocus, currentOffer, declineOffer, getFocus, makeOffer, setFocus } from './focusStore';
import { preferLocalCopies, stationQueue } from './queue';

export interface FocusTakeOptions {
  /** an AI app's request_song (no answer can follow), else the listener's own words */
  from?: 'listener' | 'app';
  /** the words are a request already (request_song): no "play" needed */
  intent?: boolean;
  /** device availability (tests) */
  available?: (ref: string) => boolean;
}

/**
 * Does what the words ask of the station's focus (streams and any-music-app stations have none: undefined). A waiting
 * offer of the whole library is answered by the listener's next words: yes sets it, no ends it, anything else lets it go.
 */
export async function takeFocusTurn(said: string, station: Station | undefined, opts: FocusTakeOptions = {}): Promise<FocusTurn | undefined> {
  const from = opts.from ?? 'listener';
  const available = opts.available ?? remoteAvailable;
  if (!station || !canFocus(station)) return undefined;
  const offer = from === 'listener' ? currentOffer() : undefined;
  if (offer) {
    const answer = offer.stationId === station.id ? classifyAnswer(said) : 'other';
    if (answer === 'yes') {
      const r = await acceptOffer(offer.id);
      if (r) return { did: 'accepted', pick: r.offer.pick, focus: r.focus, from };
    } else if (answer === 'no') {
      declineOffer(offer.id);
      return { did: 'declined', pick: offer.pick, from };
    } else declineOffer(offer.id, 'gone');
  }
  const ask = parseMusicAsk(said, { intent: opts.intent });
  if (!ask) return undefined;
  if (ask.kind === 'clear') {
    const was = await getFocus(station.id);
    if (!was) return { did: 'everything', from };
    await clearFocus(station.id);
    return { did: 'cleared', was, from };
  }
  // the station's own songs first (as it plays them: this device's copies, devices that are online)
  const own = (await stationQueue(station, Math.random, null).catch(() => undefined))?.tracks ?? [];
  const here = resolveAsk(ask, own);
  if (here?.kind === 'song') return undefined;
  if (here) {
    const prev = await getFocus(station.id);
    const focus = ask.add && prev ? withPick(prev, here.pick) : { picks: [here.pick], scope: 'station' as const };
    await setFocus(station.id, focus);
    return { did: 'set', pick: here.pick, focus, count: here.count, added: Boolean(ask.add && prev), from };
  }
  // then the whole library: the hosts offer it
  const all = await listTracks();
  const lib = preferLocalCopies(all.filter((t) => t.source !== 'stream'), all, available);
  const there = resolveAsk(ask, lib);
  if (there?.kind === 'song') return undefined;
  if (there) {
    const o = makeOffer(station.id, there.pick, ask.add);
    return { did: 'offered', pick: there.pick, count: there.count, offerId: o.id, from };
  }
  // only on a device that is offline: never promised, the answer says where it is
  const away = all.filter((t) => t.source === 'remote' && !available(t.ref));
  const off = resolveAsk(ask, away);
  if (off?.kind === 'song') return undefined;
  if (off) {
    const t = away.find((x) => matchesPick(x, off.pick));
    return { did: 'offline', query: off.pick.name, device: remoteDeviceName(t?.ref ?? ''), from };
  }
  // nothing by that name: an artist or album ask says so; anything else goes on as a song request (its not-found words)
  return ask.hint || ask.only ? { did: 'missing', query: ask.query, ...(ask.hint ? { hint: ask.hint } : {}), from } : undefined;
}

/** The chat's Yes/No buttons under the hosts' offer: undefined when it is no longer waiting (answered, ended). */
export async function answerFocusOffer(id: string, yes: boolean): Promise<FocusTurn | undefined> {
  if (yes) {
    const r = await acceptOffer(id);
    return r && { did: 'accepted', pick: r.offer.pick, focus: r.focus, from: 'listener' };
  }
  const o = declineOffer(id);
  return o && { did: 'declined', pick: o.pick, from: 'listener' };
}
