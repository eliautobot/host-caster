// A recording belongs to a particular playback visit, not just a title. Two queue
// entries can have the same title; even jumping back to the same song is a new visit.
import type { Track } from '../types';

export interface SongBoundary {
  visit: number;
  from: string;
  to?: Track;
}

interface Transport {
  playbackVisit: number;
  followingTrack?: Track;
  state: { track?: Track; status: string };
}

export function atOrigin(slot: SongBoundary, p: Transport): boolean {
  return slot.visit === p.playbackVisit && p.state.track?.id === slot.from;
}

export function atDestination(slot: SongBoundary, p: Transport): boolean {
  return !!slot.to && p.playbackVisit === slot.visit + 1 && p.state.track?.id === slot.to.id &&
    (p.state.status === 'playing' || p.state.status === 'loading');
}

export function stillNext(slot: SongBoundary, p: Transport): boolean {
  return atOrigin(slot, p) && p.followingTrack?.id === slot.to?.id;
}

const words = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();

/** Guard the entire handoff, never splice an audio clip. Earlier lines can name the song too. */
export function aboutHandoff(text: string, last: boolean, slot: SongBoundary): boolean {
  if (!slot.to) return false;
  if (last) return true;
  const line = ' ' + words(text) + ' ';
  return [slot.to.title, slot.to.artist].map(words).some(key => !!key && line.includes(key));
}
