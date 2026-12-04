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
      'desktop:f/a/beep.mp3': { sig: '1:1', why: 'short', v: 3 },
      'desktop:f/a/Dup.wav': { sig: '1:1', why: 'duplicate' },
    });
    expect(Object.keys(kept).sort()).toEqual(['desktop:f/a/Dup.wav', 'desktop:f/a/River2.ogg', 'desktop:f/a/beep.mp3']);
  });

  it('looks once more at MP3s left out as too short before their length was worked out from their size', async () => {
    const { dropStaleSkips, SKIP_VERSION } = await import('./device/plan');
    const kept = dropStaleSkips({
      'desktop:f/a/Tiny Dancer.mp3': { sig: '1:1', why: 'short', v: 2 },
      'desktop:f/a/Old.MP3': { sig: '1:1', why: 'short' },
      'desktop:f/a/Jingle.mp3': { sig: '1:1', why: 'short', v: SKIP_VERSION },
      'desktop:f/a/Copy.mp3': { sig: '1:1', why: 'duplicate', v: 2 },
      'desktop:f/a/Intro.m4a': { sig: '1:1', why: 'short', v: 2 },
    });
    expect(Object.keys(kept).sort()).toEqual(['desktop:f/a/Copy.mp3', 'desktop:f/a/Intro.m4a', 'desktop:f/a/Jingle.mp3']);
  });
});

/**
 * The first bytes of an MP3 (MPEG-1 Layer III, 44.1 kHz, constant bitrate) that is `size` bytes long in all: an
 * ID3v2 tag of `tagBytes` (0 = none), then frames of empty audio; `lengthHeader` puts an Info header with the frame
 * count of `headerSecs` in the first frame, as LAME does.
 */
function mp3Head(o: { kbps: 128 | 320; size: number; keep: number; tagBytes?: number; lengthHeader?: boolean; headerSecs?: number }) {
  const out = new Uint8Array(o.keep);
  let at = 0;
  const tag = o.tagBytes ?? 0;
  if (tag) {
    const body = tag - 10;
    out.set([0x49, 0x44, 0x33, 3, 0, 0, (body >> 21) & 0x7f, (body >> 14) & 0x7f, (body >> 7) & 0x7f, body & 0x7f]);
    at = tag;
  }
  const frameBytes = Math.floor((144 * o.kbps * 1000) / 44100);
  const header = [0xff, 0xfb, (o.kbps === 128 ? 9 : 14) << 4, 0x44];
  for (let first = true; at + frameBytes <= o.keep; at += frameBytes, first = false) {
    out.set(header, at);
    if (first && o.lengthHeader) {
      const frames = Math.round(((o.headerSecs ?? 0) * 44100) / 1152);
      out.set([0x49, 0x6e, 0x66, 0x6f, 0, 0, 0, 1, (frames >>> 24) & 0xff, (frames >>> 16) & 0xff, (frames >>> 8) & 0xff, frames & 0xff], at + 36);
    }
  }
  return { head: out, size: o.size };
}

describe('MP3 length from the first bytes', () => {
  const read = (h: { head: Uint8Array; size: number }, name = 'song.mp3') =>
    readSongMetaFromHead(h.head, { name, size: h.size, mime: 'audio/mpeg' }, `app://host-caster/_device/x/${name}`);

  it('without a length header: the size over the bitrate, not the few seconds the first bytes hold', async () => {
    vi.stubGlobal('Audio', undefined);
    // 4 minutes at 128 kbps, of which the scan read 64 kB
    const four = await read(mp3Head({ kbps: 128, size: 240 * 16_000, keep: 64 * 1024 }));
    expect(four.durationMs).toBeGreaterThan(239_000);
    expect(four.durationMs).toBeLessThan(241_000);
    // 200 s at 320 kbps behind a 300 kB tag (cover art): the tag is not audio
    const tagged = await read(mp3Head({ kbps: 320, size: 300 * 1024 + 200 * 40_000, keep: 300 * 1024 + 64 * 1024, tagBytes: 300 * 1024 }));
    expect(tagged.durationMs).toBeGreaterThan(199_000);
    expect(tagged.durationMs).toBeLessThan(201_000);
  });

  it('a short file stays short (still left out as too short)', async () => {
    vi.stubGlobal('Audio', undefined);
    const short = await read(mp3Head({ kbps: 128, size: 12 * 16_000, keep: 64 * 1024 }));
    expect(short.durationMs).toBeGreaterThan(11_000);
    expect(short.durationMs).toBeLessThan(13_000);
  });

  it('with a length header the header wins', async () => {
    vi.stubGlobal('Audio', undefined);
    // the header says 180 s; the file is bigger (other data at its end): 180 s, not the size estimate
    const meta = await read(mp3Head({ kbps: 128, size: 240 * 16_000, keep: 64 * 1024, lengthHeader: true, headerSecs: 180 }));
    expect(meta.durationMs).toBeGreaterThan(179_000);
    expect(meta.durationMs).toBeLessThan(181_000);
  });

  it('a whole file read is measured as it is', async () => {
    vi.stubGlobal('Audio', undefined);
    const whole = mp3Head({ kbps: 128, size: 0, keep: 30 * 16_000 });
    const meta = await read({ head: whole.head, size: whole.head.length });
    expect(meta.durationMs).toBeGreaterThan(29_000);
    expect(meta.durationMs).toBeLessThan(31_000);
  });
});
