import { describe, expect, it } from 'vitest';
import { encodeWav, resample, STT_RATE } from './wav';

const sine = (hz: number, rate: number, seconds: number) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate));
const crossings = (x: Float32Array) => x.reduce((n, v, i) => (i && Math.sign(v) !== Math.sign(x[i - 1]!) ? n + 1 : n), 0);

describe('WAV for speech to text', () => {
  it('48 kHz down to 16 kHz keeps the length and the pitch', () => {
    const src = sine(300, 48000, 1);
    const out = resample(src, 48000);
    expect(out.length).toBe(16000);
    // 300 Hz = 600 zero crossings a second, whatever the rate
    expect(Math.abs(crossings(out) - crossings(src))).toBeLessThanOrEqual(2);
    expect(resample(out, STT_RATE)).toBe(out);
    expect(resample(sine(300, 8000, 0.5), 8000).length).toBe(8000);
  });

  it('encodes a 16-bit mono PCM header and clips', () => {
    const bytes = encodeWav(Float32Array.from([0, 1, -1, 2, -0.5]));
    const v = new DataView(bytes.buffer);
    const text = (at: number, n: number) => String.fromCharCode(...bytes.subarray(at, at + n));
    expect([text(0, 4), text(8, 4), text(12, 4), text(36, 4)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect(v.getUint32(4, true)).toBe(36 + 10);
    expect([v.getUint16(20, true), v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true)]).toEqual([1, 1, 16000, 16]);
    expect(v.getUint32(40, true)).toBe(10);
    expect([0, 1, 2, 3, 4].map((i) => v.getInt16(44 + i * 2, true))).toEqual([0, 32767, -32768, 32767, -16384]);
  });
});
