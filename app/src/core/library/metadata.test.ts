import { afterEach, describe, expect, it, vi } from 'vitest';
import { readSongMetaFromHead } from './metadata';

/** a mono 16-bit 44.1 kHz WAV of `secs` seconds, cut to its first `keep` bytes (what a music folder scan reads) */
function wavHead(secs: number, keep: number): { head: Uint8Array; size: number } {
  const dataBytes = secs * 44100 * 2;
  const size = 44 + dataBytes;
  const b = new Uint8Array(Math.min(keep, size));
  const v = new DataView(b.buffer);
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => (b[at + i] = c.charCodeAt(0)));
  ascii(0, 'RIFF');
  v.setUint32(4, size - 8, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, 44100, true);
  v.setUint32(28, 44100 * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, 'data');
  v.setUint32(40, dataBytes, true);
  return { head: b, size };
}

/** the browser decoder: an <audio> that reports `secs` once its metadata loads */
function fakeAudio(secs: number) {
  const made: string[] = [];
  class FakeAudio {
    preload = '';
    duration = NaN;
    onloadedmetadata: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(url: string) {
      made.push(url);
      setTimeout(() => {
        this.duration = secs;
        this.onloadedmetadata?.();
      }, 1);
    }
    removeAttribute() {}
  }
  vi.stubGlobal('Audio', FakeAudio);
  return made;
}

afterEach(() => vi.unstubAllGlobals());

describe('readSongMetaFromHead', () => {
  it('a long WAV read from its first megabyte gets the decoder\'s length (not the 12 s it saw)', async () => {
    const made = fakeAudio(180);
    const { head, size } = wavHead(180, 1024 * 1024);
    const meta = await readSongMetaFromHead(head, { name: '04 Raw Tape.wav', size, mime: 'audio/wav' }, 'app://host-caster/_device/x/04%20Raw%20Tape.wav');
    expect(made).toEqual(['app://host-caster/_device/x/04%20Raw%20Tape.wav']);
    expect(meta.durationMs).toBe(180_000);
  });

  it('a whole short WAV keeps its own length (no decoder needed)', async () => {
    const made = fakeAudio(999);
    const { head, size } = wavHead(2, 1024 * 1024);
    const meta = await readSongMetaFromHead(head, { name: 'beep.wav', size, mime: 'audio/wav' }, 'app://host-caster/_device/x/beep.wav');
    expect(made).toEqual([]);
    expect(meta.durationMs).toBe(2000);
  });

  it('keeps the estimate when the decoder cannot tell', async () => {
    vi.stubGlobal('Audio', undefined);
    const { head, size } = wavHead(180, 1024 * 1024);
    const meta = await readSongMetaFromHead(head, { name: 'tape.wav', size, mime: 'audio/wav' }, 'app://host-caster/_device/x/tape.wav');
    expect(meta.durationMs).toBeGreaterThan(10_000);
    expect(meta.durationMs).toBeLessThan(13_000);
  });
});

describe('dropStaleSkips', () => {
  it('looks once more at WAV, AIFF and Ogg files left out as too short before the fix', async () => {
    const { dropStaleSkips } = await import('./device/plan');
    const kept = dropStaleSkips({
      'desktop:f/a/Tape.wav': { sig: '1:1', why: 'short' },
      'desktop:f/a/River.opus': { sig: '1:1', why: 'short' },
      'desktop:f/a/River2.ogg': { sig: '1:1', why: 'short', v: 2 },
      'desktop:f/a/beep.mp3': { sig: '1:1', why: 'short' },
      'desktop:f/a/Dup.wav': { sig: '1:1', why: 'duplicate' },
    });
    expect(Object.keys(kept).sort()).toEqual(['desktop:f/a/Dup.wav', 'desktop:f/a/River2.ogg', 'desktop:f/a/beep.mp3']);
  });
});
