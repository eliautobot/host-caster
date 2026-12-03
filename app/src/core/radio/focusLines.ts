// What the hosts know and say about a station's focus (only an artist or album, focus.ts): the break context's line
// (they may mention it now and then, never every break) and their words when a request sets, ends or offers one.
import { offlineAnswer } from '../devices/remoteInfo';
import { norm } from '../library/text';
import type { ContextPacket } from '../types';
import { focusWords, type FocusPick, type StationFocus } from './focus';

/** the last breaks looked at: a focus none of them named may be mentioned again */
const RECENT_BREAKS = 3;

/** True when the hosts may bring the focus up in this break: just set (after the last break), or not named lately. */
export function mayMentionFocus(packet: Pick<ContextPacket, 'focus' | 'recentBreaks'>): boolean {
  const f = packet.focus;
  if (!f) return false;
  const last = packet.recentBreaks[0]?.at ?? 0;
  if (f.at > last) return true;
  const said = ` ${norm(packet.recentBreaks.slice(0, RECENT_BREAKS).flatMap((b) => b.lines.map((l) => l.text)).join(' '))} `;
  return !f.names.some((n) => norm(n) && said.includes(` ${norm(n)} `));
}

/** The FACTS sheet's line about the focus ('' without one). */
export function focusFact(packet: Pick<ContextPacket, 'focus' | 'recentBreaks'>): string {
  const f = packet.focus;
  if (!f) return '';
  const what = `${f.words}${f.scope === 'library' ? ', from their whole music library' : ''}`;
  return `PLAYING ONLY ${what}: the listener asked for it, and it keeps playing on repeat until they ask for everything again. ${
    mayMentionFocus(packet)
      ? 'You may mention it once, briefly and naturally (for example that it stays that way until they ask for everything).'
      : 'No need to bring it up in this break.'
  }`;
}

// ------------------------------------------------------------------------------------------------ requests

/** What a request did to the focus (focusTake.ts), for the hosts' answer. */
export type FocusTurn = (
  | { did: 'set'; pick: FocusPick; focus: StationFocus; count: number; added: boolean }
  | { did: 'cleared'; was: StationFocus }
  /** asked for everything, and the station already plays everything */
  | { did: 'everything' }
  /** not on this station, in the whole library: the hosts offer it (a yes sets it) */
  | { did: 'offered'; pick: FocusPick; count: number; offerId: string }
  | { did: 'accepted'; pick: FocusPick; focus: StationFocus }
  | { did: 'declined'; pick: FocusPick }
  /** not in the music at all */
  | { did: 'missing'; query: string; hint?: 'artist' | 'album' }
  /** only on another device that is offline right now (never promised) */
  | { did: 'offline'; query: string; device: string }
) & { from: 'listener' | 'app' };

const named = (p: FocusPick) => (p.kind === 'album' ? `the album ${p.name}` : p.name);
const Cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The host's own words for it (the scripted fallback, a call or chat without an AI brain, the AI's example). */
export function focusTurnLine(t: FocusTurn): string {
  switch (t.did) {
    case 'set':
      return t.added
        ? `Added ${named(t.pick)}: now it's only ${focusWords(t.focus)}, on repeat until you say otherwise.`
        : // an AI app's request airs in the break between songs: it starts right after it
          `${t.pick.name} it is, on repeat until you say otherwise.${t.from === 'app' ? '' : ' It starts after this song.'}`;
    case 'cleared':
      return "Back to the whole station: everything's in the mix again.";
    case 'everything':
      return "The whole station is already playing, everything's in the mix.";
    case 'offered':
      return t.from === 'app'
        ? `${Cap(named(t.pick))} isn't on this station, but it's in your library. Say yes on a call or in Message the hosts and I'll play it from your whole library.`
        : `${Cap(named(t.pick))} isn't on this station, but it's in your library. Want me to play it from your whole library?`;
    case 'accepted':
      return `You got it: ${named(t.pick)} from your whole library, on repeat until you say otherwise.`;
    case 'declined':
      return 'No problem, the station plays on as it is.';
    case 'missing':
      return `I looked for ${t.hint === 'album' ? `the album ${t.query}` : t.query}, but it is not in your music, sorry.`;
    case 'offline':
      return offlineAnswer(t.device);
  }
}

/** What really happened, for an AI host's answer (WHAT JUST HAPPENED in a call or chat, the FACTS of a break). */
export function focusTurnFact(t: FocusTurn): string {
  const who = t.from === 'app' ? "the listener's AI assistant" : 'the listener';
  const like = `Say it in a few words, like: "${focusTurnLine(t)}"`;
  switch (t.did) {
    case 'set':
      return `PLAYING ONLY, just set because ${who} asked: ${focusWords(t.focus)}${t.focus.scope === 'library' ? ', from their whole library' : ''} (${t.count} song${t.count === 1 ? '' : 's'}). It starts after the song on now and repeats until they ask for everything again. ${like}`;
    case 'cleared':
      return `EVERYTHING AGAIN: ${who} asked for the whole station again, so it plays all its songs again (it was only ${focusWords(t.was)}). ${like}`;
    case 'everything':
      return `EVERYTHING: ${who} asked for everything, and the station already plays all its songs. Nothing changed. ${like}`;
    case 'offered':
      return `NOT ON THIS STATION: ${who} asked for ${named(t.pick)}, which this station does not have, but their whole music library has it (${t.count} song${t.count === 1 ? '' : 's'}). Nothing changed yet. Say so and offer to play it from their whole library; their yes turns it on. ${like}`;
    case 'accepted':
      return `PLAYING ONLY, the listener said yes: ${named(t.pick)} from their whole music library, on repeat until they ask for everything again. ${like}`;
    case 'declined':
      return `NO THANKS: the listener does not want ${named(t.pick)} from their whole library. Nothing changed. ${like}`;
    case 'missing':
      return `NOT FOUND: ${who} asked for ${t.hint === 'album' ? `the album "${t.query}"` : `"${t.query}"`}, which is NOT in their music library, so it cannot play. Say so kindly; they can add it to their library.`;
    case 'offline':
      return `ONLY ON AN OFFLINE DEVICE: "${t.query}" is only on ${t.device}, another of their devices, which is offline right now, so it cannot play. Say so plainly, like: "${offlineAnswer(t.device)}"`;
  }
}
