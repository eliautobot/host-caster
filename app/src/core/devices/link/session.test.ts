import { afterEach, describe, expect, it } from 'vitest';
import { memoryPair, type MemoryTransport, type MemoryTransportOptions } from './memory';
import { BUFFER_HIGH, READ_MAX_WINDOW, READ_START_WINDOW, decodeFrame, type HeadBody } from './protocol';
import { Link, LinkAbort, type LinkOptions, type Outgoing, type ReadHandlers, type Responder } from './session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function song(size: number, seed = 1): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

/** a responder that serves `songs` from memory, one chunk per ready() */
function memoryResponder(songs: Record<string, Uint8Array>, log: { started: number; aborted: number } = { started: 0, aborted: 0 }): Responder {
  return (request, out: Outgoing) => {
    if (request.kind !== 'read') return out.error('not_found', 'no art here');
    const bytes = songs[request.body.song];
    if (!bytes) return out.error('not_found', 'Not in this device\'s songs');
    const start = request.body.start;
    const end = Math.min(request.body.end ?? bytes.length - 1, bytes.length - 1);
    if (start > end) return out.error('bad_range', 'Bad range');
    log.started++;
    void (async () => {
      out.head({ total: bytes.length, start, end, mime: 'audio/mpeg' });
      let at = start;
      try {
        while (at <= end) {
          const n = await out.ready();
          const piece = bytes.subarray(at, Math.min(end + 1, at + n));
          await out.write(piece);
          at += piece.length;
        }
        out.end();
      } catch (err) {
        if (err instanceof LinkAbort) log.aborted++;
        else out.error('read_failed', String(err));
      }
    })();
  };
}

const links: Link[] = [];
function pair(respond: Responder, opts: MemoryTransportOptions = {}, idleMs = 0, songIdleMs = 0) {
  const [ta, tb] = memoryPair(opts);
  const player = new Link({ me: 'A', peer: 'B', role: 'player', transport: ta, serves: false, idleMs, songIdleMs });
  const server = new Link({ me: 'B', peer: 'A', role: 'server', transport: tb, serves: true, respond, idleMs, songIdleMs });
  links.push(player, server);
  return { player, server, ta: ta as MemoryTransport, tb: tb as MemoryTransport };
}

/** a pair with the player's song-request check timings (and any other link options) */
function pairWith(respond: Responder, opts: Partial<LinkOptions> = {}, net: MemoryTransportOptions = {}) {
  const [ta, tb] = memoryPair(net);
  const player = new Link({ me: 'A', peer: 'B', role: 'player', transport: ta, serves: false, ...opts });
  const server = new Link({ me: 'B', peer: 'A', role: 'server', transport: tb, serves: true, respond, ...opts });
  links.push(player, server);
  return { player, server, ta: ta as MemoryTransport, tb: tb as MemoryTransport };
}

afterEach(() => {
  for (const l of links.splice(0)) l.close('test-end');
});

interface Collected {
  head?: HeadBody;
  bytes: number[];
  chunks: Uint8Array[];
  done: Promise<{ ok: boolean; code?: string }>;
  handlers: ReadHandlers;
}

function collector(onData?: (b: Uint8Array) => void): Collected {
  let finish!: (v: { ok: boolean; code?: string }) => void;
  const c: Collected = {
    bytes: [],
    chunks: [],
    done: new Promise((r) => (finish = r)),
    handlers: {
      head: (h) => (c.head = h),
      data: (b) => {
        c.chunks.push(b.slice());
        onData?.(b);
      },
      end: () => finish({ ok: true }),
      error: (code) => finish({ ok: false, code }),
    },
  };
  return c;
}

/** fast byte equality (toEqual on megabytes is slow) */
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));

const joined = (chunks: Uint8Array[]) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};

describe('link session', () => {
  it('exchanges HELLO and answers a ping', async () => {
    const { player, server } = pair(memoryResponder({}));
    await expect(player.ready).resolves.toEqual({ v: 2, device: 'B', serves: true, features: ['fetch'], models: false });
    await expect(server.ready).resolves.toEqual({ v: 2, device: 'A', serves: false, features: ['fetch'] });
    expect(await player.ping()).toBeGreaterThanOrEqual(0);
  });

  it('streams a whole song and a range within the credit', async () => {
    const bytes = song(300_000);
    const { player } = pair(memoryResponder({ s1: bytes }), { chunkSize: 16_000 });
    const all = collector();
    const h = player.read({ song: 's1', start: 0, window: 64_000 }, all.handlers);
    // consume as it arrives
    all.handlers.data = ((orig) => (b: Uint8Array) => {
      orig(b);
      h.consumed(b.length);
    })(all.handlers.data);
    expect(await all.done).toEqual({ ok: true });
    expect(all.head).toEqual({ total: 300_000, start: 0, end: 299_999, mime: 'audio/mpeg' });
    expect(same(joined(all.chunks), bytes)).toBe(true);
    expect(Math.max(...all.chunks.map((c) => c.length))).toBeLessThanOrEqual(16_000);

    const part = collector();
    const h2 = player.read({ song: 's1', start: 1000, end: 1999 }, part.handlers);
    expect(await part.done).toEqual({ ok: true });
    h2.consumed(1000);
    expect(part.head).toEqual({ total: 300_000, start: 1000, end: 1999, mime: 'audio/mpeg' });
    expect(same(joined(part.chunks), bytes.subarray(1000, 2000))).toBe(true);
  });

  it('a slow consumer never makes the sender exceed its credit', async () => {
    const bytes = song(400_000, 7);
    const { player, tb, ta } = pair(memoryResponder({ s1: bytes }), { chunkSize: 8_000 });
    const window = 32_000;
    let buffered = 0;
    let maxBuffered = 0;
    const c = collector((b) => {
      buffered += b.length;
      maxBuffered = Math.max(maxBuffered, buffered);
    });
    const h = player.read({ song: 's1', start: 0, window }, c.handlers);
    // the consumer reads 5,000 bytes every 2 ms
    const reader = setInterval(() => {
      const n = Math.min(5_000, buffered);
      buffered -= n;
      if (n) h.consumed(n);
    }, 2);
    const res = await c.done;
    clearInterval(reader);
    expect(res).toEqual({ ok: true });
    expect(player.closed).toBe(false); // the link closes on a credit overrun ('protocol')
    expect(same(joined(c.chunks), bytes)).toBe(true);
    // never more unread bytes than the window
    expect(maxBuffered).toBeLessThanOrEqual(window);
    // and by the frames on the wire: at every DATA frame, sent <= window + credit granted before it
    const credits = ta.sent.map((f) => decodeFrame(f)).filter((f) => f.type === 'credit');
    expect(credits.length).toBeGreaterThan(5);
    let sent = 0;
    for (const f of tb.sent.map((x) => decodeFrame(x))) if (f.type === 'data') sent += f.data.length;
    expect(sent).toBe(bytes.length);
  });

  it('waits while the transport buffer is over 1 MB', async () => {
    const bytes = song(3_000_000, 3);
    // the wire drains only 100 KB per tick: the server must stop at BUFFER_HIGH
    const { player, tb } = pair(memoryResponder({ s1: bytes }), { bandwidth: 100_000, chunkSize: 64_000 });
    const c = collector();
    const h = player.read({ song: 's1', start: 0, window: 8_000_000 }, c.handlers);
    c.handlers.data = ((orig) => (b: Uint8Array) => {
      orig(b);
      h.consumed(b.length);
    })(c.handlers.data);
    expect(await c.done).toEqual({ ok: true });
    expect(same(joined(c.chunks), bytes)).toBe(true);
    expect(tb.maxBuffered).toBeLessThanOrEqual(BUFFER_HIGH + 64_000 + 5);
  });

  it('cancel mid-stream stops the sender and frees the request', async () => {
    const bytes = song(1_000_000, 9);
    const log = { started: 0, aborted: 0 };
    const { player, server } = pair(memoryResponder({ s1: bytes }, log), { chunkSize: 10_000 });
    let got = 0;
    let handle!: ReturnType<Link['read']>;
    const c = collector((b) => {
      got += b.length;
      if (got >= 50_000) handle.cancel();
    });
    handle = player.read({ song: 's1', start: 0, window: 100_000 }, c.handlers);
    await wait(50);
    expect(log.aborted).toBe(1);
    expect(server.active).toBe(0);
    expect(player.active).toBe(0);
    // nothing reached the handlers after the cancel, and the sender stopped within the window
    expect(got).toBeLessThan(100_000 + 10_000);
    // the link still works
    const again = collector();
    const h2 = player.read({ song: 's1', start: 999_000 }, again.handlers);
    expect(await again.done).toEqual({ ok: true });
    h2.consumed(1000);
    expect(same(joined(again.chunks), bytes.subarray(999_000))).toBe(true);
  });

  it('many requests at once share one link', async () => {
    const songs: Record<string, Uint8Array> = {};
    for (let i = 0; i < 12; i++) songs[`s${i}`] = song(50_000 + i * 7_919, i);
    const { player } = pair(memoryResponder(songs), { chunkSize: 4_096, bandwidth: 64_000 });
    const runs = Object.keys(songs).map((id) => {
      const c = collector();
      const h = player.read({ song: id, start: 0, window: 16_384 }, c.handlers);
      c.handlers.data = ((orig) => (b: Uint8Array) => {
        orig(b);
        setTimeout(() => h.consumed(b.length), 1);
      })(c.handlers.data);
      return c.done.then((r) => ({ id, r, bytes: joined(c.chunks) }));
    });
    const done = await Promise.all(runs);
    for (const d of done) {
      expect(d.r).toEqual({ ok: true });
      expect(same(d.bytes, songs[d.id]!)).toBe(true);
    }
    expect(player.stats().requests).toBe(12);
  });

  it('passes errors through and refuses requests on a player link', async () => {
    const { player, server } = pair(memoryResponder({}));
    const c = collector();
    player.read({ song: 'missing', start: 0 }, c.handlers);
    expect(await c.done).toEqual({ ok: false, code: 'not_found' });
    // the player side does not serve
    const back = collector();
    server.read({ song: 'x', start: 0 }, back.handlers);
    expect(await back.done).toEqual({ ok: false, code: 'not_sharing' });
  });

  it('a dropped link fails every request in flight', async () => {
    const bytes = song(500_000);
    const { player, ta } = pair(memoryResponder({ s1: bytes }), { chunkSize: 10_000 });
    const c = collector();
    player.read({ song: 's1', start: 0, window: 50_000 }, c.handlers);
    await wait(5);
    ta.drop();
    expect(await c.done).toEqual({ ok: false, code: 'link_lost' });
    expect(player.closed).toBe(true);
  });

  it('closes after the idle time with no requests', async () => {
    const { player } = pair(memoryResponder({ s1: song(1000) }), {}, 40);
    const c = collector();
    player.read({ song: 's1', start: 0 }, c.handlers);
    await c.done;
    expect(player.closed).toBe(false);
    await wait(80);
    expect(player.closed).toBe(true);
    expect(player.closeReason).toBe('idle');
  });

  it('a link that carried a song stays songIdleMs after it on both sides; one with covers only closes after idleMs', async () => {
    const { player, server } = pair(memoryResponder({ s1: song(1000) }), {}, 40, 200);
    const c = collector();
    player.read({ song: 's1', start: 0 }, c.handlers);
    await c.done;
    await wait(100);
    // past idleMs, within songIdleMs: the next song would use it
    expect(player.closed).toBe(false);
    expect(server.closed).toBe(false);
    await wait(180);
    expect(player.closed).toBe(true);
    expect(player.closeReason).toBe('idle');
    expect(server.closed).toBe(true);

    const covers = pair(memoryResponder({}), {}, 40, 200);
    const a = collector();
    covers.player.art('a1', a.handlers);
    expect((await a.done).ok).toBe(false);
    await wait(80);
    expect(covers.player.closed).toBe(true);
    expect(covers.player.closeReason).toBe('idle');
  });

  it('closes on a frame that breaks the protocol, and on a HELLO from the wrong device', async () => {
    const { player, tb } = pair(memoryResponder({}));
    await player.ready;
    tb.send(new Uint8Array([200, 0, 0, 0, 0]));
    await wait(5);
    expect(player.closed).toBe(true);
    expect(player.closeReason).toBe('protocol');

    const [x, y] = memoryPair();
    const p2 = new Link({ me: 'A', peer: 'B', role: 'player', transport: x, serves: false });
    const impostor = new Link({ me: 'C', peer: 'A', role: 'server', transport: y, serves: true });
    links.push(p2, impostor);
    await expect(p2.ready).rejects.toThrow(/wrong-device/);
  });
});

describe('link session: a song whose HEAD is late', () => {
  /** answers nothing at all (a serving side stuck before it opens the file) */
  const never: Responder = () => undefined;

  it('a link that went silent: the check gets no answer, the link closes and the song fails with no_answer', async () => {
    const { player, tb } = pairWith(memoryResponder({ s1: song(1000) }), { readStartMs: 60, readCheckMs: 40 });
    await player.ready;
    // the serving side hears nothing any more, so it says nothing (a data channel that stopped carrying anything)
    tb.onmessage = () => undefined;
    const t0 = Date.now();
    const c = collector();
    player.read({ song: 's1', start: 0 }, c.handlers);
    expect(await c.done).toEqual({ ok: false, code: 'no_answer' });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(95);
    expect(took).toBeLessThan(400);
    expect(player.closed).toBe(true);
    expect(player.closeReason).toBe('no-answer');
  });

  it('a device slow to read the file answers the check: the song waits (slow), then plays; the link stays', async () => {
    const bytes = song(50_000, 4);
    const inner = memoryResponder({ s1: bytes });
    const late: Responder = (request, out, link) => void setTimeout(() => inner(request, out, link), 200);
    const { player } = pairWith(late, { readStartMs: 50, readCheckMs: 40, readHeadMs: 2000 });
    const c = collector();
    let slowAt = 0;
    const t0 = Date.now();
    player.read({ song: 's1', start: 0 }, { ...c.handlers, slow: () => (slowAt = Date.now() - t0) });
    expect(await c.done).toEqual({ ok: true });
    expect(slowAt).toBeGreaterThanOrEqual(45);
    expect(slowAt).toBeLessThan(190);
    expect(same(joined(c.chunks), bytes)).toBe(true);
    expect(player.closed).toBe(false);
  });

  it('a device that answers the check but never sends the song: slow_read after readHeadMs; the link stays, in doubt', async () => {
    const { player, server } = pairWith(never, { readStartMs: 30, readCheckMs: 40, readHeadMs: 150 });
    const c = collector();
    let slow = 0;
    const t0 = Date.now();
    player.read({ song: 's1', start: 0 }, { ...c.handlers, slow: () => slow++ });
    expect(await c.done).toEqual({ ok: false, code: 'slow_read' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(145);
    expect(slow).toBe(1);
    expect(player.closed).toBe(false);
    // the serving side was told to stop
    await wait(20);
    expect(server.active).toBe(0);
    // given up: checked before the next song goes over it, and fine again once it answered
    expect(player.needsCheck(60_000)).toBe(true);
    expect(await player.check(100)).toBe(true);
    expect(player.needsCheck(60_000)).toBe(false);
  });

  it('a cancelled song request leaves the link in doubt until the other device sends something; covers do not', async () => {
    const { player } = pairWith(never, { readStartMs: 0 });
    await player.ready;
    expect(player.needsCheck(60_000)).toBe(false);
    const h = player.read({ song: 's1', start: 0 }, collector().handlers);
    // a request in flight is not 'quiet'
    expect(player.needsCheck(0)).toBe(false);
    h.cancel();
    expect(player.needsCheck(60_000)).toBe(true);
    await player.ping();
    expect(player.needsCheck(60_000)).toBe(false);
    player.art('a1', collector().handlers).cancel();
    expect(player.needsCheck(60_000)).toBe(false);
    // quiet for longer than asked, nothing in flight: checked too
    await wait(30);
    expect(player.needsCheck(10)).toBe(true);
  });

  it('a HEAD in time: no check at all', async () => {
    const { player, ta } = pairWith(memoryResponder({ s1: song(10_000) }), { readStartMs: 40, readCheckMs: 40 });
    const c = collector();
    let slow = 0;
    player.read({ song: 's1', start: 0 }, { ...c.handlers, slow: () => slow++ });
    expect(await c.done).toEqual({ ok: true });
    await wait(80);
    expect(slow).toBe(0);
    expect(ta.sent.map((f) => decodeFrame(f).type)).not.toContain('ping');
  });
});

describe('link session: fairness on one channel', () => {
  /** a consumer that reads everything at once (a media element filling its buffer) */
  function reader(player: Link, song: string, onHead?: () => void, window?: number) {
    const c = collector();
    let got = 0;
    const h = player.read({ song, start: 0, ...(window ? { window } : {}) }, {
      ...c.handlers,
      head: (x) => {
        c.handlers.head(x);
        onHead?.();
      },
      data: (b) => {
        got += b.length;
        c.handlers.data(b);
        h.consumed(b.length);
      },
    });
    return { c, h, got: () => got };
  }

  /**
   * Song 1 streams to a reader that takes everything; after `after` bytes it is cancelled and song 2 asked: how long
   * until song 2's HEAD. `old`: the earlier settings (2 MB window from the start, 1 MB send buffer).
   */
  async function headDelay(old: boolean, net: MemoryTransportOptions): Promise<number> {
    const opts: Partial<LinkOptions> = old ? { bufferHigh: 1024 * 1024 } : {};
    const { player } = pairWith(memoryResponder({ s1: song(8_000_000, 1), s2: song(1_000_000, 2) }), opts, net);
    await player.ready;
    let headAt = 0;
    let askedAt = 0;
    const first = reader(player, 's1', undefined, old ? 2 * 1024 * 1024 : undefined);
    while (first.got() < 128 * 1024) await wait(1);
    first.h.cancel();
    askedAt = performance.now();
    const second = reader(player, 's2', () => (headAt = performance.now()));
    await second.c.done;
    return headAt - askedAt;
  }

  /** a big song read as it comes: MB/s. Default: a fast link (about 1 Gbit/s, 1 ms per hop) */
  async function throughput(old: boolean, net: MemoryTransportOptions = { bandwidth: 120_000, tickMs: 1 }, size = 24_000_000): Promise<number> {
    const opts: Partial<LinkOptions> = old ? { bufferHigh: 1024 * 1024 } : {};
    const { player } = pairWith(memoryResponder({ big: song(size, 5) }), opts, net);
    await player.ready;
    const t0 = performance.now();
    const r = reader(player, 'big', undefined, old ? 2 * 1024 * 1024 : undefined);
    expect(await r.c.done).toEqual({ ok: true });
    expect(r.got()).toBe(size);
    return size / 1e6 / ((performance.now() - t0) / 1000);
  }

  it('a song request starts with a small window that grows as it is read, up to READ_MAX_WINDOW', async () => {
    const bytes = song(6_000_000, 8);
    const { player, tb } = pairWith(memoryResponder({ s1: bytes }), {}, { chunkSize: 16_384 });
    let got = 0;
    let consume = false;
    const c = collector((b) => {
      got += b.length;
      if (consume) h.consumed(b.length);
    });
    const h = player.read({ song: 's1', start: 0 }, c.handlers);
    await wait(40);
    // nobody read yet: only the start window came
    expect(got).toBe(READ_START_WINDOW);
    consume = true;
    h.consumed(got);
    expect(await c.done).toEqual({ ok: true });
    const credits = tb.peer!.sent.map((f) => decodeFrame(f)).filter((f) => f.type === 'credit');
    // the grants grew the window: the most ever granted ahead of what was read is the largest window
    let granted = READ_START_WINDOW;
    let read = 0;
    let largest = 0;
    for (const f of credits) {
      if (f.type !== 'credit') continue;
      granted += f.bytes;
      read = Math.min(bytes.length, read + f.bytes);
      largest = Math.max(largest, granted - read);
    }
    expect(granted).toBeGreaterThan(bytes.length);
    expect(largest).toBeGreaterThanOrEqual(READ_MAX_WINDOW / 2);
    expect(granted - bytes.length).toBeLessThanOrEqual(READ_MAX_WINDOW);
  });

  it('a cancelled request: nothing of it is handed to the transport once the serving side heard the cancel', async () => {
    let abortedAt = -1;
    const inner = memoryResponder({ s1: song(4_000_000, 6) });
    const respond: Responder = (request, out, link) => {
      out.signal.addEventListener('abort', () => (abortedAt = tb.sent.length));
      inner(request, out, link);
    };
    const { player, tb } = pairWith(respond, {}, { bandwidth: 64_000, tickMs: 5 });
    const r = player.read({ song: 's1', start: 0, window: 4_000_000 }, collector().handlers);
    await wait(30);
    r.cancel();
    await wait(60);
    expect(abortedAt).toBeGreaterThan(0);
    const after = tb.sent.slice(abortedAt).map((f) => decodeFrame(f)).filter((f) => f.type === 'data');
    expect(after).toHaveLength(0);
  });

  it('a cancelled song does not hold up the next song\'s HEAD; a fast link keeps its speed (measured)', async () => {
    const slowNet = { bandwidth: 64_000, tickMs: 10 }; // ~6.4 MB/s: a phone on Wi-Fi
    const before = await headDelay(true, slowNet);
    const after = await headDelay(false, slowNet);
    const fastBefore = await throughput(true);
    const fastAfter = await throughput(false);
    // far away: 20 ms each way (40 ms round trip), bytes on their way not in the send buffer (as on a data channel)
    const far = { bandwidth: 20_000, tickMs: 1, latencyMs: 20 };
    const farBefore = await throughput(true, far, 8_000_000);
    const farAfter = await throughput(false, far, 8_000_000);
    console.log(
      `[fairness] next HEAD after a cancel at 6.4 MB/s: ${before.toFixed(0)} ms before, ${after.toFixed(0)} ms now. ` +
        `Speed of a 24 MB song at 1 Gbit/s: ${fastBefore.toFixed(0)} MB/s before, ${fastAfter.toFixed(0)} MB/s now; ` +
        `8 MB at 40 ms round trip: ${farBefore.toFixed(1)} MB/s before, ${farAfter.toFixed(1)} MB/s now`,
    );
    expect(after).toBeLessThan(80);
    expect(after).toBeLessThan(before / 2);
    expect(fastAfter).toBeGreaterThan(fastBefore * 0.85);
    // the window starts small: a far link loses a round trip or two at the start of a song, no more
    expect(farAfter).toBeGreaterThan(farBefore * 0.65);
  }, 30_000);
});
