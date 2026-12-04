import { afterEach, describe, expect, it } from 'vitest';
import type { Track } from '../types';
import { memoryPair } from './link/memory';
import { Link, type ReadHandlers } from './link/session';
import { MAX_STREAMS, Server, clampRange, parseContentRange, type ServeSource } from './serve';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bytesOf = (size: number, seed = 3) => Uint8Array.from({ length: size }, (_, i) => (i * 7 + seed) & 0xff);
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a).equals(Buffer.from(b));

function track(id: string, source: Track['source'], ref: string, mime = 'audio/mpeg'): Track {
  return { id, title: id, artist: 'A', album: 'B', durationMs: 1000, source, ref, playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0, file: { name: `${id}.mp3`, size: 0, mime } };
}

/** a device-song file server that honors Range like the desktop/Android handlers */
function fileServer(files: Record<string, Uint8Array>, opts: { ignoreRange?: boolean } = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const file = files[url];
    if (!file) return new Response('missing', { status: 404 });
    const range = /bytes=(\d+)-(\d*)/.exec(new Headers(init?.headers).get('range') ?? '');
    if (!range || opts.ignoreRange) return new Response(file.slice(), { status: 200, headers: { 'content-type': 'audio/flac', 'content-length': String(file.length) } });
    const start = Number(range[1]);
    if (start >= file.length) return new Response('', { status: 416, headers: { 'content-range': `bytes */${file.length}` } });
    const end = range[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
    // the body comes in odd-sized pieces, like a real stream
    const body = file.slice(start, end + 1);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < body.length; i += 10_007) c.enqueue(body.slice(i, i + 10_007));
        c.close();
      },
    });
    return new Response(stream, { status: 206, headers: { 'content-type': 'audio/flac', 'content-range': `bytes ${start}-${end}/${file.length}`, 'content-length': String(end - start + 1) } });
  }) as typeof fetch;
}

const links: Link[] = [];
function setup(src: Partial<ServeSource> & { songs: Record<string, Track>; blobs?: Record<string, Blob>; files?: Record<string, Uint8Array>; creditWaitMs?: number }) {
  let sharing = true;
  let approved = true;
  const server = new Server({
    sharing: () => sharing,
    approved: () => approved,
    song: async (id) => src.songs[id],
    art: src.art ?? (async () => undefined),
    blob: async (ref) => src.blobs?.[ref],
    deviceUrl: async (t) => `file://${t.ref}`,
    fetch: src.fetch ?? fileServer(Object.fromEntries(Object.entries(src.files ?? {}).map(([k, v]) => [`file://${k}`, v]))),
    thumbnail: src.thumbnail,
    fileStartMs: src.fileStartMs,
    fileReadMs: src.fileReadMs,
  });
  const [ta, tb] = memoryPair({ chunkSize: 16_384 });
  const player = new Link({ me: 'P', peer: 'S', role: 'player', transport: ta, serves: false });
  const serving = new Link({ me: 'S', peer: 'P', role: 'server', transport: tb, serves: true, respond: server.respond, creditWaitMs: src.creditWaitMs });
  links.push(player, serving);
  return { server, player, serving, setSharing: (on: boolean) => (sharing = on), setApproved: (on: boolean) => (approved = on) };
}

afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

/** reads a range and consumes as it arrives */
function get(player: Link, body: { song: string; start: number; end?: number; window?: number }, consume = true) {
  const parts: Uint8Array[] = [];
  let head: unknown;
  let h!: ReturnType<Link['read']>;
  const done = new Promise<{ ok: boolean; code?: string; message?: string }>((resolve) => {
    const handlers: ReadHandlers = {
      head: (x) => (head = x),
      data: (b) => {
        parts.push(b.slice());
        if (consume) h.consumed(b.length);
      },
      end: () => resolve({ ok: true }),
      error: (code, message) => resolve({ ok: false, code, message }),
    };
    h = player.read(body, handlers);
  });
  return { done, head: () => head, bytes: () => Buffer.concat(parts), handle: () => h };
}

describe('serving songs', () => {
  const local = bytesOf(150_000);
  const device = bytesOf(220_000, 9);
  const songs = { s1: track('s1', 'local', 'blob-1'), s2: track('s2', 'device', 'desktop:f/a.flac', 'audio/flac') };
  const base = { songs, blobs: { 'blob-1': new Blob([local], { type: 'audio/mpeg' }) }, files: { 'desktop:f/a.flac': device } };

  it('serves a local song: whole, a closed range and an open-ended range', async () => {
    const { player } = setup(base);
    const all = get(player, { song: 's1', start: 0 });
    expect(await all.done).toEqual({ ok: true });
    expect(all.head()).toEqual({ total: 150_000, start: 0, end: 149_999, mime: 'audio/mpeg' });
    expect(same(all.bytes(), local)).toBe(true);

    const mid = get(player, { song: 's1', start: 1000, end: 4999 });
    expect(await mid.done).toEqual({ ok: true });
    expect(mid.head()).toEqual({ total: 150_000, start: 1000, end: 4999, mime: 'audio/mpeg' });
    expect(same(mid.bytes(), local.subarray(1000, 5000))).toBe(true);

    const tail = get(player, { song: 's1', start: 120_000 });
    expect(await tail.done).toEqual({ ok: true });
    expect(tail.head()).toEqual({ total: 150_000, start: 120_000, end: 149_999, mime: 'audio/mpeg' });
    expect(same(tail.bytes(), local.subarray(120_000))).toBe(true);

    // an end past the file is cut at the file's end
    const over = get(player, { song: 's1', start: 149_000, end: 999_999 });
    expect(await over.done).toEqual({ ok: true });
    expect(same(over.bytes(), local.subarray(149_000))).toBe(true);
  });

  it('serves a device song through its URL with Range (206 and a server that ignores Range)', async () => {
    const { player } = setup(base);
    const r = get(player, { song: 's2', start: 50_000 });
    expect(await r.done).toEqual({ ok: true });
    expect(r.head()).toEqual({ total: 220_000, start: 50_000, end: 219_999, mime: 'audio/flac' });
    expect(same(r.bytes(), device.subarray(50_000))).toBe(true);

    const plain = setup({ ...base, fetch: fileServer({ 'file://desktop:f/a.flac': device }, { ignoreRange: true }) });
    const p = get(plain.player, { song: 's2', start: 100_000, end: 100_999 });
    expect(await p.done).toEqual({ ok: true });
    expect(same(p.bytes(), device.subarray(100_000, 101_000))).toBe(true);
  });

  it('refuses a bad range, a song not in the catalog, a missing file', async () => {
    const { player } = setup({ ...base, blobs: {} });
    expect(await get(player, { song: 's1', start: 0 }).done).toMatchObject({ ok: false, code: 'not_found' });
    expect(await get(player, { song: 'nope', start: 0 }).done).toMatchObject({ ok: false, code: 'not_found' });
    const two = setup(base);
    expect(await get(two.player, { song: 's1', start: 150_000 }).done).toMatchObject({ ok: false, code: 'bad_range' });
    expect(await get(two.player, { song: 's1', start: 10, end: 5 }).done).toMatchObject({ ok: false, code: 'bad_range' });
    expect(await get(two.player, { song: 's2', start: 220_000 }).done).toMatchObject({ ok: false, code: 'bad_range' });
  });

  it('answers not_sharing while sharing is off', async () => {
    const { player, setSharing } = setup(base);
    setSharing(false);
    expect(await get(player, { song: 's1', start: 0 }).done).toMatchObject({ ok: false, code: 'not_sharing' });
    setSharing(true);
    expect(await get(player, { song: 's1', start: 0, end: 9 }).done).toEqual({ ok: true });
  });

  it('refuses a device that is not approved any more and closes its link', async () => {
    const { player, serving, server, setApproved } = setup(base);
    expect(await get(player, { song: 's1', start: 0, end: 9 }).done).toEqual({ ok: true });
    setApproved(false);
    expect(await get(player, { song: 's1', start: 0 }).done).toMatchObject({ ok: false, code: 'not_sharing' });
    await wait(260);
    expect(serving.closed).toBe(true);
    expect(serving.closeReason).toBe('not-approved');
    expect(player.closed).toBe(true);
    expect(server.active).toBe(0);
  });

  it('a player that stops reading without a cancel loses its stream after the credit wait, and the slot frees', async () => {
    const { player, server } = setup({ ...base, creditWaitMs: 80 });
    const held = Array.from({ length: MAX_STREAMS }, () => get(player, { song: 's1', start: 0, window: 16_384 }, false));
    await wait(30);
    expect(server.active).toBe(MAX_STREAMS);
    expect(await get(player, { song: 's1', start: 0, end: 9 }).done).toMatchObject({ ok: false, code: 'busy' });
    // nobody cancels: after 80 ms without credit every answer ends with read_failed
    for (const h of held) expect(await h.done).toMatchObject({ ok: false, code: 'read_failed' });
    await wait(10);
    expect(server.active).toBe(0);
    expect(await get(player, { song: 's1', start: 0, end: 99 }).done).toEqual({ ok: true });
  });

  it("a device song's file that does not open in time: read_timeout, not a hang, and the slot frees", async () => {
    // a music folder on a network drive that does not answer: the file's URL never answers until it is let go
    const hung = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch;
    const { player, server } = setup({ ...base, fetch: hung, fileStartMs: 80 });
    const t0 = Date.now();
    const r = get(player, { song: 's2', start: 0 });
    expect(await r.done).toMatchObject({ ok: false, code: 'read_timeout' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(75);
    expect(r.head()).toBeUndefined();
    await wait(10);
    expect(server.active).toBe(0);
  });

  it('a file that stops answering mid-song: read_timeout after what came', async () => {
    const stalls = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(device.slice(0, 50_000));
          },
        }),
        { status: 206, headers: { 'content-type': 'audio/flac', 'content-range': `bytes 0-${device.length - 1}/${device.length}`, 'content-length': String(device.length) } },
      )) as unknown as typeof fetch;
    const { player, server } = setup({ ...base, fetch: stalls, fileReadMs: 80 });
    const r = get(player, { song: 's2', start: 0 });
    expect(await r.done).toMatchObject({ ok: false, code: 'read_timeout' });
    expect(r.head()).toEqual({ total: 220_000, start: 0, end: 219_999, mime: 'audio/flac' });
    expect(r.bytes().length).toBe(50_000);
    await wait(10);
    expect(server.active).toBe(0);
  });

  it('sends at most 6 songs at once: the 7th is busy, and a slot frees when one ends', async () => {
    const { player, server } = setup(base);
    // nobody reads: each answer stops at its 16 KB window
    const held = Array.from({ length: MAX_STREAMS }, () => get(player, { song: 's1', start: 0, window: 16_384 }, false));
    await wait(30);
    expect(server.active).toBe(MAX_STREAMS);
    const seventh = get(player, { song: 's1', start: 0 });
    expect(await seventh.done).toMatchObject({ ok: false, code: 'busy' });
    held[0]!.handle().cancel();
    await wait(20);
    expect(server.active).toBe(MAX_STREAMS - 1);
    const again = get(player, { song: 's1', start: 0, end: 99 });
    expect(await again.done).toEqual({ ok: true });
    for (const h of held.slice(1)) h.handle().cancel();
    await wait(20);
    expect(server.active).toBe(0);
  });

  it('answers a cover with a small image', async () => {
    const img = new Blob([bytesOf(5000, 1)], { type: 'image/jpeg' });
    const { player } = setup({ ...base, art: async (a) => (a === 'art-1' ? img : undefined), thumbnail: async (b) => new Blob([await b.slice(0, 1000).arrayBuffer()], { type: 'image/webp' }) });
    const parts: Uint8Array[] = [];
    const res = await new Promise<{ code?: string; mime?: string }>((resolve) => {
      let mime = '';
      const h = player.art('art-1', {
        head: (x) => (mime = x.mime),
        data: (b) => {
          parts.push(b.slice());
          h.consumed(b.length);
        },
        end: () => resolve({ mime }),
        error: (code) => resolve({ code }),
      });
    });
    expect(res).toEqual({ mime: 'image/webp' });
    expect(Buffer.concat(parts).length).toBe(1000);
    const missing = await new Promise<string>((resolve) => player.art('art-2', { head: () => undefined, data: () => undefined, end: () => resolve('end'), error: (c) => resolve(c) }));
    expect(missing).toBe('not_found');
  });

  it('ranges and Content-Range parse', () => {
    expect(clampRange(0, undefined, 10)).toEqual({ start: 0, end: 9 });
    expect(clampRange(3, 100, 10)).toEqual({ start: 3, end: 9 });
    expect(() => clampRange(10, undefined, 10)).toThrow();
    expect(() => clampRange(0, undefined, 0)).toThrow();
    expect(parseContentRange('bytes 5-9/10')).toEqual({ start: 5, end: 9, total: 10 });
    expect(parseContentRange('bytes */10')).toBeUndefined();
    expect(parseContentRange(null)).toBeUndefined();
  });
});
