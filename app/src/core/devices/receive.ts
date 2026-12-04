// Your devices: the receiving side. Every bridge (desktop, Android, service worker) turns the media element's range
// requests into handleRangeRequest(), which asks the serving device over the link and writes into the bridge's sink,
// granting credit as the bridge's consumer reads. The next song's first 512 KB are fetched ahead (prefetchRemote):
// its first request is answered from them at once, in every bridge and the blob fallback. Also: the blob fallback (a whole song downloaded first, the last 3
// kept in memory, never the one a deck has loaded; one download at a time, cancellable, at most 200 MB) and fetchArt
// (a cover thumbnail stored as blob rart-<art>).
import { putBlob } from '../db';
import { currentLinks } from './link/context';
import { LinkError, type LinkManager } from './link/links';
import type { ReadHandle, ReadHandlers } from './link/session';
import { logRemote, noteRemoteSong, remoteLogLabel } from './remoteInfo';
import { parseRemoteRef, remoteArtId } from './remoteTracks';
import type { RangeHead, RangeRequest, RangeSink } from './types';

/**
 * Codes handed to RangeSink.fail (link ERROR codes plus the link's own): read_timeout = the serving device's file did
 * not answer in time; slow_read = the device answers but did not send the song in time; no_answer = the link was
 * checked and the device did not answer (also after one more try on a new link); link_lost = the link closed.
 */
export type RangeFailure =
  | 'offline'
  | 'unreachable'
  | 'not_found'
  | 'not_sharing'
  | 'busy'
  | 'read_failed'
  | 'read_timeout'
  | 'slow_read'
  | 'bad_range'
  | 'link_lost'
  | 'no_answer'
  | 'no_hub';

/** a streaming song is noted at most this often (the player's deck counts it as progress) */
const PROGRESS_NOTE_MS = 1000;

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

/** How one range request went, for the log line of a song that did not play (codes and timings, no titles). */
interface Steps {
  t0: number;
  /** time spent getting a link (all tries) */
  linkMs: number;
  /** the HEAD came this long after the request started */
  headMs?: number;
  transport?: string;
  tries: number;
  lastNote: number;
}

function logFailure(req: RangeRequest, code: string, steps: Steps): void {
  const where = remoteLogLabel(req.song);
  const total = Date.now() - steps.t0;
  const head = steps.headMs === undefined ? 'no head' : `head after ${steps.headMs} ms`;
  logRemote(
    `remote song ${where} failed: ${code} (link ${steps.linkMs} ms${steps.transport ? ` ${steps.transport}` : ''}, ${head}, ${total} ms in all, ${steps.tries} ${steps.tries === 1 ? 'try' : 'tries'}, from byte ${req.start})`,
  );
}

const retryText = (code: string) => (code === 'no_answer' ? 'The device did not answer' : 'The connection to the device was lost');

/**
 * Streams `req` (a byte range of a remote song) into `sink`. Resolves when the request is over: ended, failed (sink
 * told why, the song noted and logged) or aborted through `signal` (a seek or a closed player: nothing more is written
 * to the sink). A link that closes, or does not answer its check, before the HEAD: once more on a new link. When the
 * song's first bytes came ahead (prefetchRemote) and the range starts in them, the HEAD and those bytes are answered at
 * once and only the rest is asked for over the link.
 */
export async function handleRangeRequest(req: RangeRequest, sink: RangeSink, signal?: AbortSignal, links: LinksSource = defaultLinks): Promise<void> {
  const ref = parseRemoteRef(req.song);
  if (!ref) return sink.fail('not_found', 'Not a song of your devices');
  const mgr = links();
  if (!mgr) return sink.fail('no_hub', 'Your devices is not connected on this device');
  if (signal?.aborted) return;

  const steps: Steps = { t0: Date.now(), linkMs: 0, tries: 0, lastNote: 0 };
  const fail = (code: string, message: string) => {
    noteRemoteSong(req.song, 'failed', code);
    logFailure(req, code, steps);
    sink.fail(code, message);
  };
  // the bridge's consumption is credit for the READ running now; bytes answered from what came ahead are not
  const credit: Credit = { local: 0 };
  sink.onConsumed?.((n) => {
    const own = Math.min(credit.local, n);
    credit.local -= own;
    if (n > own) credit.handle?.consumed(n - own);
  });
  noteRemoteSong(req.song, 'waiting');

  let from = req.start;
  let known: { total: number } | undefined;
  const early = await aheadFor(req.song, req.start, signal);
  if (signal?.aborted) return;
  if (early) {
    const end = Math.min(req.end ?? early.total - 1, early.total - 1);
    const upto = Math.min(early.bytes.length - 1, end);
    steps.headMs = Date.now() - steps.t0;
    noteRemoteSong(req.song, 'streaming');
    const piece = early.bytes.slice(req.start, upto + 1);
    credit.local = piece.length;
    try {
      sink.head({ total: early.total, start: req.start, end, mime: early.mime });
      await sink.chunk(piece);
    } catch {
      return; // the sink let go
    }
    if (signal?.aborted) return;
    if (upto >= end) return sink.end();
    from = upto + 1;
    known = { total: early.total };
  }

  for (;;) {
    let link;
    const opening = Date.now();
    steps.tries++;
    try {
      link = await mgr.open(ref.deviceId);
    } catch (err) {
      if (signal?.aborted) return;
      steps.linkMs += Date.now() - opening;
      const f = failureOf(err);
      return fail(f.code, f.message);
    }
    steps.linkMs += Date.now() - opening;
    steps.transport = (link as { kind?: string }).kind;
    if (signal?.aborted) return;
    const outcome = await stream(link.read.bind(link), { song: ref.songId, start: from, end: req.end }, sink, signal, credit, known, {
      head: () => {
        steps.headMs ??= Date.now() - steps.t0;
        steps.lastNote = Date.now();
        noteRemoteSong(req.song, 'streaming');
      },
      data: () => {
        if (Date.now() - steps.lastNote < PROGRESS_NOTE_MS) return;
        steps.lastNote = Date.now();
        noteRemoteSong(req.song, 'streaming');
      },
      slow: () => noteRemoteSong(req.song, 'slow'),
      changed: () => dropAhead(req.song),
      fail,
    });
    // the link closed or did not answer before the first byte (it was closing as we asked, or it died without
    // closing): once more on a new one
    if (outcome.retry && steps.tries === 1 && !signal?.aborted) {
      noteRemoteSong(req.song, 'retrying', outcome.retry);
      continue;
    }
    if (outcome.retry && !signal?.aborted) fail(outcome.retry, retryText(outcome.retry));
    return;
  }
}

type ReadFn = (body: { song: string; start: number; end?: number }, handlers: ReadHandlers) => ReadHandle;

/** what stream() tells its caller as the READ goes */
interface StreamReport {
  head(): void;
  data(): void;
  slow(): void;
  /** the file is not the one whose first bytes came ahead any more (another size) */
  changed(): void;
  fail(code: string, message: string): void;
}

/** where the bridge's consumption goes: first `local` bytes answered here, then the READ running now */
interface Credit {
  local: number;
  handle?: ReadHandle;
}

type Outcome = { retry?: 'link_lost' | 'no_answer' };

/**
 * One READ into the sink, in order. retry: the link was lost (or did not answer) before anything reached the sink.
 * `known`: the HEAD already went to the sink (the song's start came ahead); this READ's HEAD must match it.
 */
function stream(
  read: ReadFn,
  body: { song: string; start: number; end?: number },
  sink: RangeSink,
  signal: AbortSignal | undefined,
  credit: Credit,
  known: { total: number } | undefined,
  report: StreamReport,
): Promise<Outcome> {
  return new Promise((resolve) => {
    let tail: Promise<void> = Promise.resolve();
    let over = false;
    let headed = false;
    const viaSink = Boolean(sink.onConsumed);
    const finish = (v: Outcome) => {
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
          finish({});
        }
      });
    };
    const handle = read(body, {
      head: (h: RangeHead) => {
        headed = true;
        report.head();
        if (!known) return then(() => sink.head(h));
        // the start went from what came ahead: the rest must be of the same file
        if (h.total === known.total && h.start === body.start) return;
        handle.cancel();
        report.changed();
        then(() => {
          report.fail('read_failed', 'The song changed on the other device');
          finish({});
        });
      },
      data: (bytes) => {
        report.data();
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
          finish({});
        });
      },
      error: (code, message) => {
        if ((code === 'link_lost' || code === 'no_answer') && !headed) return finish({ retry: code });
        then(() => {
          report.fail(code, code === 'link_lost' || code === 'no_answer' ? retryText(code) : message);
          finish({});
        });
      },
      slow: () => report.slow(),
    });
    credit.handle = handle;
    const abort = () => {
      handle.cancel();
      finish({});
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

// ------------------------------------------------------------------------------------------------ the next song's start

/**
 * The next song's first bytes are fetched ahead (stream.ts follows the player): the media element's first request for
 * it is answered from them at once, without waiting for the link, while the rest is asked for. Only the current and
 * the next song are kept (keepAhead), PREFETCH_BYTES each.
 */
export const PREFETCH_BYTES = 512 * 1024;

interface AheadBytes {
  total: number;
  mime: string;
  bytes: Uint8Array;
}

interface Ahead {
  ctrl: AbortController;
  /** the bytes, or undefined when they could not be fetched */
  ready: Promise<AheadBytes | undefined>;
  /** the serving device answered (its HEAD came): the bytes are on their way */
  coming: boolean;
  /** the fetch is over (ready has its answer) */
  over: boolean;
}

const ahead = new Map<string, Ahead>();

/** Fetches the first `size` bytes of `ref` in the background (once per song while it is kept). */
export function prefetchRemote(ref: string, links: LinksSource = defaultLinks, size = PREFETCH_BYTES): void {
  if (ahead.has(ref)) return;
  const remote = parseRemoteRef(ref);
  const mgr = links();
  if (!remote || !mgr) return;
  const ctrl = new AbortController();
  const entry: Ahead = { ctrl, ready: Promise.resolve(undefined), coming: false, over: false };
  entry.ready = fetchStart(mgr, remote.deviceId, remote.songId, size, ctrl.signal, () => (entry.coming = true));
  ahead.set(ref, entry);
  void entry.ready.then((got) => {
    entry.over = true;
    // nothing came: a later try may fetch it again (the song itself says why it does not play, if it does not)
    if (!got && ahead.get(ref) === entry) ahead.delete(ref);
  });
}

async function fetchStart(
  mgr: Pick<LinkManager, 'open'>,
  deviceId: string,
  songId: string,
  size: number,
  signal: AbortSignal,
  coming: () => void,
): Promise<AheadBytes | undefined> {
  const link = await mgr.open(deviceId).catch(() => undefined);
  if (!link || signal.aborted) return undefined;
  return new Promise((resolve) => {
    const parts: Uint8Array[] = [];
    let got = 0;
    let head: RangeHead | undefined;
    let over = false;
    let handle: ReadHandle | undefined;
    const done = (v: AheadBytes | undefined) => {
      if (over) return;
      over = true;
      signal.removeEventListener('abort', stop);
      resolve(v);
    };
    const stop = () => {
      handle?.cancel();
      done(undefined);
    };
    try {
      handle = link.read(
        { song: songId, start: 0, end: size - 1, window: size },
        {
          head: (h) => {
            head = h;
            coming();
          },
          data: (b) => {
            parts.push(b.slice());
            got += b.length;
          },
          end: () => {
            if (!head || got !== head.end - head.start + 1) return done(undefined);
            const bytes = new Uint8Array(got);
            let at = 0;
            for (const p of parts) {
              bytes.set(p, at);
              at += p.length;
            }
            done({ total: head.total, mime: head.mime, bytes });
          },
          error: () => done(undefined),
        },
      );
    } catch {
      return done(undefined);
    }
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

/**
 * The first bytes of `ref` when the range from `start` begins in them. A fetch whose bytes are on their way is waited
 * for; one the serving device has not answered yet is not (the request goes the usual way, with its own checks).
 */
async function aheadFor(ref: string, start: number, signal?: AbortSignal): Promise<AheadBytes | undefined> {
  const entry = ahead.get(ref);
  if (!entry) return undefined;
  if (!entry.over && !entry.coming) return undefined;
  const stopped = new Promise<undefined>((resolve) => {
    if (signal?.aborted) resolve(undefined);
    signal?.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  const got = await Promise.race([entry.ready, stopped]);
  return got && start < got.bytes.length && start < got.total ? got : undefined;
}

function dropAhead(ref: string): void {
  const entry = ahead.get(ref);
  if (!entry) return;
  ahead.delete(ref);
  entry.ctrl.abort();
}

/** Only these songs' first bytes are kept (the current and the next song); the others go, their fetches stop. */
export function keepAhead(refs: Iterable<string | undefined>): void {
  const keep = new Set(refs);
  for (const ref of [...ahead.keys()]) if (!keep.has(ref)) dropAhead(ref);
}

/** @internal the songs whose first bytes are kept or coming (tests) */
export const aheadSongs = (): string[] => [...ahead.keys()];
/** @internal true once the first bytes of `ref` are here (tests) */
export const aheadDone = (ref: string): Promise<boolean> => ahead.get(ref)?.ready.then(Boolean) ?? Promise.resolve(false);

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

/** forget the downloaded songs and the first bytes fetched ahead, and stop the downloads (sign-out) */
export function dropRemoteBlobs(): void {
  abortRemoteBlobs();
  keepAhead([]);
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
