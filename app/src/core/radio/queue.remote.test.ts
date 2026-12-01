import { describe, expect, it } from 'vitest';
import type { Track } from '../types';
import { preferLocalCopies } from './queue';

let n = 0;
function track(source: Track['source'], title: string, extra: Partial<Track> = {}): Track {
  n++;
  return {
    id: extra.id ?? `${source}-${n}`,
    title,
    artist: 'Lumen Drive',
    album: 'First Signal',
    durationMs: 200_000,
    source,
    ref: source === 'remote' ? `dev${extra.ref ?? 'A'}/s${n}` : `ref-${n}`,
    playCount: 0,
    addedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  };
}

describe('station queue and Your devices', () => {
  it('leaves out songs whose device is offline, keeps order', () => {
    const a = track('local', 'Morning Light');
    const r1 = track('remote', 'Coffee Run', { ref: 'devA/s1' });
    const r2 = track('remote', 'Late Train', { ref: 'devB/s2' });
    const y = track('youtube', 'Neon Harbor');
    const online = new Set(['devA']);
    const out = preferLocalCopies([a, r1, r2, y], [a, r1, r2, y], (ref) => online.has(ref.split('/')[0]!));
    expect(out.map((t) => t.title)).toEqual(['Morning Light', 'Coffee Run', 'Neon Harbor']);
  });

  it("plays this device's copy instead of the same song on another device", () => {
    const mine = track('device', 'Static Bloom', { durationMs: 210_500 });
    const theirs = track('remote', 'static bloom', { durationMs: 211_000, ref: 'devA/s9' });
    const other = track('remote', 'Salt Air', { ref: 'devA/s10' });
    // the playlist has only the remote copy: it is swapped for the file here
    expect(preferLocalCopies([theirs, other], [mine, theirs, other], () => true).map((t) => t.id)).toEqual([mine.id, other.id]);
    // the whole library has both: one plays, from here
    expect(preferLocalCopies([mine, theirs, other], [mine, theirs, other], () => true).map((t) => t.id)).toEqual([mine.id, other.id]);
    // even when its device is offline, the song plays (from here)
    expect(preferLocalCopies([theirs], [mine, theirs], () => false).map((t) => t.id)).toEqual([mine.id]);
  });

  it('a different take (duration far off) or a service copy does not count as the same file', () => {
    const live = track('local', 'Static Bloom', { durationMs: 300_000 });
    const yt = track('youtube', 'Coffee Run');
    const r1 = track('remote', 'Static Bloom', { durationMs: 200_000, ref: 'devA/s1' });
    const r2 = track('remote', 'Coffee Run', { ref: 'devA/s2' });
    expect(preferLocalCopies([r1, r2], [live, yt, r1, r2], () => true).map((t) => t.id)).toEqual([r1.id, r2.id]);
  });

  it('lists without remote songs come back unchanged', () => {
    const list = [track('local', 'A'), track('server', 'B')];
    expect(preferLocalCopies(list, list, () => false)).toBe(list);
  });
});
