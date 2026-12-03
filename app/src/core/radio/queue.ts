// Station sources -> the player queue. Streams are the whole station (endless); 'anyapp' hands playback to another app.
// A station's focus on this device (focus.ts: only an artist or album) narrows the songs and sets their order.
import { api, serverLibrary } from '../api';
import { getPlaylist, getTrack, listTracks } from '../db';
import { remoteAvailable, remoteDeviceOf } from '../devices/remoteInfo';
import { isHereCopy } from '../library/copies';
import { DuplicateIndex } from '../library/dedupe';
import { unplayableIds } from '../player/unplayable';
import type { ServerTrack, Station, Track } from '../types';
import { canFocus, matchesFocus, type StationFocus } from './focus';
import { focusOrder } from './focusOrder';
import { getFocus } from './focusStore';

export interface StationQueue {
  /** songs (shuffled when the station shuffles) */
  tracks: Track[];
  /** an endless stream: no song ends, breaks run on a timer */
  live: boolean;
  /** another app plays the music (Android) */
  anyApp: boolean;
  /**
   * Your devices: the devices whose songs this station would play but left out because they were not online (the radio
   * builds the queue again when one of them is back)
   */
  leftOut?: string[];
  /** the focus these songs are for (unordered then: playOrder puts them in the focus's order) */
  focus?: StationFocus;
  /** the station had a focus but none of its songs are left (removed, their device offline): it plays everything */
  focusEnded?: StationFocus;
}

export function shuffled<T>(list: T[], rand: () => number = Math.random): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

function fromServer(t: ServerTrack): Track {
  const now = Date.now();
  return { ...t, id: `server:${t.id}`, source: 'server', ref: t.id, playCount: 0, addedAt: now, createdAt: now, updatedAt: now };
}

/**
 * The station's songs. `focus`: the station's focus on this device (read from kv when not given; null = none). With a
 * focus, only its songs (scope 'library': the whole library's); none of them left = everything, with `focusEnded`.
 */
export async function stationQueue(station: Station, rand: () => number = Math.random, focus?: StationFocus | null): Promise<StationQueue> {
  if (station.sources.some((s) => s.kind === 'anyapp')) return { tracks: [], live: false, anyApp: true };
  const all = await listTracks();
  const byId = new Map(all.map((t) => [t.id, t]));
  const picked: Track[] = [];
  const add = (t: Track | undefined) => t && picked.push(t);

  for (const src of station.sources) {
    switch (src.kind) {
      case 'stream': {
        const t = src.ref ? (byId.get(src.ref) ?? (await getTrack(src.ref))) : undefined;
        if (t) return { tracks: [t], live: true, anyApp: false };
        break;
      }
      case 'library':
        all.filter((t) => t.source !== 'stream').forEach(add);
        break;
      case 'liked':
        all.filter((t) => t.liked && t.source !== 'stream').forEach(add);
        break;
      case 'server': {
        const local = all.filter((t) => t.source === 'server');
        if (local.length) local.forEach(add);
        else if (api.available) (await serverLibrary.tracks().catch(() => ({ tracks: [] }))).tracks.map(fromServer).forEach(add);
        break;
      }
      case 'playlist':
      case 'spotify-playlist':
      case 'youtube-playlist': {
        const pl = src.ref ? await getPlaylist(src.ref) : undefined;
        pl?.trackIds.forEach((id) => add(byId.get(id)));
        break;
      }
      default:
        break;
    }
  }
  const seen = new Set<string>();
  const picks = picked.filter((t) => !seen.has(t.id) && seen.add(t.id));
  // Your devices: this device's copy of a song plays instead of the same song on another device, and songs of a
  // device that is offline are left out (if that leaves nothing, the player tries them and says why)
  const away = new Set<string>();
  const here = preferLocalCopies(picks, all, remoteAvailable, away);
  const unique = here.length ? here : picks;
  // songs known not to play here (YouTube embedding off, removed ...) are left out; if that leaves nothing, the
  // player tries them and says why
  const blocked = await unplayableIds().catch(() => new Set<string>());
  const playable = unique.filter((t) => !blocked.has(t.id));
  const list = playable.length ? playable : unique;
  const f = !canFocus(station) ? undefined : focus === undefined ? await getFocus(station.id) : (focus ?? undefined);
  if (f) {
    // the whole library's songs (the hosts offered it), with the same rules for other devices and songs that cannot play
    const libAway = new Set<string>();
    const base = f.scope === 'library' ? preferLocalCopies(all.filter((t) => t.source !== 'stream'), all, remoteAvailable, libAway).filter((t) => !blocked.has(t.id)) : list;
    const only = base.filter((t) => matchesFocus(t, f));
    if (only.length) return { tracks: only, live: false, anyApp: false, leftOut: [...(f.scope === 'library' ? libAway : away)], focus: f };
    return { tracks: station.shuffle ? shuffled(list, rand) : list, live: false, anyApp: false, leftOut: [...away], focusEnded: f };
  }
  return { tracks: station.shuffle ? shuffled(list, rand) : list, live: false, anyApp: false, leftOut: [...away] };
}

/**
 * What the player gets: a stream as it is; a focus in its order (focusOrder.ts; `after` = the song on now, so an album
 * goes on from there); else the station's songs repeated for hours (extendQueue).
 */
export function playOrder(q: StationQueue, shuffle: boolean, opts: { after?: string; rand?: () => number } = {}): Track[] {
  if (q.live) return q.tracks;
  if (q.focus) return focusOrder(q.tracks, q.focus, shuffle, { after: opts.after, rand: opts.rand });
  return extendQueue(q.tracks, shuffle, 60, opts.rand);
}

/**
 * Songs on another of the person's devices (source 'remote'): one that is also a file on THIS device (same title,
 * artist and album, duration within 2 s) gives way to that file; one whose device is offline is left out (its device id
 * goes in `leftOut`). Keeps order.
 */
export function preferLocalCopies(list: Track[], library: Track[], available: (ref: string) => boolean = remoteAvailable, leftOut?: Set<string>): Track[] {
  if (!list.some((t) => t.source === 'remote')) return list;
  const index = new DuplicateIndex(library.filter(isHereCopy));
  const seen = new Set<string>();
  const out: Track[] = [];
  for (const t of list) {
    let pick = t;
    if (t.source === 'remote') {
      const mine = index.find(t);
      if (mine) pick = mine;
      else if (!available(t.ref)) {
        const d = remoteDeviceOf(t.ref);
        if (d) leftOut?.add(d);
        continue;
      }
    }
    if (seen.has(pick.id)) continue;
    seen.add(pick.id);
    out.push(pick);
  }
  return out;
}

/** Repeats the list (reshuffling each round) so a station plays for hours. */
export function extendQueue(tracks: Track[], shuffle: boolean, minCount = 60, rand: () => number = Math.random): Track[] {
  if (!tracks.length) return [];
  const out = [...tracks];
  while (out.length < minCount) {
    let round = shuffle ? shuffled(tracks, rand) : tracks;
    // avoid the same song twice in a row at the seam
    if (round.length > 1 && round[0]!.id === out[out.length - 1]!.id) round = [...round.slice(1), round[0]!];
    out.push(...round);
  }
  return out;
}
