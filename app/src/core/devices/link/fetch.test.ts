// FETCH on the link (protocol v2): the request body as BODY frames, the answer as RESP + DATA + END within credit,
// limits, cancel, an older peer, HELLO flags that change.
import { afterEach, describe, expect, it } from 'vitest';
import { memoryPair, type MemoryTransport, type MemoryTransportOptions } from './memory';
import { FRAME, MAX_FETCH_BODY, decodeFrame, encodeFrame, type FetchBody, type RespBody } from './protocol';
import { Link, LinkAbort, type FetchHandlers, type FetchResponder } from './session';

const links: Link[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close('test-end');
});

function pair(fetch: FetchResponder | undefined, opts: MemoryTransportOptions = {}, flags = { serves: false, models: true }) {
  const [ta, tb] = memoryPair(opts);
  const player = new Link({ me: 'D', peer: 'H', role: 'player', transport: ta, serves: false });
  const server = new Link({ me: 'H', peer: 'D', role: 'server', transport: tb, ...flags, fetch });
  links.push(player, server);
  return { player, server, ta: ta as MemoryTransport, tb: tb as MemoryTransport };
}

function collect(): { handlers: FetchHandlers; resp?: RespBody; chunks: Uint8Array[]; done: Promise<{ ok: boolean; code?: string; message?: string }> } {
  let finish!: (v: { ok: boolean; code?: string; message?: string }) => void;
  const c = {
    chunks: [] as Uint8Array[],
    resp: undefined as RespBody | undefined,
    done: new Promise<{ ok: boolean; code?: string; message?: string }>((r) => (finish = r)),
    handlers: {} as FetchHandlers,
  };
  c.handlers = {
    resp: (h) => (c.resp = h),
    data: (b) => c.chunks.push(b.slice()),
    end: () => finish({ ok: true }),
    error: (code, message) => finish({ ok: false, code, message }),
  };
  return c;
}

const joined = (chunks: Uint8Array[]) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};

const te = new TextEncoder();
const td = new TextDecoder();
const req = (patch: Partial<FetchBody> = {}) => ({ provider: { kind: 'brain' as const, id: 'b1' }, method: 'POST' as const, path: 'chat/completions', headers: { 'content-type': 'application/json' }, ...patch });

describe('link FETCH', () => {
  it('HELLO says v2, fetch, and whether models are answered', async () => {
    const { player, server } = pair(() => undefined);
    const h = await player.ready;
    expect(h).toMatchObject({ v: 2, features: ['fetch'], models: true, serves: false });
    await server.ready;
    expect(player.canFetch).toBe(true);
  });

  it('sends the request and its body, streams the answer back', async () => {
    let seen: { request: FetchBody; body: string } | undefined;
    const answer = te.encode('x'.repeat(300_000));
    const { player } = pair(
      (request, body, out) => {
        seen = { request, body: td.decode(body) };
        void (async () => {
          out.respond({ status: 200, headers: { 'content-type': 'audio/mpeg' } });
          await out.write(answer);
          out.end();
        })();
      },
      { chunkSize: 16 * 1024 },
    );
    await player.ready;
    const payload = te.encode(JSON.stringify({ model: 'llama', input: 'y'.repeat(100_000) }));
    const c = collect();
    const handle = player.fetch(req({ path: 'audio/speech' }), payload, c.handlers);
    // the consumer reads as it goes: credit back
    const origData = c.handlers.data;
    c.handlers.data = (b) => {
      origData(b);
      handle.consumed(b.length);
    };
    expect(await c.done).toEqual({ ok: true });
    expect(seen!.request).toMatchObject({ provider: { kind: 'brain', id: 'b1' }, method: 'POST', path: 'audio/speech', size: payload.length });
    expect(seen!.body).toBe(td.decode(payload));
    expect(c.resp).toEqual({ status: 200, headers: { 'content-type': 'audio/mpeg' } });
    expect(joined(c.chunks).length).toBe(answer.length);
  });

  it('an answer waits for credit (the window), then flows as the requester reads', async () => {
    const answer = new Uint8Array(200_000).fill(7);
    let wrote = 0;
    const { player } = pair((_r, _b, out) => {
      void (async () => {
        out.respond({ status: 200, headers: {} });
        for (let at = 0; at < answer.length; ) {
          const n = await out.ready();
          await out.write(answer.subarray(at, at + n));
          at += n;
          wrote = at;
        }
        out.end();
      })();
    }, { chunkSize: 8 * 1024 });
    await player.ready;
    const c = collect();
    const handle = player.fetch({ ...req({ method: 'GET', path: 'models' }), window: 32 * 1024 }, undefined, c.handlers);
    await new Promise((r) => setTimeout(r, 30));
    expect(wrote).toBe(32 * 1024);
    handle.consumed(200_000);
    expect(await c.done).toEqual({ ok: true });
    expect(joined(c.chunks).length).toBe(answer.length);
  });

  it('a body over the limit is refused at once, the link stays', async () => {
    let called = 0;
    const { player } = pair(() => void called++);
    await player.ready;
    const c = collect();
    // a FETCH that says it brings more than the limit (frame written by hand: fetch() never builds one)
    const big = { ...req(), size: MAX_FETCH_BODY + 1, window: 1024 };
    let err: { code: string } | undefined;
    const p = new Promise<void>((resolve) => {
      (player as unknown as { reads: Map<number, unknown> }).reads.set(77, {
        handlers: { data: () => undefined, end: () => undefined, error: (code: string) => ((err = { code }), resolve()) },
        received: 0,
        granted: 1024,
        ungranted: 0,
        step: 256,
      });
    });
    player.transport.send(encodeFrame({ type: 'fetch', req: 77, body: big }));
    await p;
    expect(err).toEqual({ code: 'too_large' });
    expect(called).toBe(0);
    expect(player.closed).toBe(false);
    // the link still answers
    player.fetch(req(), te.encode('{}'), c.handlers);
    await new Promise((r) => setTimeout(r, 20));
    expect(called).toBe(1);
  });

  it('cancel aborts the answer on the serving side', async () => {
    let aborted = false;
    const { player } = pair((_r, _b, out) => {
      out.signal.addEventListener('abort', () => (aborted = true));
      out.respond({ status: 200, headers: {} });
      void out.write(new Uint8Array(5 * 1024 * 1024)).catch((e) => expect(e).toBeInstanceOf(LinkAbort));
    });
    await player.ready;
    const c = collect();
    const h = player.fetch(req(), undefined, c.handlers);
    await new Promise((r) => setTimeout(r, 20));
    h.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(aborted).toBe(true);
  });

  it('a device without a fetch responder answers not_supported', async () => {
    const { player } = pair(undefined);
    await player.ready;
    const c = collect();
    player.fetch(req(), te.encode('{}'), c.handlers);
    expect(await c.done).toMatchObject({ ok: false, code: 'not_supported' });
  });

  it('an older peer (v1 HELLO, no features) is never sent a FETCH', async () => {
    const [ta, tb] = memoryPair();
    const player = new Link({ me: 'D', peer: 'H', role: 'player', transport: ta, serves: false });
    links.push(player);
    const got: number[] = [];
    (tb as MemoryTransport).onmessage = (f) => got.push(f[0]!);
    // the old app's HELLO
    tb.send(encodeFrame({ type: 'hello', req: 0, body: { v: 1, device: 'H', serves: true } }));
    const hello = await player.ready;
    expect(hello).toEqual({ v: 1, device: 'H', serves: true });
    expect(player.canFetch).toBe(false);
    const c = collect();
    player.fetch(req(), te.encode('{}'), c.handlers);
    expect(await c.done).toMatchObject({ ok: false, code: 'not_supported' });
    expect(got.filter((t) => t === FRAME.FETCH || t === FRAME.BODY)).toEqual([]);
    expect(player.closed).toBe(false);
  });

  it('a later HELLO updates the switches (music off, models still on)', async () => {
    const { player, server } = pair(() => undefined, {}, { serves: true, models: false });
    await player.ready;
    expect(player.hello).toMatchObject({ serves: true, models: false });
    server.announce({ serves: false, models: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(player.hello).toMatchObject({ serves: false, models: true });
  });

  it('decodes FETCH and RESP strictly', () => {
    const f = decodeFrame(encodeFrame({ type: 'fetch', req: 3, body: { ...req({ headers: { 'Content-Type': 'application/json' } }), size: 2, window: 9 } }));
    expect(f).toEqual({ type: 'fetch', req: 3, body: { ...req(), size: 2, window: 9 } });
    const bad = (body: unknown) => () => decodeFrame(encodeFrame({ type: 'fetch', req: 1, body: body as FetchBody }));
    expect(bad({ ...req(), provider: { kind: 'tool', id: 'x' }, size: 0, window: 1 })).toThrow();
    expect(bad({ ...req(), method: 'DELETE', size: 0, window: 1 })).toThrow();
    expect(bad({ ...req(), headers: { 'bad header': 'x' }, size: 0, window: 1 })).toThrow();
    expect(bad({ ...req(), size: -1, window: 1 })).toThrow();
    expect(decodeFrame(encodeFrame({ type: 'resp', req: 4, body: { status: 503, headers: { 'Retry-After': '2' } } }))).toEqual({ type: 'resp', req: 4, body: { status: 503, headers: { 'retry-after': '2' } } });
    expect(() => decodeFrame(encodeFrame({ type: 'resp', req: 4, body: { status: 99, headers: {} } }))).toThrow();
  });
});
