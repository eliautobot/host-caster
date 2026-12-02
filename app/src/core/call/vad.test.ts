import { describe, expect, it } from 'vitest';
import fx from './__fixtures__/vad-frames.json';
import { BARGE_IN_VAD, Framer, levelDb, Vad, type VadEvent, type VadOptions } from './vad';

const scenes = fx.scenes as Record<string, number[]>;

function run(frames: number[], opts: VadOptions = {}): VadEvent[] {
  const vad = new Vad(opts);
  const out: VadEvent[] = [];
  for (const f of frames) {
    const e = vad.push(f);
    if (e) out.push(e);
  }
  return out;
}

/** the frame index (ms) where the scene's speech really starts and ends (louder than -40 dBFS) */
function speech(frames: number[]): { from: number; to: number } {
  const loud = frames.map((f, i) => (f > -40 ? i : -1)).filter((i) => i >= 0);
  return { from: loud[0]! * 20, to: (loud.at(-1)! + 1) * 20 };
}

describe('voice activity detection on recorded speech (alsa-utils test voices)', () => {
  it('one sentence with a short pause is one utterance, ended ~700 ms after the last word', () => {
    const frames = scenes['quiet-one']!;
    const s = speech(frames);
    const [start, end, ...rest] = run(frames);
    expect(rest).toEqual([]);
    expect(start).toMatchObject({ type: 'start' });
    expect(Math.abs(start!.atMs - s.from)).toBeLessThanOrEqual(60);
    expect(end).toMatchObject({ type: 'end', capped: false });
    expect(Math.abs(end!.atMs - s.to)).toBeLessThanOrEqual(80);
  });

  it('a pause longer than the hangover ends the first sentence before the second starts', () => {
    const frames = scenes['quiet-two']!;
    const events = run(frames);
    expect(events.map((e) => e.type)).toEqual(['start', 'end']);
    // the second sentence starts 1.2 s after the first ends: the end came before it, and covers the whole first one
    const second = frames.findIndex((f, i) => i * 20 > events[1]!.atMs + 700 && f > -40) * 20;
    expect(events[1]!.atMs).toBeGreaterThan(1500);
    expect(second).toBeGreaterThan(events[1]!.atMs + 700);
  });

  it('a noisy room: no start in the noise, the quieter talker is heard as one utterance', () => {
    const frames = scenes['noisy']!;
    const s = speech(frames.map((f) => (f > -32 ? f : -60)));
    const events = run(frames);
    expect(events.map((e) => e.type)).toEqual(['start', 'end']);
    expect(events[0]!.atMs).toBeGreaterThanOrEqual(s.from - 60);
    expect(Math.abs(events[1]!.atMs - s.to)).toBeLessThanOrEqual(200);
  });

  it('room noise alone, even a louder stretch, is never speech', () => {
    expect(run(scenes['noise-only']!)).toEqual([]);
    expect(run(scenes['noise-only']!, BARGE_IN_VAD)).toEqual([]);
  });

  it('someone who keeps talking is cut at 20 s', () => {
    const events = run(scenes['long']!);
    expect(events.map((e) => e.type)).toEqual(['start', 'end']);
    expect(events[1]).toMatchObject({ capped: true });
    expect(events[1]!.atMs - events[0]!.atMs).toBe(20_000);
  });

  it('barge-in: real talking over the host starts later and surer; the host leaking back quietly does not', () => {
    for (const name of ['quiet-one', 'noisy']) {
      const normal = run(scenes[name]!);
      const barge = run(scenes[name]!, BARGE_IN_VAD);
      expect(barge.map((e) => e.type)).toEqual(['start', 'end']);
      expect(barge[0]!.atMs).toBe(normal[0]!.atMs);
    }
    // the same words 22 dB quieter (the host's voice from the speaker, after echo cancellation)
    const leak = scenes['quiet-one']!.map((f) => (f > -50 ? f - 22 : f));
    expect(run(leak, BARGE_IN_VAD)).toEqual([]);
  });

  it('a floor known from the last utterance skips the calibration; Done ends a started utterance', () => {
    const vad = new Vad({ floorDb: -60 });
    const events = [-60, -20, -20, -20, -20, -20, -20].map((f) => vad.push(f)).filter(Boolean);
    expect(events).toEqual([{ type: 'start', atMs: 20 }]);
    expect(vad.speaking).toBe(true);
    expect(vad.stop()).toEqual({ type: 'end', atMs: 140, capped: false });
    expect(vad.push(-20)).toBeUndefined();
    expect(new Vad().stop()).toBeUndefined();
  });
});

describe('frame loudness', () => {
  it('levelDb: a full-scale sine is -3 dBFS, silence -100', () => {
    const sine = Float32Array.from({ length: 1600 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 16000));
    expect(levelDb(sine)).toBeCloseTo(-3.01, 1);
    expect(levelDb(new Float32Array(320))).toBe(-100);
  });

  it('Framer cuts chunks of any size into 20 ms frames', () => {
    const f = new Framer(48000);
    const levels: number[] = [];
    const chunk = new Float32Array(2048).fill(0.1);
    for (let i = 0; i < 3; i++) f.push(chunk, (l) => levels.push(l));
    // 3 x 2048 samples = 6144 = 6 frames of 960 (and 384 left over)
    expect(levels).toHaveLength(6);
    expect(levels[0]).toBeCloseTo(-20, 1);
  });
});
