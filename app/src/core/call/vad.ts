// Voice activity detection for recorded speech to text (recordedEars.ts): is the listener talking, and when did they
// stop? Energy per 20 ms frame against a noise floor that follows the room (down fast, up slowly, frozen while they
// talk), with a hangover: speech starts after enough loud frames close together and ends after ~700 ms of quiet, or
// at the 20 s cap. Pure and frame-driven (time = frames), so it runs the same on recorded fixtures in tests.

export interface VadOptions {
  /** one frame (ms) */
  frameMs?: number;
  /** a frame is voice when this much above the noise floor (dB) */
  marginDb?: number;
  /** once talking, quieter frames still count as voice (the ends of words): this much less margin (dB) */
  holdDb?: number;
  /** and never below this (dBFS): a silent room does not make a whisper of noise "speech" */
  minDb?: number;
  /** speech starts when `onsetFrames` of the last `onsetWindow` frames are voice */
  onsetFrames?: number;
  onsetWindow?: number;
  /** speech ends after this long without voice */
  hangoverMs?: number;
  /** one utterance is at most this long (then it ends) */
  maxMs?: number;
  /** the room's noise floor when already known (the microphone stayed open since the last utterance) */
  floorDb?: number;
  /** without a known floor: the first frames (no speech can start in them) set it */
  calibrateFrames?: number;
}

export type VadEvent =
  /** `atMs`: the first loud frame of the onset (what to keep from) */
  | { type: 'start'; atMs: number }
  /** `atMs`: the end of the last loud frame; capped = the length cap ended it, not a pause */
  | { type: 'end'; atMs: number; capped: boolean };

export const DEFAULT_VAD: Required<Omit<VadOptions, 'floorDb'>> = {
  frameMs: 20,
  marginDb: 12,
  holdDb: 5,
  minDb: -55,
  onsetFrames: 6,
  onsetWindow: 10,
  hangoverMs: 700,
  maxMs: 20_000,
  calibrateFrames: 10,
};

/**
 * Over a host's voice (barge-in): only clear, sustained speech at a talking level counts (the host's own voice leaking
 * back from the speaker is quieter than someone talking into the microphone, and echo cancellation takes most of it).
 */
export const BARGE_IN_VAD: VadOptions = { marginDb: 13, minDb: -40, onsetFrames: 10, onsetWindow: 15 };

export class Vad {
  private o: Required<Omit<VadOptions, 'floorDb'>>;
  private floor: number;
  private calibration: number[] | undefined;
  private frame = 0;
  private recent: boolean[] = [];
  private startFrame?: number;
  private lastVoice = -1;
  private done = false;

  constructor(opts: VadOptions = {}) {
    this.o = { ...DEFAULT_VAD, ...opts };
    this.floor = opts.floorDb ?? this.o.minDb;
    this.calibration = opts.floorDb === undefined && this.o.calibrateFrames > 0 ? [] : undefined;
  }

  /** speech has started and not ended */
  get speaking(): boolean {
    return this.startFrame !== undefined && !this.done;
  }

  /** the utterance ended (one per Vad) */
  get ended(): boolean {
    return this.done;
  }

  /** the room's noise floor now (dBFS) */
  get floorDb(): number {
    return this.floor;
  }

  /** ms since the first frame */
  get nowMs(): number {
    return this.frame * this.o.frameMs;
  }

  /** frames with voice among the last few (barge-in and the clip restart look at it) */
  get recentVoice(): number {
    return this.recent.filter(Boolean).length;
  }

  /** One frame's loudness (dBFS): the event it causes, if any. */
  push(levelDb: number): VadEvent | undefined {
    if (this.done) return undefined;
    const o = this.o;
    const i = this.frame++;
    const level = Number.isFinite(levelDb) ? levelDb : -100;
    if (this.calibration) {
      // the room before anyone talks: the quieter half of the first frames (someone already talking only raises it a
      // little, and the floor comes down in their first pause)
      this.calibration.push(level);
      if (this.calibration.length < o.calibrateFrames) return undefined;
      const quiet = [...this.calibration].sort((a, b) => a - b).slice(0, Math.ceil(this.calibration.length / 2));
      this.floor = quiet.reduce((a, b) => a + b, 0) / quiet.length;
      this.calibration = undefined;
      return undefined;
    }
    const hold = this.startFrame !== undefined ? o.holdDb : 0;
    const voice = level > Math.max(this.floor + o.marginDb - hold, o.minDb - hold);
    // the floor follows the room between words: down at once, up slowly (a fan that starts, a louder street)
    if (!voice) this.floor += (level - this.floor) * (level < this.floor ? 0.3 : 0.05);
    if (voice) this.lastVoice = i;
    this.recent.push(voice);
    if (this.recent.length > o.onsetWindow) this.recent.shift();

    if (this.startFrame === undefined) {
      if (this.recentVoice < o.onsetFrames) return undefined;
      const first = i - this.recent.length + 1 + this.recent.indexOf(true);
      this.startFrame = first;
      return { type: 'start', atMs: first * o.frameMs };
    }
    if ((i + 1 - this.startFrame) * o.frameMs >= o.maxMs) {
      this.done = true;
      return { type: 'end', atMs: (i + 1) * o.frameMs, capped: true };
    }
    if ((i - this.lastVoice) * o.frameMs >= o.hangoverMs) {
      this.done = true;
      return { type: 'end', atMs: (this.lastVoice + 1) * o.frameMs, capped: false };
    }
    return undefined;
  }

  /** The listener tapped Done (or the time ran out): the utterance ends now. */
  stop(): VadEvent | undefined {
    if (this.done || this.startFrame === undefined) return undefined;
    this.done = true;
    return { type: 'end', atMs: this.frame * this.o.frameMs, capped: false };
  }
}

/** The loudness of samples[from, to) in dBFS (-100 for digital silence). */
export function levelDb(samples: Float32Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i]! * samples[i]!;
  const rms = Math.sqrt(sum / Math.max(1, to - from));
  return rms > 1e-5 ? 20 * Math.log10(rms) : -100;
}

/** Cuts PCM chunks of any size into frames of `frameMs` and gives each frame's loudness. */
export class Framer {
  private size: number;
  private buf: Float32Array;
  private fill = 0;

  constructor(rate: number, frameMs = DEFAULT_VAD.frameMs) {
    this.size = Math.max(1, Math.round((rate * frameMs) / 1000));
    this.buf = new Float32Array(this.size);
  }

  push(chunk: Float32Array, onFrame: (levelDb: number) => void): void {
    let at = 0;
    while (at < chunk.length) {
      const n = Math.min(this.size - this.fill, chunk.length - at);
      this.buf.set(chunk.subarray(at, at + n), this.fill);
      this.fill += n;
      at += n;
      if (this.fill === this.size) {
        this.fill = 0;
        onFrame(levelDb(this.buf));
      }
    }
  }
}
