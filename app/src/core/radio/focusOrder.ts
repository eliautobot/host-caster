// The order a focused station plays in (pure, focus.ts). Each album pick is one stream in album order (disc and track
// number, else the order its songs were added); all artist picks together are one stream, shuffled when the station
// shuffles, else in the station's order. Mixed picks take turns, one song each, in the order they were picked (an
// album keeps its own order between the turns, so every pick is heard within a few songs of being chosen), and each
// stream starts over when it ends: an album repeats until it is cleared, like an artist (reshuffled each time round).
import { shuffled } from '../player/queue';
import type { Track } from '../types';
import { matchesPick, type StationFocus } from './focus';

const NO_NUMBER = 1e9;

/** Album order: disc, track number, else the order the songs were added, then title. */
export function albumOrder(a: Track, b: Track): number {
  return (
    (a.discNo ?? 1) - (b.discNo ?? 1) ||
    (a.trackNo ?? NO_NUMBER) - (b.trackNo ?? NO_NUMBER) ||
    (a.addedAt ?? 0) - (b.addedAt ?? 0) ||
    a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true })
  );
}

export interface FocusStream {
  tracks: Track[];
  shuffle: boolean;
}

/** The streams of a focus among `tracks` (a song in an album pick plays as part of that album, never twice). */
export function focusStreams(tracks: readonly Track[], focus: StationFocus, shuffle: boolean): FocusStream[] {
  const taken = new Set<string>();
  const out: { at: number; stream: FocusStream }[] = [];
  focus.picks.forEach((p, at) => {
    if (p.kind !== 'album') return;
    const list = tracks.filter((t) => !taken.has(t.id) && matchesPick(t, p)).sort(albumOrder);
    list.forEach((t) => taken.add(t.id));
    if (list.length) out.push({ at, stream: { tracks: list, shuffle: false } });
  });
  const artists = focus.picks.filter((p) => p.kind === 'artist');
  const pool = artists.length ? tracks.filter((t) => !taken.has(t.id) && artists.some((p) => matchesPick(t, p))) : [];
  if (pool.length) out.push({ at: focus.picks.findIndex((p) => p.kind === 'artist'), stream: { tracks: pool, shuffle } });
  return out.sort((a, b) => a.at - b.at).map((x) => x.stream);
}

/**
 * The songs to play, at least `minCount` (a station plays for hours). `after`: the song on now; when it is in a stream,
 * that stream's first time round is what comes after it (an album continues where it is, then starts over from its
 * first song; an artist's other songs, then reshuffled) and the next turn is the next stream's.
 */
export function focusOrder(
  tracks: readonly Track[],
  focus: StationFocus,
  shuffle: boolean,
  opts: { minCount?: number; rand?: () => number; after?: string } = {},
): Track[] {
  const rand = opts.rand ?? Math.random;
  const minCount = opts.minCount ?? 60;
  const round = (s: FocusStream) => (s.shuffle ? shuffled(s.tracks, rand) : s.tracks);
  const state = focusStreams(tracks, focus, shuffle).map((s) => ({ s, list: round(s), i: 0 }));
  if (!state.length) return [];
  let turn = 0;
  if (opts.after) {
    const at = state.findIndex((st) => st.list.some((t) => t.id === opts.after));
    if (at >= 0) {
      const st = state[at]!;
      const k = st.list.findIndex((t) => t.id === opts.after);
      st.list = st.s.shuffle ? st.list.filter((t) => t.id !== opts.after) : st.list.slice(k + 1);
      turn = at + 1;
    }
  }
  const out: Track[] = [];
  while (out.length < minCount) {
    const st = state[turn++ % state.length]!;
    if (st.i >= st.list.length) {
      const last = st.list.at(-1);
      let next = round(st.s);
      // an artist starting over never plays its last song twice in a row
      if (st.s.shuffle && next.length > 1 && next[0]!.id === last?.id) next = [...next.slice(1), next[0]!];
      st.list = next;
      st.i = 0;
    }
    out.push(st.list[st.i++]!);
  }
  return out;
}
