// The next song's first bytes fetched ahead (receive.ts prefetchRemote): the media element's first request for it is
// answered from them at once in every bridge (desktop, Android, service worker) and the blob fallback, without a round
// trip over the link; the rest comes over the link as usual; a file that changed meanwhile says so.
import { afterEach, describe, expect, it } from 'vitest';
import type { Track } from '../types';
import { startAndroidBridge, type HostCasterRemotePlugin } from './bridges/android';
import { startDesktopBridge } from './bridges/desktop';
import { startSwBridge, type SwMessageSource } from './bridges/sw';
import { LinkError } from './link/links';
import { memoryPair, type MemoryTransport } from './link/memory';
import { decodeFrame } from './link/protocol';
import { Link } from './link/session';
import { PREFETCH_BYTES, aheadDone, aheadSongs, dropRemoteBlobs, handleRangeRequest, keepAhead, prefetchRemote, remoteSongBlobUrl, type LinksSource } from './receive';
import { Server } from './serve';
import type { DesktopRemoteBridge, RangeHead, RangeRequest, RangeSink } from './types';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEV = 'dev1';
const REF = `${DEV}/s1`;
const song = Uint8Array.from({ length: 2_000_000 }, (_, i) => (i * 11 + 3) & 0xff);
const track: Track = { id: 's1', title: 'Song', artist: 'A', album: 'B', durationMs: 1, source: 'local', ref: 'blob-1', playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0, file: { name: 'a.mp3', size: song.length, mime: 'audio/mpeg' } };
/** each hop over the link takes this long: a round trip is at least twice that */
const HOP_MS = 25;

const made: Link[] = [];
afterEach(() => {
  keepAhead([]);
  dropRemoteBlobs();
  for (const l of made.splice(0)) l.close();
});

function world(file: { bytes: Uint8Array } = { bytes: song }) {
  const server = new Server({
    sharing: () => true,
    song: async (id) => (id === 's1' ? track : undefined),
    art: async () => undefined,
    blob: async () => new Blob([file.bytes as BlobPart], { type: 'audio/mpeg' }),
  });
  const [ta, tb] = memoryPair({ chunkSize: 16_384, tickMs: HOP_MS });
  const player = new Link({ me: 'me', peer: DEV, role: 'player', transport: ta, serves: false });
  const serving = new Link({ me: DEV, peer: 'me', role: 'server', transport: tb, serves: true, respond: server.respond });
  made.push(player, serving);
  const src: LinksSource = () => ({
    open: async (device: string) => {
      if (device !== DEV) throw new LinkError('offline', 'The device is offline');
      return player;
    },
  });
  /** the READs the player sent: where each started */
  const reads = () =>
    (ta as MemoryTransport).sent
      .map((f) => decodeFrame(f))
      .filter((f) => f.type === 'read')
      .map((f) => (f.type === 'read' ? f.body.start : -1));
  return { src, player, server, reads };
}

/** fetches the song's start ahead and waits until it is here */
async function ahead(w: ReturnType<typeof world>) {
  await w.player.ready;
  prefetchRemote(REF, w.src);
  expect(await aheadDone(REF)).toBe(true);
}

/** a sink that notes when the head and the bytes came, and reports what it read as consumed */
function timedSink(t0: () => number) {
  const parts: Uint8Array[] = [];
  let headAt = -1;
  let firstBytesAt = -1;
  let ended = false;
  let failed: string | undefined;
  let consumed: ((n: number) => void) | undefined;
  const s: RangeSink = {
    head: () => (headAt = performance.now() - t0()),
    chunk: (b) => {
      if (firstBytesAt < 0) firstBytesAt = performance.now() - t0();
      parts.push(b.slice());
      setTimeout(() => consumed?.(b.length), 0);
    },
    end: () => (ended = true),
    fail: (code) => (failed = code),
    onConsumed: (cb) => (consumed = cb),
  };
  return { s, bytes: () => Buffer.concat(parts), headAt: () => headAt, firstBytesAt: () => firstBytesAt, ended: () => ended, failed: () => failed, firstChunk: () => parts[0]?.length ?? 0 };
}

describe('the next song fetched ahead', () => {
  it('its first request is answered at once (no link round trip); the rest comes over the link', async () => {
    // without: the head waits for a round trip
    const plain = world();
    await plain.player.ready;
    let t0 = performance.now();
    const a = timedSink(() => t0);
    await handleRangeRequest({ req: 'a', song: REF, start: 0 }, a.s, undefined, plain.src);
    expect(a.failed()).toBeUndefined();
    expect(a.headAt()).toBeGreaterThanOrEqual(2 * HOP_MS - 5);

    const w = world();
    await ahead(w);
    expect(w.reads()).toEqual([0]);
    t0 = performance.now();
    const b = timedSink(() => t0);
    await handleRangeRequest({ req: 'b', song: REF, start: 0 }, b.s, undefined, w.src);
    expect(b.failed()).toBeUndefined();
    expect(b.ended()).toBe(true);
    expect(b.headAt()).toBeLessThan(10);
    expect(b.firstBytesAt()).toBeLessThan(10);
    expect(b.firstChunk()).toBe(PREFETCH_BYTES);
    expect(Buffer.from(song).equals(b.bytes())).toBe(true);
    // the prefetch, then the rest from where it ended
    expect(w.reads()).toEqual([0, PREFETCH_BYTES]);
    console.log(`[prefetch] next song's head: ${a.headAt().toFixed(0)} ms over the link, ${b.headAt().toFixed(1)} ms from what came ahead (${HOP_MS} ms per hop)`);
  });

  it('a range inside what came ahead is answered from it alone; one past it goes over the link', async () => {
    const w = world();
    await ahead(w);
    const t0 = performance.now();
    const k = timedSink(() => t0);
    await handleRangeRequest({ req: 'c', song: REF, start: 1000, end: 4999 }, k.s, undefined, w.src);
    expect(k.ended()).toBe(true);
    expect(Buffer.from(song.subarray(1000, 5000)).equals(k.bytes())).toBe(true);
    const far = timedSink(() => t0);
    await handleRangeRequest({ req: 'd', song: REF, start: 1_500_000 }, far.s, undefined, w.src);
    expect(Buffer.from(song.subarray(1_500_000)).equals(far.bytes())).toBe(true);
    expect(w.reads()).toEqual([0, 1_500_000]);
  });

  it('a file that changed since its start was fetched: the request says so and the old start is dropped', async () => {
    const file = { bytes: song };
    const w = world(file);
    await ahead(w);
    file.bytes = song.subarray(0, 1_200_000);
    const k = timedSink(() => 0);
    await handleRangeRequest({ req: 'e', song: REF, start: 0 }, k.s, undefined, w.src);
    expect(k.failed()).toBe('read_failed');
    expect(aheadSongs()).toEqual([]);
  });

  it('only the current and the next song are kept; the others go and their fetch stops', async () => {
    const w = world();
    await w.player.ready;
    prefetchRemote(REF, w.src);
    prefetchRemote(`${DEV}/s2`, w.src);
    expect(aheadSongs().sort()).toEqual([REF, `${DEV}/s2`]);
    keepAhead([REF, undefined]);
    expect(aheadSongs()).toEqual([REF]);
    keepAhead([]);
    expect(aheadSongs()).toEqual([]);
    await wait(4 * HOP_MS);
    expect(w.server.active).toBe(0);
  });

  it('the blob fallback starts from what came ahead too', async () => {
    const w = world();
    await ahead(w);
    const url = await remoteSongBlobUrl(REF, { links: w.src });
    const blob = await (await fetch(url)).arrayBuffer();
    expect(Buffer.from(song).equals(Buffer.from(blob))).toBe(true);
    expect(w.reads()).toEqual([0, PREFETCH_BYTES]);
  });
});

describe('the next song fetched ahead, through each bridge', () => {
  it('desktop: the main process gets the head and the first 512 KB at once', async () => {
    const w = world();
    await ahead(w);
    const calls: { kind: string; at: number; bytes?: number }[] = [];
    let t0 = 0;
    let request!: (r: RangeRequest) => void;
    let consumed!: (e: { req: string; bytes: number }) => void;
    let got = 0;
    const done = new Promise<void>((resolve) => {
      const bridge: DesktopRemoteBridge = {
        onRequest: (cb) => ((request = cb), () => undefined),
        head: () => calls.push({ kind: 'head', at: performance.now() - t0 }),
        chunk: (req, bytes) => {
          calls.push({ kind: 'chunk', at: performance.now() - t0, bytes: bytes.length });
          got += bytes.length;
          setTimeout(() => consumed({ req, bytes: bytes.length }), 0);
        },
        end: () => resolve(),
        fail: () => resolve(),
        onConsumed: (cb) => ((consumed = cb), () => undefined),
        onCancel: () => () => undefined,
      };
      startDesktopBridge((r, s, sig) => handleRangeRequest(r, s, sig, w.src), bridge);
    });
    t0 = performance.now();
    request({ req: 'd1', song: REF, start: 0 });
    await done;
    expect(calls[0]).toMatchObject({ kind: 'head' });
    expect(calls[0]!.at).toBeLessThan(10);
    expect(calls[1]).toMatchObject({ kind: 'chunk', bytes: PREFETCH_BYTES });
    expect(calls[1]!.at).toBeLessThan(10);
    expect(got).toBe(song.length);
  });

  it('Android: the plugin gets the head and the first 512 KB at once', async () => {
    const w = world();
    await ahead(w);
    const listeners = new Map<string, (e: unknown) => void>();
    const seen: { kind: string; at: number; bytes?: number }[] = [];
    let t0 = 0;
    let got = 0;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => (finish = resolve));
    const p = {
      status: async () => ({ base: '/_hostcaster_remote_/tok/' }),
      head: async () => {
        seen.push({ kind: 'head', at: performance.now() - t0 });
        return { ok: true };
      },
      chunk: async (o: { req: string; data: string }) => {
        const n = Buffer.from(o.data, 'base64').length;
        seen.push({ kind: 'chunk', at: performance.now() - t0, bytes: n });
        got += n;
        setTimeout(() => listeners.get('consumed')?.({ req: o.req, bytes: n }), 0);
        return { ok: true };
      },
      end: async () => {
        finish();
        return { ok: true };
      },
      fail: async () => {
        finish();
        return { ok: true };
      },
      addListener: async (event: string, cb: (e: unknown) => void) => {
        listeners.set(event, cb);
        return { remove: async () => void listeners.delete(event) };
      },
    } as unknown as HostCasterRemotePlugin;
    startAndroidBridge((r, s, sig) => handleRangeRequest(r, s, sig, w.src), p);
    await wait(0);
    t0 = performance.now();
    listeners.get('request')!({ req: 'a1', song: REF, start: 0 });
    await done;
    expect(seen[0]!.kind).toBe('head');
    expect(seen[0]!.at).toBeLessThan(10);
    expect(seen[1]).toMatchObject({ kind: 'chunk', bytes: PREFETCH_BYTES });
    expect(seen[1]!.at).toBeLessThan(40);
    expect(got).toBe(song.length);
  });

  it('service worker: the worker gets the head and the first 512 KB at once', async () => {
    const w = world();
    await ahead(w);
    const listeners = new Set<(e: MessageEvent) => void>();
    const container: SwMessageSource = {
      addEventListener: (_t, cb) => listeners.add(cb),
      removeEventListener: (_t, cb) => listeners.delete(cb),
    };
    const stop = startSwBridge((r, s, sig) => handleRangeRequest(r, s, sig, w.src), container);
    const { port1, port2 } = new MessageChannel();
    const seen: { kind: string; at: number; bytes?: number }[] = [];
    let got = 0;
    const t0 = performance.now();
    const done = new Promise<void>((resolve) => {
      port1.onmessage = (e: MessageEvent) => {
        const d = e.data as { head?: RangeHead; chunk?: Uint8Array; end?: boolean; fail?: unknown };
        if (d.head) seen.push({ kind: 'head', at: performance.now() - t0 });
        if (d.chunk) {
          seen.push({ kind: 'chunk', at: performance.now() - t0, bytes: d.chunk.byteLength });
          got += d.chunk.byteLength;
          port1.postMessage({ consumed: d.chunk.byteLength });
        }
        if (d.end || d.fail) resolve();
      };
    });
    for (const cb of listeners) cb({ data: { type: 'hc-remote', req: 'w1', song: REF, start: 0 }, ports: [port2] } as unknown as MessageEvent);
    await done;
    port1.close();
    stop();
    expect(seen[0]!.kind).toBe('head');
    expect(seen[0]!.at).toBeLessThan(10);
    expect(seen[1]).toMatchObject({ kind: 'chunk', bytes: PREFETCH_BYTES });
    expect(got).toBe(song.length);
  });
});
