// The microphone for recorded speech to text (recordedEars.ts): getUserMedia with echo cancellation, its sound as PCM
// chunks (voice activity detection, and WAV where nothing better can be recorded) and, where MediaRecorder can, a
// WebM/Opus (or Ogg/Opus) recording of the same sound. Browser glue only; the logic is in recordedEars.ts.
import { MicBlocked, NoSpeech } from './session';

export interface Mic {
  /** the PCM sample rate */
  readonly rate: number;
  /** PCM chunks (mono, `rate`) as they come; returns unsubscribe */
  onAudio(cb: (pcm: Float32Array) => void): () => void;
  /** starts a compressed recording (WebM/Opus); false = this device cannot, the ears send WAV */
  startClip(): boolean;
  /** the compressed recording since startClip (undefined if none); `keep` false throws it away */
  stopClip(keep?: boolean): Promise<Blob | undefined>;
  close(): void;
}

const CLIP_TYPES = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus'];

interface Recorder {
  state: string;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}
type RecorderCtor = (new (stream: MediaStream, opts: { mimeType: string; audioBitsPerSecond?: number }) => Recorder) & { isTypeSupported?(t: string): boolean };

/** The recording format this device's MediaRecorder makes, if it makes one of ours. */
export function clipType(): string | undefined {
  const R = (globalThis as { MediaRecorder?: RecorderCtor }).MediaRecorder;
  return R?.isTypeSupported ? CLIP_TYPES.find((t) => R.isTypeSupported!(t)) : undefined;
}

/** getUserMedia's refusals as the call's errors: blocked (ask again) or no microphone (type instead). */
export function micError(err: unknown): Error {
  const name = (err as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return new MicBlocked('Microphone access was blocked');
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return new NoSpeech('no microphone', 'No microphone was found, so type your side of the call.');
  if (name === 'NotReadableError' || name === 'AbortError') return new NoSpeech('microphone busy', 'Another app is using the microphone, so type your side of the call.');
  return new NoSpeech(err instanceof Error ? err.message : String(err));
}

export async function openMic(): Promise<Mic> {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  const Ctx = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!md?.getUserMedia || !Ctx) throw new NoSpeech('no microphone', 'This device cannot record here, so type your side of the call.');
  let stream: MediaStream;
  try {
    stream = await md.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  } catch (err) {
    throw micError(err);
  }
  const ctx = new Ctx();
  if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor: everywhere, no extra module to load (an AudioWorklet needs one); 2048 frames ~ 43 ms at 48 kHz
  const proc = ctx.createScriptProcessor(2048, 1, 1);
  const listeners = new Set<(pcm: Float32Array) => void>();
  proc.onaudioprocess = (e) => {
    const pcm = new Float32Array(e.inputBuffer.getChannelData(0));
    for (const cb of listeners) cb(pcm);
  };
  source.connect(proc);
  // a processor only runs when connected on; its output stays silent (never written)
  proc.connect(ctx.destination);

  const type = clipType();
  const R = (globalThis as { MediaRecorder?: RecorderCtor }).MediaRecorder;
  // the recording now and its own chunks (a stopping one still hands in its last chunk)
  let rec: { r: Recorder; chunks: Blob[] } | undefined;
  let closed = false;

  return {
    rate: ctx.sampleRate,
    onAudio(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    startClip() {
      if (!type || !R || closed) return false;
      try {
        const r = new R(stream, { mimeType: type, audioBitsPerSecond: 32_000 });
        const chunks: Blob[] = [];
        r.ondataavailable = (e) => {
          if (e.data.size) chunks.push(e.data);
        };
        r.start(250);
        rec = { r, chunks };
        return true;
      } catch {
        return false;
      }
    },
    stopClip(keep = true) {
      const cur = rec;
      rec = undefined;
      if (!cur || cur.r.state === 'inactive') return Promise.resolve(undefined);
      return new Promise<Blob | undefined>((resolve) => {
        cur.r.onstop = () => resolve(keep && cur.chunks.length ? new Blob(cur.chunks, { type: type!.split(';')[0] }) : undefined);
        cur.r.stop();
      });
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      if (rec && rec.r.state !== 'inactive') rec.r.stop();
      rec = undefined;
      proc.onaudioprocess = null;
      source.disconnect();
      proc.disconnect();
      for (const t of stream.getTracks()) t.stop();
      void ctx.close().catch(() => undefined);
    },
  };
}
