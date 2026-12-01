// Your devices: one song that is a file here and also on another of the person's devices is ONE entry: this device's
// copy (it plays without a link), which says "also on <device>". The same rule (title, artist and album, duration
// within 2 s: library/dedupe.ts) serves the Library lists and search, the hosts' music_search, song requests and
// play_song, and the stations (radio/queue.ts preferLocalCopies). Pure: availability comes from the caller.
import { remoteDeviceOf } from '../devices/remoteInfo';
import type { Track } from '../types';
import { DuplicateIndex } from './dedupe';

/** a song that is a file on this device (plays without another device) */
export const isHereCopy = (t: Pick<Track, 'source'>): boolean => t.source === 'local' || t.source === 'device';

export interface Copies {
  /** every song once (this device's copy when it has one), in the order given */
  tracks: Track[];
  /** track id -> the other devices that also have that song ("also on <device>") */
  alsoOn: Map<string, string[]>;
}

/**
 * Each song once. A remote song (another device) that is also a file here gives way to this device's copy. With
 * `available` (the hosts' tools, requests), a song on several other devices is one entry too: a copy whose device is
 * online is preferred. Without it (Library lists), songs only on other devices are all kept.
 */
export function collapseCopies(list: readonly Track[], opts: { available?: (ref: string) => boolean } = {}): Copies {
  const alsoOn = new Map<string, string[]>();
  const remotes = list.filter((t) => t.source === 'remote');
  if (!remotes.length) return { tracks: list.slice(), alsoOn };
  const note = (id: string, deviceId: string | undefined) => {
    if (!deviceId) return;
    const l = alsoOn.get(id);
    if (!l) alsoOn.set(id, [deviceId]);
    else if (!l.includes(deviceId)) l.push(deviceId);
  };
  const here = new DuplicateIndex(list.filter(isHereCopy));
  const elsewhere = opts.available ? new DuplicateIndex() : undefined;
  const available = opts.available;
  // copies on devices that are online come first, so they are the ones kept
  const ordered = available ? [...remotes.filter((t) => available(t.ref)), ...remotes.filter((t) => !available(t.ref))] : remotes;
  const drop = new Set<string>();
  for (const r of ordered) {
    const deviceId = remoteDeviceOf(r.ref);
    const mine = here.find(r);
    if (mine) {
      drop.add(r.id);
      note(mine.id, deviceId);
      continue;
    }
    if (!elsewhere) continue;
    const kept = elsewhere.find(r);
    if (kept && kept.id !== r.id) {
      drop.add(r.id);
      if (remoteDeviceOf(kept.ref) !== deviceId) note(kept.id, deviceId);
      continue;
    }
    elsewhere.add(r);
  }
  return { tracks: drop.size ? list.filter((t) => !drop.has(t.id)) : list.slice(), alsoOn };
}

/**
 * The copy of `track` to play: this device's own copy when it has one, else `track` when its device can be asked now,
 * else a copy on another device that can. Undefined: it is only on devices that are offline.
 */
export function playableCopy(track: Track, pool: readonly Track[], available: (ref: string) => boolean): Track | undefined {
  if (track.source !== 'remote') return track;
  const mine = new DuplicateIndex(pool.filter(isHereCopy)).find(track);
  if (mine) return mine;
  if (available(track.ref)) return track;
  return new DuplicateIndex(pool.filter((t) => t.source === 'remote' && t.id !== track.id && available(t.ref))).find(track);
}
