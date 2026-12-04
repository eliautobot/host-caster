// The mixer and a song that starts while a volume ramp is under way (GitHub issue #2): "Talk over the intro" ducks the
// music over 250 ms and starts the next song at once; a YouTube or Spotify song that is ready within those 250 ms must
// end ducked like the rest, not stay at the loud level of the moment it was attached.
import { describe, expect, it } from 'vitest';
import { Mixer } from './mixer';

function serviceSong() {
  const calls: { volume: number[]; ramps: [number, number][] } = { volume: [], ramps: [] };
  const adapter = {
    volume: (v: number) => calls.volume.push(v),
    rampVolume: (v: number, ms: number) => calls.ramps.push([v, ms]),
  };
  return { adapter: adapter as never, calls };
}

describe('mixer: a song that starts during a ramp', () => {
  it('a self-fading service song attached while the duck goes down follows it to the ducked level', () => {
    const m = new Mixer(null, 0.8);
    m.setDuck(0.18, 250);
    const { adapter, calls } = serviceSong();
    m.attach(adapter);
    // set where the ramp is now (still loud)...
    expect(calls.volume).toHaveLength(1);
    expect(calls.volume[0]!).toBeGreaterThan(0.5);
    // ...and then faded with it to the end: master x duck
    expect(calls.ramps).toHaveLength(1);
    const [level, ms] = calls.ramps[0]!;
    expect(level).toBeCloseTo(0.8 * 0.18, 5);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(250);
  });

  it('attached when nothing is ramping: one volume, no fade', () => {
    const m = new Mixer(null, 0.8);
    const { adapter, calls } = serviceSong();
    m.attach(adapter);
    expect(calls.volume).toEqual([0.8]);
    expect(calls.ramps).toEqual([]);
  });

  it('the same during a volume change (master ramp) and a crossfade level set at once', () => {
    const m = new Mixer(null, 0.8);
    m.setVolume(0.4, false, 200);
    const { adapter, calls } = serviceSong();
    m.setDeck(adapter, 1);
    expect(calls.ramps).toHaveLength(1);
    expect(calls.ramps[0]![0]).toBeCloseTo(0.4, 5);
  });

  it('a ramp asked for the song itself still goes straight to its end', () => {
    const m = new Mixer(null, 0.8);
    const { adapter, calls } = serviceSong();
    m.attach(adapter);
    m.setDuck(0.18, 250);
    expect(calls.ramps.at(-1)).toEqual([0.8 * 0.18, 250]);
  });
});
