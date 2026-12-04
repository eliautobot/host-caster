import { describe, expect, it } from 'vitest';
import { AddingTracker, timeLeft } from './activity';

describe('adding, live', () => {
  it('each song shows as it is read, then what became of it; the totals count', () => {
    const t = new AddingTracker(4, 0);
    t.start('a', 'a.mp3', 'Music');
    t.start('b', 'b.mp3', 'Music');
    expect(t.snapshot().recent.map((e) => [e.key, e.status])).toEqual([
      ['b', 'reading'],
      ['a', 'reading'],
    ]);
    t.finish('a', 'added', { title: 'Song A', artist: 'Band' });
    t.finish('b', 'duplicate');
    t.start('c', 'c.mp3');
    t.finish('c', 'failed');
    const s = t.snapshot();
    expect(s.recent.find((e) => e.key === 'a')).toMatchObject({ status: 'added', title: 'Song A', artist: 'Band' });
    expect([s.done, s.added, s.skipped, s.failed]).toEqual([3, 1, 1, 1]);
  });

  it('three files being read on top, then the songs just done (newest first); after Stop the reading ones leave', () => {
    const t = new AddingTracker(100, 0);
    for (let i = 0; i < 30; i++) t.start(`k${i}`, `${i}.mp3`);
    expect(t.snapshot().recent.map((e) => e.key)).toEqual(['k29', 'k28', 'k27']);
    for (let i = 0; i < 20; i++) t.finish(`k${i}`, 'added');
    const r = t.snapshot().recent;
    expect(r).toHaveLength(12);
    expect(r.slice(0, 3).every((e) => e.status === 'reading')).toBe(true);
    expect(r[3]!.key).toBe('k19');
    t.finish('k29', 'added');
    t.stopping();
    t.dropReading();
    const s = t.snapshot();
    expect(s.stopping).toBe(true);
    expect(s.recent[0]!.key).toBe('k29');
    expect(s.recent.every((e) => e.status !== 'reading')).toBe(true);
  });

  it('time left once the pace is known', () => {
    expect(timeLeft({ total: 100, done: 2, startedAt: 0 }, 10_000)).toBeUndefined();
    expect(timeLeft({ total: 100, done: 50, startedAt: 0 }, 10_000)).toBe('less than a minute left');
    expect(timeLeft({ total: 13_599, done: 600, startedAt: 0 }, 60_000)).toBe('about 22 min left');
    expect(timeLeft({ total: 13_599, done: 100, startedAt: 0 }, 60_000)).toBe('about 2 h 15 min left');
  });
});
