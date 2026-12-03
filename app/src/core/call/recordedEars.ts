// Ears that record the listener and send each utterance to a speech-to-text provider (contract section 4): the
// desktop app (no recognizer of its own) and any device whose "listen with" is a provider. The microphone goes through
// voice activity detection (vad.ts): "Listening..." while they talk, the end after ~700 ms of quiet (or the 20 s cap,
// or Done), then the recording (WebM/Opus where MediaRecorder makes it, else WAV 16 kHz mono) goes to the provider,
// routed like the brains and voices (through the PC it runs on, end-to-end encrypted). Talking over a host stops them
// as soon as the detection hears clear talking (onVoice). When the provider's device cannot be reached, the device's
// own recognizer listens instead if it has one, else the call is typed (with the reason).
import { isRouteError } from '../ai/route';
import { ProviderError } from '../ai/http';
import { spokenWords } from '../stt/transcribe';
import type { Mic } from './mic';
import { MicBlocked, NoSpeech, type Ears, type ListenOptions } from './session';
import { BARGE_IN_VAD, Framer, Vad, type VadOptions } from './vad';
import { encodeWav, resample } from './wav';

/** the caption while the listener talks (their words are known only at the end) */
export const LISTENING = 'Listening...';

/** sound kept from before the start of speech (the first syllable), and after its end */
const PRE_MS = 300;
const POST_MS = 150;
/** while nobody talks the compressed recording starts over this often, so it never carries long silence */
const CLIP_RESTART_MS = 4000;

export interface RecordedEarsDeps {
  /** the provider's name, for the call's notes */
  name: string;
  openMic: () => Promise<Mic>;
  /** the words of one recording (rejects: RouteError when its device cannot be reached, ProviderError) */
  transcribe: (audio: Blob, signal: AbortSignal) => Promise<string>;
  /** the provider can be reached right now (its device online, or a fallback set): checked before each utterance */
  reachable?: () => boolean;
  /** why it cannot (a status's words) */
  unreachableWhy?: () => string | undefined;
  /** the device's own recognizer, which listens once the provider is out of reach */
  backup?: Ears;
  /** the backup took over (the provider's status notes it fell back) */
  onStandIn?: () => void;
  /** talking over a host stops them (a computer; a phone's speaker would talk over the microphone) */
  overlap: boolean;
  /** keep the microphone open between utterances this long (0 = let go after each one) */
  keepOpenMs?: number;
  vad?: VadOptions;
}

export class RecordedEars implements Ears {
  readonly kind = 'recorded' as const;
  readonly overlap: boolean;
  private mic?: Promise<Mic>;
  private floor?: number;
  private standIn?: Ears;
  private failures = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private active = 0;

  constructor(private deps: RecordedEarsDeps) {
    this.overlap = deps.overlap;
  }

  /** the ears listening for this call now: the device's own recognizer after the provider fell out of reach */
  get current(): Ears {
    return this.standIn ?? this;
  }

  async listen(opts: ListenOptions): Promise<string> {
    if (opts.signal.aborted) throw new Error('aborted');
    if (this.standIn) return this.standIn.listen(opts);
    if (this.deps.reachable && !this.deps.reachable()) return this.outOfReach(opts, this.deps.unreachableWhy?.());
    this.active++;
    clearTimeout(this.idle);
    try {
      // the microphone may wait on a permission prompt nobody answers yet: typed words (an abort) still go through
      const mic = await untilAborted(this.openMic(), opts.signal);
      const audio = await this.capture(mic, opts);
      if (!audio) return '';
      if (!this.deps.keepOpenMs) this.closeMic();
      const ctl = new AbortController();
      const stop = () => ctl.abort();
      opts.signal.addEventListener('abort', stop, { once: true });
      try {
        const text = spokenWords(await this.deps.transcribe(audio, ctl.signal));
        this.failures = 0;
        return text;
      } catch (err) {
        if (opts.signal.aborted || (err as Error)?.name === 'AbortError') throw new Error('aborted');
        if (isRouteError(err)) return this.outOfReach(opts, err.message);
        throw this.failed(err);
      } finally {
        opts.signal.removeEventListener('abort', stop);
      }
    } finally {
      this.active--;
      this.scheduleClose();
    }
  }

  release(): void {
    clearTimeout(this.idle);
    this.closeMic();
    this.floor = undefined;
    this.standIn?.release?.();
  }

  // ---- the microphone ---------------------------------------------------------------------------------------------

  private async openMic(): Promise<Mic> {
    this.mic ??= this.deps.openMic();
    try {
      return await this.mic;
    } catch (err) {
      // asked again next time (the listener may allow it meanwhile)
      this.mic = undefined;
      throw err instanceof MicBlocked || err instanceof NoSpeech ? err : new NoSpeech(err instanceof Error ? err.message : String(err));
    }
  }

  private closeMic(): void {
    const m = this.mic;
    this.mic = undefined;
    void m?.then((x) => x.close(), () => undefined);
  }

  private scheduleClose(): void {
    clearTimeout(this.idle);
    if (this.active || !this.mic) return;
    this.idle = setTimeout(() => this.closeMic(), this.deps.keepOpenMs || 0);
  }

  /** One utterance from the microphone: its recording, or undefined (nothing said before the end, or Done). */
  private capture(mic: Mic, opts: ListenOptions): Promise<Blob | undefined> {
    return new Promise<Blob | undefined>((resolve, reject) => {
      const vad = new Vad({ ...(opts.overHost ? BARGE_IN_VAD : {}), ...this.deps.vad, ...(this.floor !== undefined ? { floorDb: this.floor } : {}) });
      const framer = new Framer(mic.rate);
      const toSample = (ms: number) => Math.round((ms * mic.rate) / 1000);
      // PCM since the listen started (older parts dropped while nobody talks); first = the sample index of pcm[0]
      let pcm: Float32Array[] = [];
      let first = 0;
      let total = 0;
      let clip = mic.startClip();
      let clipFrom = 0;
      let state: 'waiting' | 'speaking' | 'done' = 'waiting';
      let startMs = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        state = 'done';
        off?.();
        clearTimeout(timer);
        this.floor = vad.floorDb;
      };
      const pcmClip = (fromMs: number, toMs: number): Blob => {
        const all = new Float32Array(total - first);
        let at = 0;
        for (const c of pcm) {
          all.set(c, at);
          at += c.length;
        }
        const a = Math.max(0, toSample(fromMs) - first);
        const b = Math.min(all.length, toSample(toMs) - first);
        return new Blob([encodeWav(resample(all.subarray(a, Math.max(a, b)), mic.rate))], { type: 'audio/wav' });
      };
      const end = (endMs: number) => {
        if (state !== 'speaking') return;
        cleanup();
        const wav = () => pcmClip(startMs - PRE_MS, endMs + POST_MS);
        if (!clip) return resolve(wav());
        mic.stopClip(true).then((b) => resolve(b && b.size ? b : wav()), () => resolve(wav()));
      };
      const nothing = () => {
        if (state === 'done') return;
        cleanup();
        if (clip) void mic.stopClip(false);
        resolve(undefined);
      };

      let off: (() => void) | undefined;
      off = mic.onAudio((chunk) => {
        if (state === 'done') return;
        pcm.push(chunk);
        total += chunk.length;
        framer.push(chunk, (level) => {
          if (state === 'done') return;
          const e = vad.push(level);
          if (e?.type === 'start') {
            state = 'speaking';
            startMs = e.atMs;
            opts.onVoice?.();
            opts.onPartial(LISTENING);
          } else if (e?.type === 'end') end(e.atMs);
          else if (state === 'waiting' && clip && vad.nowMs - clipFrom > CLIP_RESTART_MS && vad.recentVoice === 0) {
            void mic.stopClip(false);
            clip = mic.startClip();
            clipFrom = vad.nowMs;
          }
        });
        // nobody talks yet: only the last second (the pre-roll) is worth keeping
        if (state === 'waiting') {
          const keepFrom = total - toSample(1000);
          while (pcm.length > 1 && first + pcm[0]!.length <= keepFrom) first += pcm.shift()!.length;
        }
      });

      opts.signal.addEventListener('abort', () => {
        if (state === 'done') return;
        cleanup();
        if (clip) void mic.stopClip(false);
        reject(new Error('aborted'));
      });
      // Done, or the time is up: what was said so far
      const now = () => (state === 'speaking' ? end(vad.stop()?.atMs ?? vad.nowMs) : nothing());
      opts.finish.addEventListener('abort', now);
      timer = setTimeout(now, opts.maxMs);
      if (opts.finish.aborted) now();
    });
  }

  // ---- when it goes wrong -----------------------------------------------------------------------------------------

  /** The provider's device cannot be reached: the device's own recognizer listens from now on, else typing. */
  private outOfReach(opts: ListenOptions, why: string | undefined): Promise<string> {
    const backup = this.deps.backup;
    if (backup && backup.kind !== 'none') {
      clearTimeout(this.idle);
      this.closeMic();
      this.standIn = backup;
      this.deps.onStandIn?.();
      return backup.listen(opts);
    }
    const reason = why ? `${why.replace(/\.$/, '')}.` : `${this.deps.name} cannot be reached right now.`;
    return Promise.reject(new NoSpeech('stt unreachable', `${reason} Type your side of the call meanwhile.`));
  }

  /** A failed transcription: a refusal (key, model) at once, anything else (slow, busy) the second time in a row. */
  private failed(err: unknown): Error {
    this.failures++;
    const msg = err instanceof Error ? err.message : String(err);
    const refused = err instanceof ProviderError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
    if (refused || this.failures >= 2) return new NoSpeech(msg, `${this.deps.name} could not turn your words into text (${msg.replace(/\.$/, '')}). Type your side of the call.`);
    return err instanceof Error ? err : new Error(msg);
  }
}

/** `p`, or a rejection ('aborted') as soon as `signal` aborts; `p` itself goes on (an opened microphone is kept). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error('aborted'));
    signal.addEventListener('abort', stop, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', stop);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(err);
      },
    );
  });
}
