import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBlob } from '../db';
import type { Track } from '../types';
import { LinkError } from './link/links';
import { memoryPair, type MemoryTransport, type MemoryTransportOptions } from './link/memory';
import { Link } from './link/session';
import { abortRemoteBlobs, dropRemoteBlobs, fetchArt, handleRangeRequest, remoteSongBlobUrl, setBlobPins, type LinksSource } from './receive';
import { Server } from './serve';
import type { RangeHead, RangeSink } from './types';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEV = 'dev1';
const song = Uint8Array.from({ length: 5_000_000 }, (_, i) => (i * 13 + 5) & 0xff);
const track: Track = { id: 's1', title: 'Song', artist: 'A', album: 'B', durationMs: 1, source: 'local', ref: 'blob-1', playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0, file: { name: 'a.mp3', size: song.length, mime: 'audio/mpeg' } };

interface Pair {
  player: Link;
  serving: Link;
  ta: MemoryTransport;
  server: Server;
}

const made: Link[] = [];
function pair(net: MemoryTransportOptions = {}): Pair {
  const server = new Server({
    sharing: () => true,
    song: async (id) => (/^s\d$/.test(id) ? track : undefined),
    art: async (a) => (a === 'cover-1' ? new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/jpeg' }) : undefined),
    blob: async () => new Blob([song], { type: 'audio/mpeg' }),
    thumbnail: async (b) => b,
  });
  const [ta, tb] = memoryPair({ chunkSize: 16_384, ...net });
  const player = new Link({ me: 'me', peer: DEV, role: 'player', transport: ta, serves: false });
  const serving = new Link({ me: DEV, peer: 'me', role: 'server', transport: tb, serves: true, respond: server.respond });
  made.push(player, serving);
  return { player, serving, ta, server };
}

/** a LinkManager stand-in: hands out the pair's player link, a new pair once the old one closed */
function manager(first = pair()) {
  let cur = first;
  let opens = 0;
  const src: LinksSource = () => ({
    open: async (device: string) => {
      if (device !== DEV) throw new LinkError('offline', 'The device is offline');
      opens++;
      if (cur.player.closed) cur = pair();
      return cur.player;
    },
  });
  return { src, current: () => cur, opens: () => opens };
}

afterEach(() => {
  for (const l of made.splice(0)) l.close();
});

/** a bridge-like sink: its consumer reads `rate` bytes every 2 ms and reports it (credit) */
function sink(opts: { rate?: number; viaConsumed?: boolean } = {}) {
  const parts: Uint8Array[] = [];
  let head: RangeHead | undefined;
  let failed: { code: string; message: string } | undefined;
  let ended = false;
  let consumed: ((n: number) => void) | undefined;
  let unread = 0;
  const timer = opts.viaConsumed
    ? setInterval(() => {
        const n = Math.min(unread, opts.rate ?? 50_000);
        unread -= n;
        if (n) consumed?.(n);
      }, 2)
    : undefined;
  const s: RangeSink = {
    head: (h) => (head = h),
    chunk: (b) => {
      parts.push(b.slice());
      unread += b.length;
    },
    end: () => (ended = true),
    fail: (code, message) => (failed = { code, message }),
    ...(opts.viaConsumed ? { onConsumed: (cb: (n: number) => void) => (consumed = cb) } : {}),
  };
  return {
    s,
    bytes: () => Buffer.concat(parts),
    head: () => head,
    failed: () => failed,
    ended: () => ended,
    stop: () => clearInterval(timer),
    unread: () => unread,
  };
}

describe('handleRangeRequest', () => {
  it('streams a range into a sink that reports consumption (credit)', async () => {
    const m = manager();
    const k = sink({ viaConsumed: true });
    await handleRangeRequest({ req: 'r1', song: `${DEV}/s1`, start: 0 }, k.s, undefined, m.src);
    k.stop();
    expect(k.failed()).toBeUndefined();
    expect(k.ended()).toBe(true);
    expect(k.head()).toEqual({ total: song.length, start: 0, end: song.length - 1, mime: 'audio/mpeg' });
    expect(Buffer.from(song).equals(k.bytes())).toBe(true);
  });

  it('a slow consumer holds the sender at the window', async () => {
    const m = manager();
    const k = sink({ viaConsumed: true, rate: 16_000 });
    let maxUnread = 0;
    const watch = setInterval(() => (maxUnread = Math.max(maxUnread, k.unread())), 1);
    const run = handleRangeRequest({ req: 'r1', song: `${DEV}/s1`, start: 0 }, k.s, undefined, m.src);
    await run;
    clearInterval(watch);
    k.stop();
    expect(k.ended()).toBe(true);
    // never more than the default window (2 MB) ahead of the reader
    expect(maxUnread).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(m.current().player.closed).toBe(false);
  });

  it('a seek = cancel + a new range; the serving side stops the first', async () => {
    const m = manager();
    const first = sink({ viaConsumed: true, rate: 1000 });
    const ctrl = new AbortController();
    const run1 = handleRangeRequest({ req: 'a', song: `${DEV}/s1`, start: 0 }, first.s, ctrl.signal, m.src);
    await wait(15);
    expect(m.current().server.active).toBe(1);
    ctrl.abort();
    await run1;
    first.stop();
    const got = first.bytes().length;
    expect(first.ended()).toBe(false);
    expect(first.failed()).toBeUndefined();
    await wait(10);
    expect(m.current().server.active).toBe(0);
    // nothing reaches the old sink after the abort
    await wait(20);
    expect(first.bytes().length).toBe(got);

    const at = Math.floor(song.length * 0.8);
    const second = sink();
    await handleRangeRequest({ req: 'b', song: `${DEV}/s1`, start: at }, second.s, undefined, m.src);
    expect(second.head()).toEqual({ total: song.length, start: at, end: song.length - 1, mime: 'audio/mpeg' });
    expect(Buffer.from(song.subarray(at)).equals(second.bytes())).toBe(true);
    expect(m.opens()).toBe(2); // the same link, opened (reused) twice
  });

  it('the link dropped mid-song: the sink fails with link_lost', async () => {
    const m = manager();
    const k = sink({ viaConsumed: true, rate: 2000 });
    const run = handleRangeRequest({ req: 'r', song: `${DEV}/s1`, start: 0 }, k.s, undefined, m.src);
    await wait(20);
    expect(k.head()).toBeDefined();
    m.current().ta.drop();
    await run;
    k.stop();
    expect(k.ended()).toBe(false);
    expect(k.failed()?.code).toBe('link_lost');
  });

  it('a link lost before the first byte is tried once more on a new link', async () => {
    const m = manager();
    m.current().ta.drop(); // closed under us: open() hands out a fresh one the second time
    const dead = m.current().player;
    const src: LinksSource = () => ({ open: async () => (m.opens() === 0 ? (m.src()!.open(DEV), dead) : m.src()!.open(DEV)) });
    const k = sink();
    await handleRangeRequest({ req: 'r', song: `${DEV}/s1`, start: 0, end: 999 }, k.s, undefined, src);
    expect(k.failed()).toBeUndefined();
    expect(Buffer.from(song.subarray(0, 1000)).equals(k.bytes())).toBe(true);
  });

  it('says why: offline device, a song not shared, not a remote ref', async () => {
    const m = manager();
    const a = sink();
    await handleRangeRequest({ req: 'x', song: 'other/s1', start: 0 }, a.s, undefined, m.src);
    expect(a.failed()?.code).toBe('offline');
    const b = sink();
    await handleRangeRequest({ req: 'y', song: `${DEV}/s404`, start: 0 }, b.s, undefined, m.src);
    expect(b.failed()?.code).toBe('not_found');
    const c = sink();
    await handleRangeRequest({ req: 'z', song: 'nonsense', start: 0 }, c.s, undefined, m.src);
    expect(c.failed()?.code).toBe('not_found');
    const d = sink();
    await handleRangeRequest({ req: 'w', song: `${DEV}/s1`, start: 0 }, d.s, undefined, () => undefined);
    expect(d.failed()?.code).toBe('no_hub');
  });

  it('downloads a whole song as a blob URL (fallback) and fetches a cover into rart-<art>', async () => {
    const m = manager();
    const url = await remoteSongBlobUrl(`${DEV}/s1`, m.src);
    expect(url.startsWith('blob:')).toBe(true);
    expect(await remoteSongBlobUrl(`${DEV}/s1`, m.src)).toBe(url); // kept
    await expect(remoteSongBlobUrl(`${DEV}/s404`, m.src)).rejects.toMatchObject({ code: 'not_found' });

    expect(await fetchArt(DEV, 'cover-1', m.src)).toBe(true);
    const rec = await getBlob('rart-cover-1');
    expect(rec?.mime).toBe('image/jpeg');
    expect(rec?.size).toBe(4);
    expect(await fetchArt(DEV, 'cover-404', m.src)).toBeUndefined();
    expect(await fetchArt('gone', 'cover-1', m.src)).toBeUndefined();
  });
});

async function until(ok: () => boolean, ms = 1000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(5)) if (ok()) return true;
  return ok();
}

describe('whole-song fallback (no bridge)', () => {
  beforeEach(() => dropRemoteBlobs());
  afterEach(() => {
    setBlobPins(undefined);
    dropRemoteBlobs();
    vi.restoreAllMocks();
  });

  it('only the newest download runs: an older one stops and frees its stream on the serving device', async () => {
    const p = pair({ bandwidth: 32_768, tickMs: 2 });
    const m = manager(p);
    const first = remoteSongBlobUrl(`${DEV}/s1`, { links: m.src });
    await wait(30);
    expect(p.server.active).toBe(1);
    const second = remoteSongBlobUrl(`${DEV}/s2`, { links: m.src });
    await expect(first).rejects.toMatchObject({ code: 'aborted' });
    // the serving side lets go once its send buffer drained (slow transport here)
    expect(await until(() => p.server.active === 1)).toBe(true);
    expect((await second).startsWith('blob:')).toBe(true);
    await wait(10);
    expect(p.server.active).toBe(0);
  });

  it('the player moving on stops a download (signal, or abortRemoteBlobs), and the same song can load again', async () => {
    const p = pair({ bandwidth: 32_768, tickMs: 2 });
    const m = manager(p);
    const ctrl = new AbortController();
    const a = remoteSongBlobUrl(`${DEV}/s1`, { links: m.src, signal: ctrl.signal });
    await wait(20);
    ctrl.abort();
    await expect(a).rejects.toMatchObject({ code: 'aborted' });
    expect(await until(() => p.server.active === 0)).toBe(true);
    const b = remoteSongBlobUrl(`${DEV}/s1`, { links: m.src });
    await wait(20);
    abortRemoteBlobs((ref) => ref === `${DEV}/s2`);
    await expect(b).rejects.toMatchObject({ code: 'aborted' });
    // back to it right away: a new download, not the stopped one
    const c = remoteSongBlobUrl(`${DEV}/s1`, { links: m.src });
    abortRemoteBlobs((ref) => ref === `${DEV}/s1`);
    expect((await c).startsWith('blob:')).toBe(true);
  });

  it('refuses a song over the size cap and stops reading it', async () => {
    const p = pair();
    const m = manager(p);
    await expect(remoteSongBlobUrl(`${DEV}/s1`, { links: m.src, maxBytes: 1_000_000 })).rejects.toMatchObject({ code: 'too_big' });
    await wait(20);
    expect(p.server.active).toBe(0);
  });

  it('never revokes the blob URL of a song loaded in a deck to make room', async () => {
    const m = manager();
    const revoked: string[] = [];
    const real = URL.revokeObjectURL.bind(URL);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
      revoked.push(u);
      real(u);
    });
    const playing = await remoteSongBlobUrl(`${DEV}/s1`, { links: m.src });
    setBlobPins(() => [`${DEV}/s1`]);
    const urls: string[] = [];
    for (const id of ['s2', 's3', 's4', 's5']) urls.push(await remoteSongBlobUrl(`${DEV}/${id}`, { links: m.src }));
    expect(revoked).not.toContain(playing);
    // the oldest songs that are not loaded went: 3 kept, the loaded one among them
    expect(revoked).toEqual([urls[0], urls[1]]);
    expect(await remoteSongBlobUrl(`${DEV}/s1`, { links: m.src })).toBe(playing);
  });
});
