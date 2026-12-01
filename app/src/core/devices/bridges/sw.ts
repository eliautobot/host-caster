// Your devices, web: the page side of the service worker bridge (public/sw.js loads public/sw-remote.js). A media
// element plays swRemoteUrl(deviceId, songId); the worker posts {type: 'hc-remote', req, song, start, end} with a
// MessageChannel port to this page, and startSwBridge hands it to the range handler through a RangeSink that answers
// on the port: {head}, {chunk} (bytes transferred), {end: true}, {fail: {code, message}}. The worker sends
// {consumed: bytes} as the media element reads (the handler's credit) and {cancel: true} when it stops reading.
// Watchdog: when bytes wait in the worker and no credit came for 45 s, the page asks {ping: n} on the port; a worker
// that does not answer {pong: n} within 5 s is gone (stopped, crashed), and the read is cancelled, so the other device
// does not keep a stream open for nobody.
import type { RangeRequest, RangeSink } from '../types';

export type RangeHandler = (req: RangeRequest, sink: RangeSink, signal: AbortSignal) => Promise<void>;

/** sw-remote.js VERSION: the ping must answer this (2: the worker answers {ping} on a song's port) */
const BRIDGE_VERSION = 2;

export interface SwBridgeOptions {
  /** no credit for this long while bytes wait in the worker: ask it whether it is still there (default 45 s) */
  stallMs?: number;
  /** its answer must come within this long, else the read is cancelled (default 5 s) */
  pongMs?: number;
}

const STALL_MS = 45_000;
const PONG_MS = 5_000;

/** What startSwBridge needs of navigator.serviceWorker (tests pass a fake). */
export interface SwMessageSource {
  addEventListener(type: 'message', cb: (e: MessageEvent) => void): void;
  removeEventListener(type: 'message', cb: (e: MessageEvent) => void): void;
  startMessages?(): void;
}

/** What swBridgeReady needs of navigator.serviceWorker (tests pass a fake). */
export interface SwControllerSource {
  readonly controller: SwTarget | null;
}

interface SwTarget {
  postMessage(message: unknown, transfer: Transferable[]): void;
}

interface Running {
  handle: RangeHandler;
  stop: () => void;
  opts: SwBridgeOptions;
}

const running = new WeakMap<SwMessageSource, Running>();
const ready = new WeakMap<SwTarget, Promise<boolean>>();

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function serviceWorker(): ServiceWorkerContainer | undefined {
  return typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
}

/** The URL a media element plays for a song on another device (the service worker answers it). */
export function swRemoteUrl(deviceId: string, songId: string): string {
  return '/_hc_remote/' + encodeURIComponent(deviceId) + '/' + encodeURIComponent(songId);
}

/**
 * Answers the worker's song requests on this page with `handle` (receive.ts). Idempotent per container: calling it
 * again keeps the one listener and uses the newer handler. Returns stop, which also fails what is still streaming.
 */
export function startSwBridge(
  handle: RangeHandler,
  container: SwMessageSource | undefined = serviceWorker(),
  opts: SwBridgeOptions = {},
): () => void {
  if (!container) return () => {};
  const current = running.get(container);
  if (current) {
    current.handle = handle;
    current.opts = opts;
    return current.stop;
  }
  const streams = new Set<() => void>();
  const onMessage = (e: MessageEvent) => {
    const data: unknown = e.data;
    const port = e.ports?.[0];
    if (!isRecord(data) || data.type !== 'hc-remote' || !port) return;
    const r = rangeRequest(data);
    if (!r) {
      port.postMessage({ fail: { code: 'bad_range', message: 'Bad song request' } });
      return;
    }
    serve(r, port, bridge.handle, streams, bridge.opts);
  };
  const bridge: Running = {
    handle,
    opts,
    stop: () => {
      if (running.get(container) !== bridge) return;
      running.delete(container);
      container.removeEventListener('message', onMessage);
      for (const stopStream of [...streams]) stopStream();
    },
  };
  running.set(container, bridge);
  container.addEventListener('message', onMessage);
  // addEventListener alone does not start the worker's message queue
  container.startMessages?.();
  return bridge.stop;
}

function rangeRequest(data: Record<string, unknown>): RangeRequest | null {
  const { req, song, start, end } = data;
  if (typeof req !== 'string' || typeof song !== 'string' || !isCount(start)) return null;
  if (end === undefined || end === null) return { req, song, start };
  if (!isCount(end) || end < start) return null;
  return { req, song, start, end };
}

function give(cb: (bytes: number) => void, bytes: number): void {
  try {
    cb(bytes);
  } catch (err) {
    console.error('[hostcaster] sw bridge credit handler failed', err);
  }
}

/** An ArrayBuffer holding exactly `bytes`, to transfer: the view's own buffer when it is exact, else a copy. */
function ownBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = bytes.buffer;
  if (buf instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === buf.byteLength) return buf;
  return bytes.slice().buffer;
}

/**
 * One request: a RangeSink over the worker's port. chunk() takes the bytes (their buffer is transferred when the view
 * covers all of it, so the caller must not reuse them). Nothing goes to the worker after end, fail or its cancel.
 */
function serve(r: RangeRequest, port: MessagePort, handle: RangeHandler, streams: Set<() => void>, opts: SwBridgeOptions = {}): void {
  const ac = new AbortController();
  let done = false;
  let headSent = false;
  let owed = 0; // credit that came before anyone listened
  const credit: Array<(bytes: number) => void> = [];
  const stallMs = opts.stallMs ?? STALL_MS;
  const pongMs = opts.pongMs ?? PONG_MS;
  let sent = 0; // bytes posted to the worker
  let taken = 0; // bytes the worker reported read
  let watch: ReturnType<typeof setTimeout> | undefined;
  let pingId = 0;
  let awaiting = 0; // the ping waiting for its pong (0: none)

  const post = (msg: unknown, transfer: Transferable[] = []) => {
    if (done) return;
    try {
      port.postMessage(msg, transfer);
    } catch {
      // the worker is gone
    }
  };
  const finish = () => {
    done = true;
    streams.delete(stopStream);
    clearTimeout(watch);
    watch = undefined;
  };
  // the worker went quiet with bytes waiting: is it still there?
  const arm = () => {
    clearTimeout(watch);
    watch = undefined;
    awaiting = 0;
    if (done || sent <= taken) return;
    watch = setTimeout(stalled, stallMs);
  };
  const stalled = () => {
    if (done) return;
    awaiting = ++pingId;
    post({ ping: awaiting });
    watch = setTimeout(gone, pongMs);
  };
  // no answer: the worker was stopped or crashed; the read is cancelled (the other device frees its stream)
  const gone = () => {
    if (done) return;
    finish();
    ac.abort();
    port.onmessage = null;
    port.close();
  };
  // the bridge stops (sign-out): the worker answers 503, or errors the body when the head is out
  const stopStream = () => {
    post({ fail: { code: 'unreachable', message: 'Stopped' } });
    finish();
    ac.abort();
  };

  port.onmessage = (e: MessageEvent) => {
    const d: unknown = e.data;
    if (!isRecord(d)) return;
    if (isCount(d.consumed) && d.consumed > 0) {
      taken += d.consumed;
      arm();
      if (!credit.length) owed += d.consumed;
      for (const cb of credit) give(cb, d.consumed);
    } else if (isCount(d.pong)) {
      // still there (the media element just is not reading now, a pause): watch again
      if (d.pong === awaiting) arm();
    } else if (d.cancel === true) {
      finish();
      ac.abort();
      port.onmessage = null;
      port.close();
    }
  };

  const sink: RangeSink = {
    head(info) {
      if (headSent) return;
      headSent = true;
      post({ head: { total: info.total, start: info.start, end: info.end, mime: info.mime } });
    },
    chunk(bytes) {
      if (done || !bytes.byteLength) return;
      const buf = ownBuffer(bytes);
      sent += buf.byteLength;
      post({ chunk: new Uint8Array(buf) }, [buf]);
      if (!watch) arm();
    },
    end() {
      post({ end: true });
      finish();
    },
    fail(code, message) {
      post({ fail: { code, message } });
      finish();
    },
    onConsumed(cb) {
      credit.push(cb);
      if (owed) {
        const n = owed;
        owed = 0;
        give(cb, n);
      }
    },
  };

  streams.add(stopStream);
  let run: Promise<void>;
  try {
    run = handle(r, sink, ac.signal);
  } catch (err) {
    run = Promise.reject(err);
  }
  // the handler ends the sink itself; a throw before that = read_failed
  Promise.resolve(run).catch((err: unknown) => {
    if (!done) sink.fail('read_failed', errorText(err) || 'Could not read the song');
  });
}

/**
 * True when a service worker controls this page and has the bridge (answers the ping). A yes is kept per controller;
 * a no (an old worker, or no answer in time) is asked again next time.
 */
export function swBridgeReady(
  timeoutMs = 1500,
  container: SwControllerSource | undefined = serviceWorker(),
): Promise<boolean> {
  const sw = container?.controller;
  if (!sw) return Promise.resolve(false);
  const cached = ready.get(sw);
  if (cached) return cached;
  const asked = ping(sw, timeoutMs);
  ready.set(sw, asked);
  void asked.then((ok) => {
    if (!ok && ready.get(sw) === asked) ready.delete(sw);
  });
  return asked;
}

function ping(sw: SwTarget, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const done = (ok: boolean) => {
      clearTimeout(timer);
      port1.onmessage = null;
      port1.close();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    port1.onmessage = (e: MessageEvent) => {
      const d: unknown = e.data;
      done(isRecord(d) && d.type === 'hc-remote-pong' && d.v === BRIDGE_VERSION);
    };
    try {
      sw.postMessage({ type: 'hc-remote-ping' }, [port2]);
    } catch {
      done(false);
    }
  });
}
