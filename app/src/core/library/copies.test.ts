import { describe, expect, it } from 'vitest';
import type { Track } from '../types';
import { collapseCopies, playableCopy } from './copies';

let n = 0;
function track(source: Track['source'], title: string, extra: Partial<Track> = {}): Track {
  n++;
  return { id: extra.id ?? `${source}-${n}`, title, artist: 'Lumen Drive', album: 'First Signal', durationMs: 200_000, source, ref: source === 'remote' ? `devA/s${n}` : `ref-${n}`, playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0, ...extra };
}

describe('one entry per song (Library lists, search)', () => {
  it("a song here and on another device shows once: this device's copy, also on that device", () => {
    const mine = track('device', 'Static Bloom', { durationMs: 210_500 });
    const onPc = track('remote', 'static bloom', { durationMs: 211_000, ref: 'devPC/s1' });
    const onLaptop = track('remote', 'Static Bloom', { ref: 'devLaptop/s1', durationMs: 210_000 });
    const only = track('remote', 'Salt Air', { ref: 'devPC/s2' });
    const yt = track('youtube', 'Static Bloom');
    const { tracks, alsoOn } = collapseCopies([onPc, mine, only, onLaptop, yt]);
    expect(tracks.map((t) => t.id)).toEqual([mine.id, only.id, yt.id]);
    expect(alsoOn.get(mine.id)).toEqual(['devPC', 'devLaptop']);
    expect(alsoOn.has(only.id)).toBe(false);
  });

  it('songs only on other devices all stay in the Library (no availability given)', () => {
    const a = track('remote', 'Salt Air', { ref: 'devPC/s2' });
    const b = track('remote', 'Salt Air', { ref: 'devLaptop/s7' });
    expect(collapseCopies([a, b]).tracks).toHaveLength(2);
  });

  it('a different take (duration far off) is another song', () => {
    const mine = track('local', 'Static Bloom', { durationMs: 300_000 });
    const theirs = track('remote', 'Static Bloom', { ref: 'devPC/s1' });
    expect(collapseCopies([mine, theirs]).tracks).toHaveLength(2);
  });
});

describe('one entry per song for the hosts (availability known)', () => {
  it('a song on two other devices is one entry: the one whose device is online', () => {
    const off = track('remote', 'Salt Air', { ref: 'devPC/s2' });
    const on = track('remote', 'Salt Air', { ref: 'devLaptop/s7' });
    const { tracks, alsoOn } = collapseCopies([off, on], { available: (ref) => ref.startsWith('devLaptop/') });
    expect(tracks.map((t) => t.id)).toEqual([on.id]);
    expect(alsoOn.get(on.id)).toEqual(['devPC']);
  });

  it("playableCopy: this device's copy, else the asked one when its device is online, else another online copy", () => {
    const mine = track('local', 'Static Bloom');
    const pc = track('remote', 'Static Bloom', { ref: 'devPC/s1' });
    const lap = track('remote', 'Static Bloom', { ref: 'devLaptop/s1' });
    const onlyPc = track('remote', 'Salt Air', { ref: 'devPC/s2' });
    const online = (ref: string) => ref.startsWith('devLaptop/');
    expect(playableCopy(pc, [mine, pc, lap], () => true)).toBe(mine);
    expect(playableCopy(pc, [pc, lap], online)).toBe(lap);
    expect(playableCopy(lap, [pc, lap], online)).toBe(lap);
    expect(playableCopy(onlyPc, [onlyPc], online)).toBeUndefined();
    expect(playableCopy(mine, [mine], () => false)).toBe(mine);
  });
});
