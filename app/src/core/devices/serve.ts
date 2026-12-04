// Your devices: answers the other devices' requests on THIS device (the serving side of a link). Only while this
// device shares, only songs in its published catalog, at most 6 songs at once (ERROR busy). Device songs are read
// from the platform's own URL with a Range header (desktop app://.../_device/, Android /_hostcaster_device_/), local
// songs with blob.slice. A device song's file that does not answer in time (a music folder on a sleeping or busy
// network drive) ends with ERROR read_timeout instead of keeping the player waiting. A cover goes as a thumbnail of
// at most 320 px (WebP, else JPEG), made here.
import { getBlob } from '../db';
import { deviceSongUrl } from '../library/device/url';
import type { Track } from '../types';
import type { LinkErrorCode } from './link/protocol';
import { LinkAbort, type Outgoing, type Responder } from './link/session';

export const MAX_STREAMS = 6;
/**
 * A device song's file must start answering within this long, and each next piece of it come within FILE_READ_MS,
 * else ERROR read_timeout. Below the player's own limit for a song whose device answers (session.ts READ_HEAD_MS 25 s),
 * so the player hears why.
 */
export const FILE_START_MS = 20_000;
export const FILE_READ_MS = 20_000;
const REFUSE_CLOSE_MS = 200;
export const THUMB_PX = 320;
const ART_AT_ONCE = 3;
const THUMB_CACHE = 64;

export interface ServeSource {
  sharing(): boolean;
  /**
   * `device` is an approved device of the account right now. A request from any other device gets ERROR not_sharing
   * and its link closes (a removed device that kept a direct link open). Default: every device the link let in.
   */
  approved?(device: string): boolean;
  /** a song of this device's published catalog */
  song(songId: string): Promise<Track | undefined>;
  /** a cover of this device's published catalog */
  art(art: string): Promise<Blob | undefined>;
  /** a local song's file (default: the blobs table) */
  blob?(ref: string): Promise<Blob | undefined>;
  /** a device song's URL on this device (default: its scanner's url()) */
  deviceUrl?(track: Track): Promise<string>;
  /** default: fetch */
  fetch?: typeof fetch;
  /** default: thumbnail() */
  thumbnail?(blob: Blob): Promise<Blob>;
  /** a device song's file limits (default FILE_START_MS, FILE_READ_MS; 0 = none) */
  fileStartMs?: number;
  fileReadMs?: number;
}

/** A failure with an ERROR code for the other device. */
class ServeError extends Error {
  constructor(
    readonly code: LinkErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface Source {
  total: number;
  start: number;
  end: number;
  mime: string;
  /** sends the bytes start..end through `out` */
  pump(out: Outgoing): Promise<void>;
  close(): void;
}

export class Server {
  private streams = 0;
  private arts = 0;
  private artQueue: (() => void)[] = [];
  private thumbs = new Map<string, Promise<Blob>>();
  private listeners = new Set<(active: number) => void>();

  constructor(private src: ServeSource) {}

  /** songs being sent right now */
  get active(): number {
    return this.streams;
  }

  onActive(cb: (active: number) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private setStreams(n: number) {
    this.streams = n;
    for (const cb of this.listeners) cb(n);
  }

  readonly respond: Responder = (request, out, link) => {
    if (link && this.src.approved && !this.src.approved(link.peer)) {
      out.error('not_sharing', 'This device does not share its music with that device');
      // a moment for the ERROR to leave (a relay or memory transport drops what is queued at close)
      setTimeout(() => link.close('not-approved'), REFUSE_CLOSE_MS);
      return;
    }
    if (!this.src.sharing()) return out.error('not_sharing', 'This device does not share its music right now');
    if (request.kind === 'art') return void this.art(request.body.art, out);
    if (this.streams >= MAX_STREAMS) return out.error('busy', 'This device is sending too many songs at once');
    this.setStreams(this.streams + 1);
    void this.read(request.body.song, request.body.start, request.body.end, out).finally(() => this.setStreams(this.streams - 1));
  };

  private async read(songId: string, start: number, end: number | undefined, out: Outgoing): Promise<void> {
    let source: Source | undefined;
    try {
      const track = await this.src.song(songId);
      if (!track || (track.source !== 'local' && track.source !== 'device')) throw new ServeError('not_found', 'This song is not shared from this device');
      if (out.signal.aborted) return;
      source = track.source === 'local' ? await this.localSource(track, start, end) : await this.deviceSource(track, start, end, out.signal);
      if (out.signal.aborted) return;
      out.head({ total: source.total, start: source.start, end: source.end, mime: source.mime });
      await source.pump(out);
      out.end();
    } catch (err) {
      if (err instanceof LinkAbort || out.signal.aborted) return;
      if (err instanceof ServeError) out.error(err.code, err.message);
      else out.error('read_failed', `The file could not be read: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      source?.close();
    }
  }

  private async localSource(track: Track, start: number, end: number | undefined): Promise<Source> {
    const blob = this.src.blob ? await this.src.blob(track.ref) : (await getBlob(track.ref))?.blob;
    if (!blob) throw new ServeError('not_found', 'The file is not on this device any more');
    const total = blob.size;
    const range = clampRange(start, end, total);
    return {
      total,
      ...range,
      mime: track.file?.mime || blob.type || 'application/octet-stream',
      async pump(out) {
        let at = range.start;
        while (at <= range.end) {
          const n = await out.ready();
          const piece = new Uint8Array(await blob.slice(at, Math.min(range.end + 1, at + n)).arrayBuffer());
          if (!piece.length) throw new ServeError('read_failed', 'The file ended early');
          await out.write(piece);
          at += piece.length;
        }
      },
      close: () => undefined,
    };
  }

  private async deviceSource(track: Track, start: number, end: number | undefined, signal: AbortSignal): Promise<Source> {
    const url = this.src.deviceUrl ? await this.src.deviceUrl(track) : await deviceSongUrl(track);
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    signal.addEventListener('abort', stop);
    const f = this.src.fetch ?? fetch;
    const startMs = this.src.fileStartMs ?? FILE_START_MS;
    let late = false;
    const lateTimer =
      startMs > 0
        ? setTimeout(() => {
            late = true;
            ctrl.abort();
          }, startMs)
        : undefined;
    let res: Response;
    try {
      res = await f(url, { headers: { Range: `bytes=${start}-${end ?? ''}` }, signal: ctrl.signal });
    } catch (err) {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) throw new LinkAbort('Cancelled');
      if (late) throw new ServeError('read_timeout', `The music folder took more than ${Math.round(startMs / 1000)} s to open the file`);
      throw new ServeError('read_failed', `The file could not be opened (${err instanceof Error ? err.message : String(err)})`);
    } finally {
      clearTimeout(lateTimer);
    }
    const close = () => {
      signal.removeEventListener('abort', stop);
      ctrl.abort();
    };
    if (res.status === 416) {
      close();
      throw new ServeError('bad_range', 'That part of the file does not exist');
    }
    if (res.status === 404) {
      close();
      throw new ServeError('not_found', 'The file is not on this device any more');
    }
    if (!res.ok || !res.body) {
      close();
      throw new ServeError('read_failed', `The file could not be opened (${res.status})`);
    }
    const mime = track.file?.mime || res.headers.get('content-type') || 'application/octet-stream';
    const cr = parseContentRange(res.headers.get('content-range'));
    let total: number;
    // a 200 answer is the whole file: the bytes before `start` are skipped below
    let skip = 0;
    if (res.status === 206 && cr) {
      total = cr.total;
      skip = Math.max(0, start - cr.start);
    } else {
      total = Number(res.headers.get('content-length') ?? track.file?.size ?? 0);
      skip = start;
    }
    if (!(total > 0)) total = track.file?.size ?? 0;
    let range: { start: number; end: number };
    try {
      range = clampRange(start, end, total);
    } catch (err) {
      close();
      throw err;
    }
    const reader = res.body.getReader();
    const readMs = this.src.fileReadMs ?? FILE_READ_MS;
    // the next piece of the file, within readMs (a drive that stops answering mid-song says so)
    const next = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (!(readMs > 0)) return reader.read();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const slow = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ServeError('read_timeout', `The music folder took more than ${Math.round(readMs / 1000)} s to read the file`)), readMs);
      });
      return Promise.race([reader.read(), slow]).finally(() => clearTimeout(timer));
    };
    return {
      total,
      ...range,
      mime,
      async pump(out) {
        let left = range.end - range.start + 1;
        while (left > 0) {
          const { value, done } = await next();
          if (done) throw new ServeError('read_failed', 'The file ended early');
          let bytes = value;
          if (skip) {
            const s = Math.min(skip, bytes.length);
            bytes = bytes.subarray(s);
            skip -= s;
          }
          if (bytes.length > left) bytes = bytes.subarray(0, left);
          if (!bytes.length) continue;
          await out.write(bytes);
          left -= bytes.length;
        }
      },
      close: () => {
        void reader.cancel().catch(() => undefined);
        close();
      },
    };
  }

  // ------------------------------------------------------------------------------------------------ covers

  private async art(art: string, out: Outgoing): Promise<void> {
    await this.artSlot();
    try {
      if (out.signal.aborted) return;
      const blob = await this.src.art(art);
      if (!blob) return out.error('not_found', 'No such cover here');
      const thumb = await this.thumb(art, blob);
      if (out.signal.aborted) return;
      const bytes = new Uint8Array(await thumb.arrayBuffer());
      out.head({ total: bytes.length, start: 0, end: bytes.length - 1, mime: thumb.type || 'image/jpeg' });
      await out.write(bytes);
      out.end();
    } catch (err) {
      if (!(err instanceof LinkAbort) && !out.signal.aborted) out.error('read_failed', 'The cover could not be read');
    } finally {
      this.arts--;
      this.artQueue.shift()?.();
    }
  }

  private artSlot(): Promise<void> {
    if (this.arts < ART_AT_ONCE) {
      this.arts++;
      return Promise.resolve();
    }
    return new Promise((resolve) =>
      this.artQueue.push(() => {
        this.arts++;
        resolve();
      }),
    );
  }

  private thumb(art: string, blob: Blob): Promise<Blob> {
    let p = this.thumbs.get(art);
    if (!p) {
      const make = this.src.thumbnail ?? thumbnail;
      p = make(blob).catch((err: unknown) => {
        this.thumbs.delete(art);
        // no image decoder here: a small original goes as it is
        if (blob.size <= 256 * 1024) return blob;
        throw err;
      });
      this.thumbs.set(art, p);
      if (this.thumbs.size > THUMB_CACHE) this.thumbs.delete(this.thumbs.keys().next().value!);
    }
    return p;
  }
}

/** start..end (inclusive) inside a file of `total` bytes; ServeError bad_range when it is not. */
export function clampRange(start: number, end: number | undefined, total: number): { start: number; end: number } {
  if (!(total > 0) || start >= total || (end !== undefined && end < start)) throw new ServeError('bad_range', 'That part of the file does not exist');
  return { start, end: Math.min(end ?? total - 1, total - 1) };
}

/** 'bytes 0-99/1234' -> its parts (an unsatisfied range has none) */
export function parseContentRange(v: string | null): { start: number; end: number; total: number } | undefined {
  const m = v ? /bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(v) : null;
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : undefined;
}

/** A cover made small for the trip: at most `max` px on its long side, WebP (JPEG where WebP is not encoded). */
export async function thumbnail(blob: Blob, max = THUMB_PX): Promise<Blob> {
  if (typeof createImageBitmap !== 'function') throw new Error('No image decoder here');
  const bmp = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height, 1));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(w, h);
      const g = canvas.getContext('2d');
      if (!g) throw new Error('No 2D canvas here');
      g.drawImage(bmp, 0, 0, w, h);
      const webp = await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 });
      return webp.type === 'image/webp' ? webp : canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('No 2D canvas here');
    g.drawImage(bmp, 0, 0, w, h);
    const encode = (type: string, q: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, q));
    const webp = await encode('image/webp', 0.82);
    if (webp && webp.type === 'image/webp') return webp;
    const jpeg = await encode('image/jpeg', 0.85);
    if (!jpeg) throw new Error('The cover could not be made smaller');
    return jpeg;
  } finally {
    bmp.close();
  }
}
