// Your devices: the receiving side. Every bridge (desktop, Android, service worker) turns the media element's range
// requests into handleRangeRequest(), which asks the serving device over the link and writes into the bridge's sink,
// granting credit as the bridge's consumer reads. Also: the blob fallback (a whole song downloaded first, the last 3
// kept in memory, never the one a deck has loaded; one download at a time, cancellable, at most 200 MB) and fetchArt
// (a cover thumbnail stored as blob rart-<art>).
import { putBlob } from '../db';
import { currentLinks } from './link/context';
import { LinkError, type LinkManager } from './link/links';
import type { ReadHandle, ReadHandlers } from './link/session';
import { parseRemoteRef, remoteArtId } from './remoteTracks';
import type { RangeHead, RangeRequest, RangeSink } from './types';

/** Codes handed to RangeSink.fail (link ERROR codes plus the link's own). */
export type RangeFailure = 'offline' | 'unreachable' | 'not_found' | 'not_sharing' | 'busy' | 'read_failed' | 'bad_range' | 'link_lost' | 'no_hub';

const ART_TIMEOUT_MS = 20_000;
const BLOB_KEEP = 3;
/** the blob fallback holds the whole song in memory: bigger songs are refused (code 'too_big') */
export const BLOB_MAX_BYTES = 200 * 1024 * 1024;

/** The links to use (tests pass their own). */
export type LinksSource = () => Pick<LinkManager, 'open'> | undefined;
const defaultLinks: LinksSource = () => currentLinks()?.links;

function failureOf(err: unknown): { code: RangeFailure; message: string } {
  if (err instanceof LinkError) {
    const code: RangeFailure =
      err.code === 'offline' ? 'offline' : err.code === 'not_sharing' ? 'not_sharing' : err.code === 'no_hub' ? 'no_hub' : 'unreachable';
    return { code, message: err.message };
  }
  return { code: 'unreachable', message: err instanceof Error ? err.message : String(err) };
}

/**
 * Streams `req` (a byte range of a remote song) into `sink`. Resolves when the request is over: ended, failed (sink
 * told why) or aborted through `signal` (a seek or a closed player: nothing more is written to the sink).
 */
export async function handleRangeRequest(req: RangeRequest, sink: RangeSink, signal?: AbortSignal, links: LinksSource = defaultLinks): Promise<void> {
  const ref = parseRemoteRef(req.song);
  if (!ref) return sink.fail('not_found', 'Not a song of your devices');
  const mgr = links();
  if (!mgr) return sink.fail('no_hub', 'Your devices is not connected on this device');
  if (signal?.aborted) return;

  let tries = 0;
  for (;;) {
    let link;
    try {
      link = await mgr.open(ref.deviceId);
    } catch (err) {
      if (signal?.aborted) return;
      const f = failureOf(err);
      return sink.fail(f.code, f.message);
    }
    if (signal?.aborted) return;
    const outcome = await stream(link.read.bind(link), { song: ref.songId, start: req.start, end: req.end }, sink, signal);
    // the link closed before the first byte (it was closing as we asked): once more on a new one
    if (outcome === 'retry' && tries++ === 0 && !signal?.aborted) continue;
    if (outcome === 'retry') sink.fail('link_lost', 'The connection to the device was lost');
    return;
  }
}

type ReadFn = (body: { song: string; start: number; end?: number }, handlers: ReadHandlers) => ReadHandle;

/** One READ into the sink, in order. 'retry': the link was lost before anything reached the sink. */
function stream(read: ReadFn, body: { song: string; start: number; end?: number }, sink: RangeSink, signal?: AbortSignal): Promise<'done' | 'retry'> {
  return new Promise((resolve) => {
    let tail: Promise<void> = Promise.resolve();
    let over = false;
    let headed = false;
    const viaSink = Boolean(sink.onConsumed);
    const finish = (v: 'done' | 'retry') => {
      if (over) return;
      over = true;
      signal?.removeEventListener('abort', abort);
      resolve(v);
    };
    // everything reaches the sink in order; a sink that throws ends the request
    const then = (fn: () => void | Promise<void>) => {
      tail = tail.then(async () => {
        if (over) return;
        try {
          await fn();
        } catch {
          handle.cancel();
          finish('done');
        }
      });
    };
    const handle = read(body, {
      head: (h: RangeHead) => {
        headed = true;
        then(() => sink.head(h));
      },
      data: (bytes) => {
        // a sink may take the buffer (the service worker bridge transfers it): count it first
        const copy = bytes.slice();
        const n = copy.length;
        then(async () => {
          await sink.chunk(copy);
          if (!viaSink) handle.consumed(n);
        });
      },
      end: () => {
        then(() => {
          sink.end();
          finish('done');
        });
      },
      error: (code, message) => {
        if (code === 'link_lost' && !headed) return finish('retry');
        then(() => {
          sink.fail(code, code === 'link_lost' ? 'The connection to the device was lost' : message);
          finish('done');
        });
      },
    });
    if (viaSink) sink.onConsumed!((n) => handle.consumed(n));
    const abort = () => {
      handle.cancel();
      finish('done');
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

// ------------------------------------------------------------------------------------------------ whole songs

const kept = new Map<string, { url: string; blob: Blob }>();
const loading = new Map<string, { promise: Promise<string>; ctrl: AbortController }>();
let pinned: () => Iterable<string> = () => [];

/** Codes a blob download rejects with besides the RangeFailure ones: 'aborted' (cancelled), 'too_big' (over the cap). */
export type BlobFailure = RangeFailure | 'aborted' | 'too_big';

const blobError = (code: BlobFailure, message: string) => Object.assign(new Error(message), { code });

/**
 * The refs of the songs loaded in a deck right now (stream.ts asks the player): their blob URLs are never revoked to
 * make room, whatever downloads finish later.
 */
export function setBlobPins(fn: (() => Iterable<string>) | undefined): void {
  pinned = fn ?? (() => []);
}

export interface BlobOptions {
  /** aborted when the player moves on: the download stops and the promise rejects with code 'aborted' */
  signal?: AbortSignal;
  links?: LinksSource;
  /** default BLOB_MAX_BYTES */
  maxBytes?: number;
}

/**
 * Downloads a whole remote song into memory (where no bridge streams it); the last 3 are kept. Returns a blob URL.
 * Only the newest download runs: starting one stops every other (the person skipped on). Rejects with an Error that
 * has a `code` (BlobFailure).
 */
export function remoteSongBlobUrl(ref: string, opts: BlobOptions | LinksSource = {}): Promise<string> {
  const o: BlobOptions = typeof opts === 'function' ? { links: opts } : opts;
  if (o.signal?.aborted) return Promise.reject(blobError('aborted', 'Stopped'));
  const have = kept.get(ref);
  if (have) {
    kept.delete(ref);
    kept.set(ref, have); // most recent last
    return Promise.resolve(have.url);
  }
  for (const [other, l] of loading) if (other !== ref) l.ctrl.abort();
  let entry = loading.get(ref);
  // a download of this song that was just stopped (A, B, back to A) does not count
  if (!entry || entry.ctrl.signal.aborted) {
    const ctrl = new AbortController();
    const promise = download(ref, o.links ?? defaultLinks, ctrl.signal, o.maxBytes ?? BLOB_MAX_BYTES).finally(() => {
      if (loading.get(ref)?.ctrl === ctrl) loading.delete(ref);
    });
    entry = { promise, ctrl };
    loading.set(ref, entry);
  }
  const { ctrl } = entry;
  o.signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
  return entry.promise;
}

/** stops the downloads of every song for which `keep(ref)` is false (the player moved on) */
export function abortRemoteBlobs(keep: (ref: string) => boolean = () => false): void {
  for (const [ref, l] of loading) if (!keep(ref)) l.ctrl.abort();
}

async function download(ref: string, links: LinksSource, signal: AbortSignal, maxBytes: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  let mime = 'application/octet-stream';
  let failure: { code: BlobFailure; message: string } | undefined;
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const tooBig = () => {
    failure ??= { code: 'too_big', message: `The song is bigger than ${Math.round(maxBytes / (1024 * 1024))} MB` };
    stop.abort();
  };
  // a stop answers at once, also while the link is still opening (the request then ends by itself, writing nothing)
  const stopped = new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }));
  try {
    const request = handleRangeRequest(
      { req: `blob-${Date.now()}`, song: ref, start: 0 },
      {
        head: (h) => {
          mime = h.mime;
          if (h.total > maxBytes) tooBig();
        },
        chunk: (b) => {
          size += b.length;
          if (size > maxBytes) return tooBig();
          parts.push(b);
        },
        end: () => undefined,
        fail: (code, message) => (failure ??= { code: code as BlobFailure, message }),
      },
      stop.signal,
      links,
    );
    request.catch(() => undefined);
    await Promise.race([request, stopped]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  if (failure?.code === 'too_big') throw blobError(failure.code, failure.message);
  if (signal.aborted) throw blobError('aborted', 'Stopped');
  if (failure) throw blobError(failure.code, failure.message);
  if (stop.signal.aborted) throw blobError('aborted', 'Stopped');
  const blob = new Blob(parts as BlobPart[], { type: mime });
  const url = URL.createObjectURL(blob);
  kept.set(ref, { url, blob });
  evict();
  return url;
}

/** the oldest kept songs go (their URLs revoked) until 3 are left; a song loaded in a deck stays whatever the count */
function evict(): void {
  if (kept.size <= BLOB_KEEP) return;
  const keep = new Set(pinned());
  for (const [ref, v] of [...kept]) {
    if (kept.size <= BLOB_KEEP) return;
    if (keep.has(ref)) continue;
    kept.delete(ref);
    URL.revokeObjectURL(v.url);
  }
}

/** forget the downloaded songs and stop the downloads (sign-out) */
export function dropRemoteBlobs(): void {
  abortRemoteBlobs();
  for (const v of kept.values()) URL.revokeObjectURL(v.url);
  kept.clear();
}

// ------------------------------------------------------------------------------------------------ covers

/**
 * Fetches a cover thumbnail from `deviceId` over the link and stores it as blob rart-<art> (C1 calls this after a
 * catalog pull, see catalog.ts ArtFetcher). True when stored; undefined when not now (offline, no answer).
 */
export async function fetchArt(deviceId: string, art: string, links: LinksSource = defaultLinks): Promise<true | undefined> {
  const mgr = links();
  if (!mgr) return undefined;
  const link = await mgr.open(deviceId).catch(() => undefined);
  if (!link) return undefined;
  const got = await new Promise<{ mime: string; parts: Uint8Array[] } | undefined>((resolve) => {
    const parts: Uint8Array[] = [];
    let mime = 'image/jpeg';
    const timer = setTimeout(() => {
      handle.cancel();
      resolve(undefined);
    }, ART_TIMEOUT_MS);
    const done = (v: { mime: string; parts: Uint8Array[] } | undefined) => {
      clearTimeout(timer);
      resolve(v);
    };
    const handle = link.art(art, {
      head: (h) => (mime = h.mime),
      data: (b) => {
        parts.push(b.slice());
        handle.consumed(b.length);
      },
      end: () => done({ mime, parts }),
      error: () => done(undefined),
    });
  });
  if (!got || !got.parts.length || !got.mime.startsWith('image/')) return undefined;
  await putBlob(new Blob(got.parts as BlobPart[], { type: got.mime }), remoteArtId(art));
  return true;
}
