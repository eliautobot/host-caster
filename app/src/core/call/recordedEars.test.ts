// Recorded ears on a fake microphone that plays the loudness of real recorded speech (the VAD fixtures) as sound:
// captions, the recording sent (WAV cut around the words, or the WebM clip), Done / hang up, barge-in, and what
// happens when the provider's device cannot be reached or the provider refuses.
import { describe, expect, it, vi } from 'vitest';
import { ProviderError } from '../ai/http';
import { RouteError } from '../ai/route';
import fx from './__fixtures__/vad-frames.json';
import type { Mic } from './mic';
import { LISTENING, RecordedEars, type RecordedEarsDeps } from './recordedEars';
import { MicBlocked, NoSpeech, type Ears, type ListenOptions } from './session';

const scenes = fx.scenes as Record<string, number[]>;
const RATE = 16000;
const FRAME = 320;

/** a 20 ms chunk of a 200 Hz tone as loud as `db` (dBFS) */
function chunk(db: number): Float32Array {
  const a = Math.SQRT2 * 10 ** (db / 20);
  return Float32Array.from({ length: FRAME }, (_, i) => a * Math.sin((2 * Math.PI * 200 * i) / RATE));
}

class FakeMic implements Mic {
  readonly rate = RATE;
  private cbs = new Set<(pcm: Float32Array) => void>();
  clips = 0;
  closed = false;
  constructor(private canClip = false) {}
  onAudio(cb: (pcm: Float32Array) => void) {
    this.cbs.add(cb);
    return () => this.cbs.delete(cb);
  }
  startClip() {
    if (this.canClip) this.clips++;
    return this.canClip;
  }
  stopClip(keep = true) {
    return Promise.resolve(keep ? new Blob([new Uint8Array(500)], { type: 'audio/webm' }) : undefined);
  }
  close() {
    this.closed = true;
  }
  /** plays frames of loudness, a few at a time (as the audio thread would) */
  async play(levels: number[]) {
    for (let i = 0; i < levels.length; i++) {
      for (const cb of this.cbs) cb(chunk(levels[i]!));
      if (i % 25 === 24) await new Promise((r) => setTimeout(r, 0));
    }
  }
}

function opts(patch: Partial<ListenOptions> = {}) {
  const signal = new AbortController();
  const finish = new AbortController();
  const partials: string[] = [];
  return { o: { signal: signal.signal, finish: finish.signal, onPartial: (t: string) => partials.push(t), maxMs: 60_000, ...patch }, signal, finish, partials };
}

function ears(patch: Partial<RecordedEarsDeps> = {}, mic = new FakeMic()) {
  const sent: Blob[] = [];
  const e = new RecordedEars({
    name: 'Speaches',
    openMic: vi.fn(async () => mic),
    transcribe: async (audio) => {
      sent.push(audio);
      return ' What is playing? ';
    },
    overlap: true,
    keepOpenMs: 20_000,
    ...patch,
  });
  return { e, mic, sent };
}

/** the sound of a WAV blob in seconds (16 kHz, 16-bit mono) */
/** the outcome, caught at once (the rejection may come while the microphone still plays) */
const settle = <T,>(p: Promise<T>): Promise<T | Error> => p.catch((e: unknown) => e as Error);

const wavSeconds = (b: Blob) => (b.size - 44) / 2 / RATE;
const quiet = (seconds: number) => Array.from({ length: seconds * 50 }, () => -60);

describe('RecordedEars', () => {
  it('captions "Listening..." while they talk, then sends the words cut around the speech as WAV', async () => {
    const { e, mic, sent } = ears();
    const { o, partials } = opts();
    const voice = vi.fn();
    const heard = e.listen({ ...o, onVoice: voice });
    await mic.play(scenes['quiet-one']!);
    expect(await heard).toBe('What is playing?');
    expect(partials).toEqual([LISTENING]);
    expect(voice).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.type).toBe('audio/wav');
    // the words (0.8 s to 3.74 s) with 300 ms before and 150 ms after: ~3.4 s, not the 5.3 s of the whole listen
    expect(wavSeconds(sent[0]!)).toBeGreaterThan(3.2);
    expect(wavSeconds(sent[0]!)).toBeLessThan(3.6);
    expect(mic.closed).toBe(false);
    e.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(mic.closed).toBe(true);
  });

  it('sends the WebM clip where the device records one; it starts over while nobody talks', async () => {
    const { e, mic, sent } = ears({}, new FakeMic(true));
    const { o } = opts();
    const heard = e.listen(o);
    await mic.play([...quiet(9), ...scenes['quiet-two']!]);
    expect(await heard).toBe('What is playing?');
    expect(sent[0]!.type).toBe('audio/webm');
    expect(mic.clips).toBeGreaterThanOrEqual(3);
  });

  it('Done ends a started utterance now; before any talking it hears nothing; hanging up throws it away', async () => {
    const { e, mic, sent } = ears();
    let h = opts();
    let heard = e.listen(h.o);
    await mic.play(scenes['quiet-one']!.slice(0, 80));
    h.finish.abort();
    expect(await heard).toBe('What is playing?');
    expect(wavSeconds(sent[0]!)).toBeLessThan(1.4);

    h = opts();
    heard = e.listen(h.o);
    await mic.play(quiet(1));
    h.finish.abort();
    expect(await heard).toBe('');
    expect(sent).toHaveLength(1);

    h = opts();
    heard = e.listen(h.o);
    await mic.play(scenes['quiet-one']!.slice(0, 80));
    const hungUp = settle(heard);
    h.signal.abort();
    expect(await hungUp).toMatchObject({ message: 'aborted' });
    expect(sent).toHaveLength(1);
  });

  it('over a host: clear talking stops them at once; the host leaking back from the speaker does not', async () => {
    const { e, mic } = ears();
    let h = opts({ overHost: true });
    const voice = vi.fn();
    let heard = e.listen({ ...h.o, onVoice: voice });
    await mic.play(scenes['quiet-one']!.map((f) => (f > -50 ? f - 22 : f)));
    expect(voice).not.toHaveBeenCalled();
    h.signal.abort();
    await expect(heard).rejects.toThrow('aborted');

    h = opts({ overHost: true });
    heard = e.listen({ ...h.o, onVoice: voice });
    await mic.play(scenes['quiet-one']!);
    expect(voice).toHaveBeenCalledTimes(1);
    expect(await heard).toBe('What is playing?');
  });

  it('a phone lets go of the microphone after each utterance (its speaker plays the host)', async () => {
    const mics: FakeMic[] = [];
    const { e } = ears({ keepOpenMs: 0, overlap: false, openMic: async () => (mics.push(new FakeMic()), mics.at(-1)!) });
    for (let i = 0; i < 2; i++) {
      const { o } = opts();
      const heard = e.listen(o);
      await new Promise((r) => setTimeout(r, 0));
      await mics.at(-1)!.play(scenes['quiet-one']!);
      expect(await heard).toBe('What is playing?');
      expect(mics.at(-1)!.closed).toBe(true);
    }
    expect(mics).toHaveLength(2);
  });

  it("the provider's device out of reach: the device's own recognizer listens from now on, else typing with the reason", async () => {
    const backup: Ears = { kind: 'native', overlap: false, listen: vi.fn(async () => 'from the phone') };
    const offline = new RouteError('Studio PC is offline. Open Host-Caster there to use Speaches speech to text.', 'device-offline', 'pc', 'stt');
    const standIn = vi.fn();
    const { e, mic } = ears({ backup, onStandIn: standIn, transcribe: () => Promise.reject(offline) });
    const { o } = opts();
    const heard = e.listen(o);
    await mic.play(scenes['quiet-one']!);
    expect(await heard).toBe('from the phone');
    expect(standIn).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(mic.closed).toBe(true);
    expect(e.current).toBe(backup);
    expect(await e.listen(opts().o)).toBe('from the phone');

    // known offline before anyone talks: no recording at all
    const open = vi.fn();
    const known = new RecordedEars({ name: 'Speaches', openMic: open, transcribe: vi.fn(), reachable: () => false, unreachableWhy: () => 'Studio PC is offline.', overlap: true });
    const err = await known.listen(opts().o).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(NoSpeech);
    expect((err as NoSpeech).note).toBe('Studio PC is offline. Type your side of the call meanwhile.');
    expect(open).not.toHaveBeenCalled();

    const typed = ears({ transcribe: () => Promise.reject(offline) });
    const p = settle(typed.e.listen(opts().o));
    await typed.mic.play(scenes['quiet-one']!);
    expect(await p).toMatchObject({ name: 'NoSpeech', note: 'Studio PC is offline. Open Host-Caster there to use Speaches speech to text. Type your side of the call meanwhile.' });
  });

  it('a refusal (key, model) ends talking at once; a slow answer only the second time in a row', async () => {
    const refused = ears({ transcribe: () => Promise.reject(new ProviderError('Model Systran/x is not installed (HTTP 404)', 404)) });
    let p = settle(refused.e.listen(opts().o));
    await refused.mic.play(scenes['quiet-one']!);
    expect(await p).toMatchObject({ name: 'NoSpeech', note: 'Speaches could not turn your words into text (Model Systran/x is not installed (HTTP 404)). Type your side of the call.' });

    const slow = ears({ transcribe: () => Promise.reject(new ProviderError('The provider took too long to answer')) });
    p = settle(slow.e.listen(opts().o));
    await slow.mic.play(scenes['quiet-one']!);
    const first = await p;
    expect(first).toBeInstanceOf(ProviderError);
    expect(first).not.toBeInstanceOf(NoSpeech);
    p = settle(slow.e.listen(opts().o));
    await slow.mic.play(scenes['quiet-one']!);
    expect(await p).toBeInstanceOf(NoSpeech);
  });

  it('a blocked microphone is MicBlocked, and the next listen asks again', async () => {
    const openMic = vi.fn(async (): Promise<Mic> => {
      throw new MicBlocked('Microphone access was blocked');
    });
    const { e } = ears({ openMic });
    await expect(e.listen(opts().o)).rejects.toBeInstanceOf(MicBlocked);
    await expect(e.listen(opts().o)).rejects.toBeInstanceOf(MicBlocked);
    expect(openMic).toHaveBeenCalledTimes(2);
  });

  it('a microphone waiting on a permission prompt: typed words (an abort) still go through at once', async () => {
    let allow: (m: Mic) => void = () => undefined;
    const mic = new FakeMic();
    const openMic = vi.fn(() => new Promise<Mic>((r) => (allow = r)));
    const { e } = ears({ openMic });
    const o = opts();
    const heard = settle(e.listen(o.o));
    o.signal.abort();
    expect(((await heard) as Error).message).toBe('aborted');
    // the prompt is answered later: the next listen uses that microphone (no second prompt)
    allow(mic);
    const next = opts();
    const again = settle(e.listen(next.o));
    next.signal.abort();
    await again;
    expect(openMic).toHaveBeenCalledTimes(1);
  });
});
