// The listener's words as a WAV file (16 kHz, mono, 16-bit) for speech to text, where the device cannot record
// WebM/Opus (recordedEars.ts). Pure.

export const STT_RATE = 16_000;

/** `samples` at `from` Hz as `to` Hz: an average over each output step (a simple low-pass) when going down. */
export function resample(samples: Float32Array, from: number, to = STT_RATE): Float32Array {
  if (from === to || !samples.length) return samples;
  const ratio = from / to;
  const out = new Float32Array(Math.max(1, Math.floor(samples.length / ratio)));
  for (let i = 0; i < out.length; i++) {
    const start = i * ratio;
    if (ratio > 1) {
      const a = Math.floor(start);
      const b = Math.min(samples.length, Math.max(a + 1, Math.floor(start + ratio)));
      let sum = 0;
      for (let j = a; j < b; j++) sum += samples[j]!;
      out[i] = sum / (b - a);
    } else {
      const a = Math.floor(start);
      const t = start - a;
      out[i] = samples[a]! * (1 - t) + (samples[Math.min(a + 1, samples.length - 1)] ?? 0) * t;
    }
  }
  return out;
}

/** 16-bit PCM WAV bytes of mono `samples` at `rate` Hz. */
export function encodeWav(samples: Float32Array, rate = STT_RATE): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(bytes.buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); // bytes per second
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  text(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]!));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return bytes;
}
