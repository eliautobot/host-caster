// The hook the music folders' automatic look checks: whether this device is sending songs to another one right now.
import { afterEach, describe, expect, it } from 'vitest';
import { isServingSongs, onServingChange, servingQuietMs, servingSongs, setServingSongs, whenNotServing } from './serving';

afterEach(() => setServingSongs(0));

describe('serving songs (the hook for work that should wait)', () => {
  it('says whether songs are being sent, how many, and since when nothing was', () => {
    expect(isServingSongs()).toBe(false);
    expect(servingQuietMs(1000)).toBe(Infinity);
    setServingSongs(2, 5_000);
    expect(isServingSongs()).toBe(true);
    expect(servingSongs()).toBe(2);
    expect(servingQuietMs(9_000)).toBe(0);
    setServingSongs(0, 10_000);
    expect(isServingSongs()).toBe(false);
    expect(servingQuietMs(12_500)).toBe(2_500);
  });

  it('tells listeners when sending starts and when the last song ended, not on every count', () => {
    const seen: boolean[] = [];
    const off = onServingChange((on) => seen.push(on));
    setServingSongs(1);
    setServingSongs(3);
    setServingSongs(1);
    setServingSongs(0);
    off();
    setServingSongs(1);
    expect(seen).toEqual([true, false]);
  });

  it('whenNotServing waits for the last song to end (at once when none), or until its signal aborts', async () => {
    await whenNotServing();
    setServingSongs(1);
    let done = false;
    const wait = whenNotServing().then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    setServingSongs(0);
    await wait;
    expect(done).toBe(true);

    setServingSongs(1);
    const ctrl = new AbortController();
    const stopped = whenNotServing(ctrl.signal);
    ctrl.abort();
    await stopped;
    expect(isServingSongs()).toBe(true);
  });
});
