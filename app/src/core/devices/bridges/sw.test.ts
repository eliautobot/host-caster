// The service worker bridge for songs on the account's other devices: public/sw-remote.js (the worker side, run here
// with a fake `self`), public/sw.js (its fetch routing and ping) and bridges/sw.ts (the page side), talking over real
// MessageChannels like a browser's worker and page do.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { RangeHead, RangeRequest } from '../types';
import { startSwBridge, swBridgeReady, swRemoteUrl, type RangeHandler, type SwMessageSource } from './sw';

const read = (name: string) => readFileSync(new URL(`../../../../public/${name}`, import.meta.url), 'utf8');
const REMOTE_JS = read('sw-remote.js');
const SW_JS = read('sw.js');
const ORIGIN = 'https://hc.test';

/** what the worker posts to the page */
interface Ask {
  type: string;
  req: string;
  song: string;
  start: number;
  end?: number;
}

/** a worker Client (a window) */
interface PageClient {
  focused?: boolean;
  postMessage(msg: unknown, transfer: MessagePort[]): void;
}

interface ClientsLike {
  get(id: string): Promise<PageClient | undefined>;
  matchAll(opts: { type: string; includeUncontrolled: boolean }): Promise<PageClient[]>;
}

/** self.hcRemote as sw-remote.js defines it */
interface HcRemote {
  PREFIX: string;
  VERSION: number;
  parseRemotePath(pathname: string): { device: string; song: string } | null;
  parseRange(header: string | null | undefined): { start: number; end?: number } | null;
  headers(head: RangeHead, ranged: boolean): Record<string, string>;
  statusForFail(code: string): number;
  failResponse(status: number, message: string): Response;
  respond(request: Request, client: PageClient, opts?: { headTimeoutMs?: number; onSettled?: () => void }): Promise<Response>;
  findClient(clients: ClientsLike, clientId: string | undefined): Promise<PageClient | null>;
  answerPing(event: { data: unknown; ports: readonly MessagePort[] }): boolean;
}

/** runs sw-remote.js the way importScripts does, with `scope` as self */
function loadRemote(scope: { hcRemote?: HcRemote }): HcRemote {
  new Function('self', REMOTE_JS)(scope);
  if (!scope.hcRemote) throw new Error('sw-remote.js did not set self.hcRemote');
  return scope.hcRemote;
}

const hc = loadRemote({});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255);
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function get(path: string, range?: string, signal?: AbortSignal): Request {
  return new Request(ORIGIN + path, { headers: range ? { Range: range } : {}, signal });
}

/** what a page answers on a request port, like bridges/sw.ts does */
const send = {
  head: (port: MessagePort, head: RangeHead) => port.postMessage({ head }),
  chunk: (port: MessagePort, bytes: Uint8Array) => {
    const own = bytes.slice();
    port.postMessage({ chunk: own }, [own.buffer]);
  },
  end: (port: MessagePort) => port.postMessage({ end: true }),
  fail: (port: MessagePort, code: string, message = code) => port.postMessage({ fail: { code, message } }),
};

/** A scripted page: answers each worker request with `script` and records what the worker sends back. */
function fakePage(script: (port: MessagePort, ask: Ask) => void) {
  const asks: Ask[] = [];
  const back: Array<Record<string, unknown>> = [];
  const client: PageClient = {
    postMessage(msg, transfer) {
      const ask = msg as Ask;
      asks.push(ask);
      const port = transfer[0];
      port.onmessage = (e: MessageEvent) => back.push(e.data as Record<string, unknown>);
      script(port, ask);
    },
  };
  return {
    client,
    asks,
    consumed: () => sum(back.map((m) => (typeof m.consumed === 'number' ? m.consumed : 0))),
    cancelled: () => back.some((m) => m.cancel === true),
    pongs: () => back.filter((m) => typeof m.pong === 'number').map((m) => m.pong),
  };
}

/** navigator.serviceWorker for bridges/sw.ts; `client` is this page as the worker sees it (real ports, cloned data) */
class FakeContainer implements SwMessageSource {
  readonly listeners = new Set<(e: MessageEvent) => void>();
  started = 0;
  private spies: Array<{ mock: { calls: unknown[][] } }> = [];

  addEventListener(_type: 'message', cb: (e: MessageEvent) => void): void {
    this.listeners.add(cb);
  }

  removeEventListener(_type: 'message', cb: (e: MessageEvent) => void): void {
    this.listeners.delete(cb);
  }

  startMessages(): void {
    this.started += 1;
  }

  /** everything the page posted on its request ports */
  posted(): unknown[] {
    return this.spies.flatMap((spy) => spy.mock.calls.map((call) => call[0]));
  }

  readonly client: PageClient = {
    postMessage: (msg, transfer) => {
      const port = transfer[0];
      this.spies.push(vi.spyOn(port, 'postMessage'));
      const event = new MessageEvent('message', { data: structuredClone(msg), ports: [port] });
      for (const cb of this.listeners) cb(event);
    },
  };
}

describe('sw-remote.js helpers', () => {
  it('parseRemotePath reads /_hc_remote/<deviceId>/<songId>, decoded', () => {
    expect(hc.parseRemotePath('/_hc_remote/dev-1/s123')).toEqual({ device: 'dev-1', song: 's123' });
    expect(hc.parseRemotePath('/_hc_remote/my%20pc/s%2B1')).toEqual({ device: 'my pc', song: 's+1' });
    expect(hc.parseRemotePath(swRemoteUrl('Sam’s PC', 's9007199254740991'))).toEqual({
      device: 'Sam’s PC',
      song: 's9007199254740991',
    });
  });

  it.each([
    '/_hc_remote/',
    '/_hc_remote/dev',
    '/_hc_remote/dev/',
    '/_hc_remote//s1',
    '/_hc_remote/dev/s1/more',
    '/_hc_remote/../s1',
    '/_hc_remote/dev/..',
    '/_hc_remote/%2e%2e/s1',
    '/_hc_remote/dev/.',
    '/_hc_remote/a%2Fb/s1',
    '/_hc_remote/a%5Cb/s1',
    '/_hc_remote/%E0%A4%A/s1',
    '/_hc_remotex/dev/s1',
    '/api/dev/s1',
  ])('parseRemotePath refuses %s', (path) => {
    expect(hc.parseRemotePath(path)).toBeNull();
  });

  it('parseRange reads bytes=a-b and bytes=a-', () => {
    expect(hc.parseRange('bytes=0-499')).toEqual({ start: 0, end: 499 });
    expect(hc.parseRange('bytes=0-0')).toEqual({ start: 0, end: 0 });
    expect(hc.parseRange('Bytes = 10 - 20 ')).toEqual({ start: 10, end: 20 });
    const open = hc.parseRange('bytes=500-');
    expect(open).toEqual({ start: 500 });
    expect(open && 'end' in open).toBe(false);
  });

  it.each([
    null,
    undefined,
    '',
    'bytes=',
    'bytes=-',
    'bytes=-500',
    'bytes=0-1,5-6',
    'bytes=0-1, 5-',
    'bytes=5-1',
    'items=0-1',
    'bytes=abc',
    'bytes=1.5-2',
    'bytes=0x10-',
    'bytes=99999999999999999999-',
  ])('parseRange treats %s as no Range', (header) => {
    expect(hc.parseRange(header)).toBeNull();
  });

  it('headers: Content-Range only for a 206; length from the head', () => {
    const head = { total: 1000, start: 100, end: 199, mime: 'audio/mpeg' };
    expect(hc.headers(head, true)).toEqual({
      'Content-Type': 'audio/mpeg',
      'Content-Length': '100',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Range': 'bytes 100-199/1000',
    });
    expect(hc.headers({ total: 1000, start: 0, end: 999, mime: '' }, false)).toEqual({
      'Content-Type': 'application/octet-stream',
      'Content-Length': '1000',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
  });

  it('statusForFail maps the fail codes', () => {
    expect(hc.statusForFail('not_found')).toBe(404);
    expect(hc.statusForFail('bad_range')).toBe(416);
    for (const code of ['busy', 'offline', 'unreachable', 'not_sharing']) expect(hc.statusForFail(code)).toBe(503);
    for (const code of ['read_failed', 'timeout', 'link_lost', 'no_answer', '']) expect(hc.statusForFail(code)).toBe(502);
    for (const code of ['read_timeout', 'slow_read']) expect(hc.statusForFail(code)).toBe(504);
  });

  it('findClient: the asking client, else the focused window, else the first one', async () => {
    const tab = (focused: boolean): PageClient => ({ focused, postMessage: () => {} });
    const [own, plain, focused] = [tab(false), tab(false), tab(true)];
    const asked: unknown[] = [];
    const clients = (windows: PageClient[]): ClientsLike => ({
      get: async (id) => (id === 'own' ? own : undefined),
      matchAll: async (opts) => {
        asked.push(opts);
        return windows;
      },
    });
    expect(await hc.findClient(clients([plain, focused]), 'own')).toBe(own);
    expect(await hc.findClient(clients([plain, focused]), 'gone')).toBe(focused);
    expect(await hc.findClient(clients([plain, focused]), '')).toBe(focused);
    expect(await hc.findClient(clients([plain]), undefined)).toBe(plain);
    expect(await hc.findClient(clients([]), 'gone')).toBeNull();
    expect(asked[0]).toEqual({ type: 'window', includeUncontrolled: false });
    const throwing: ClientsLike = { get: () => Promise.reject(new Error('no')), matchAll: async () => [plain] };
    expect(await hc.findClient(throwing, 'own')).toBe(plain);
  });

  it('answerPing answers on the port it got, and only pings', async () => {
    const { port1, port2 } = new MessageChannel();
    const pong = new Promise((resolve) => (port1.onmessage = (e: MessageEvent) => resolve(e.data)));
    expect(hc.answerPing({ data: { type: 'other' }, ports: [port2] })).toBe(false);
    expect(hc.answerPing({ data: { type: 'hc-remote-ping' }, ports: [] })).toBe(false);
    expect(hc.answerPing({ data: { type: 'hc-remote-ping' }, ports: [port2] })).toBe(true);
    expect(await pong).toEqual({ type: 'hc-remote-pong', v: 2 });
    port1.close();
  });
});

describe('sw-remote.js respond()', () => {
  it('onSettled runs once when the body is over (end, cancel, fail before the head) and a ping on the port is answered', async () => {
    let settled = 0;
    const page = fakePage((port) => {
      send.head(port, { total: 10, start: 0, end: 9, mime: 'audio/mpeg' });
      port.postMessage({ ping: 7 });
      send.chunk(port, pattern(10));
      send.end(port);
    });
    const res = await hc.respond(get('/_hc_remote/dev-1/s1'), page.client, { onSettled: () => settled++ });
    expect(settled).toBe(0);
    expect((await res.arrayBuffer()).byteLength).toBe(10);
    await sleep(5);
    expect(settled).toBe(1);
    expect(page.pongs()).toEqual([7]);

    let cancelledSettle = 0;
    const open = fakePage((port) => send.head(port, { total: 100, start: 0, end: 99, mime: 'audio/mpeg' }));
    const res2 = await hc.respond(get('/_hc_remote/dev-1/s2'), open.client, { onSettled: () => cancelledSettle++ });
    await res2.body!.cancel();
    await sleep(5);
    expect(cancelledSettle).toBe(1);
    expect(open.cancelled()).toBe(true);

    let failSettle = 0;
    const failing = fakePage((port) => send.fail(port, 'busy'));
    expect((await hc.respond(get('/_hc_remote/dev-1/s3'), failing.client, { onSettled: () => failSettle++ })).status).toBe(503);
    expect(failSettle).toBe(1);
    let badSettle = 0;
    expect((await hc.respond(get('/_hc_remote/x'), failing.client, { onSettled: () => badSettle++ })).status).toBe(404);
    expect(badSettle).toBe(1);
  });

  it('streams head, chunks and end as a 206 with the right headers and credit', async () => {
    const song = pattern(1000);
    const page = fakePage((port) => {
      send.head(port, { total: 1000, start: 100, end: 599, mime: 'audio/mpeg' });
      for (let at = 100; at < 600; at += 128) send.chunk(port, song.subarray(at, Math.min(600, at + 128)));
      send.end(port);
    });
    const res = await hc.respond(get('/_hc_remote/dev-1/s42?x=1', 'bytes=100-599'), page.client);
    expect(page.asks).toHaveLength(1);
    expect(page.asks[0]).toEqual({
      type: 'hc-remote',
      req: expect.stringMatching(UUID),
      song: 'dev-1/s42',
      start: 100,
      end: 599,
    });
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe('bytes 100-599/1000');
    expect(res.headers.get('Content-Length')).toBe('500');
    expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(song.subarray(100, 600));
    await vi.waitFor(() => expect(page.consumed()).toBe(500));
  });

  it('answers 200 without a usable Range (start 0, no end)', async () => {
    for (const range of [undefined, 'bytes=-100', 'bytes=0-1,4-5']) {
      const page = fakePage((port) => {
        send.head(port, { total: 300, start: 0, end: 299, mime: 'audio/ogg' });
        send.chunk(port, pattern(300));
        send.end(port);
      });
      const res = await hc.respond(get('/_hc_remote/dev-1/s1', range), page.client);
      expect(page.asks[0]).toMatchObject({ song: 'dev-1/s1', start: 0 });
      expect(page.asks[0]?.end).toBeUndefined();
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Range')).toBeNull();
      expect(res.headers.get('Content-Length')).toBe('300');
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(pattern(300));
    }
  });

  it('grants credit only for what the reader took', async () => {
    const page = fakePage((port) => {
      send.head(port, { total: 400, start: 0, end: 399, mime: 'audio/ogg' });
      for (let i = 0; i < 4; i++) send.chunk(port, new Uint8Array(100).fill(i));
      send.end(port);
    });
    const res = await hc.respond(get('/_hc_remote/d/s', 'bytes=0-'), page.client);
    expect(res.headers.get('Content-Range')).toBe('bytes 0-399/400');
    await sleep(20);
    expect(page.consumed()).toBe(0);
    const reader = res.body!.getReader();
    for (let n = 1; n <= 4; n++) {
      const { value } = await reader.read();
      expect(value?.byteLength).toBe(100);
      expect(value?.[0]).toBe(n - 1);
      await vi.waitFor(() => expect(page.consumed()).toBe(n * 100));
      await sleep(10);
      expect(page.consumed()).toBe(n * 100);
    }
    expect((await reader.read()).done).toBe(true);
  });

  it.each([
    ['not_found', 404],
    ['bad_range', 416],
    ['busy', 503],
    ['offline', 503],
    ['unreachable', 503],
    ['not_sharing', 503],
    ['read_failed', 502],
  ])('a fail before the head (%s) answers %i', async (code, status) => {
    const page = fakePage((port) => send.fail(port, code, `nope: ${code}`));
    const res = await hc.respond(get('/_hc_remote/d/s', 'bytes=0-'), page.client);
    expect(res.status).toBe(status);
    expect(await res.text()).toBe(`nope: ${code}`);
    expect(page.cancelled()).toBe(false);
  });

  it('no head in time answers 504 and cancels the page', async () => {
    const page = fakePage(() => {});
    const res = await hc.respond(get('/_hc_remote/d/s', 'bytes=0-'), page.client, { headTimeoutMs: 30 });
    expect(res.status).toBe(504);
    await vi.waitFor(() => expect(page.cancelled()).toBe(true));
  });

  it('a fail after the head errors the body once the bytes already there are read', async () => {
    const page = fakePage((port) => {
      send.head(port, { total: 300, start: 0, end: 299, mime: 'audio/mpeg' });
      send.chunk(port, pattern(100));
      send.fail(port, 'read_failed', 'Disk gone');
    });
    const res = await hc.respond(get('/_hc_remote/d/s', 'bytes=0-'), page.client);
    expect(res.status).toBe(206);
    const reader = res.body!.getReader();
    expect((await reader.read()).value).toEqual(pattern(100));
    await expect(reader.read()).rejects.toThrow('Disk gone');

    const again = fakePage((port) => {
      send.head(port, { total: 300, start: 0, end: 299, mime: 'audio/mpeg' });
      send.fail(port, 'unreachable', 'Lost the device');
    });
    const res2 = await hc.respond(get('/_hc_remote/d/s'), again.client);
    expect(res2.status).toBe(200);
    await expect(res2.arrayBuffer()).rejects.toThrow();
  });

  it('cancelling the body tells the page to stop', async () => {
    const page = fakePage((port) => {
      send.head(port, { total: 1000, start: 0, end: 999, mime: 'audio/mpeg' });
      send.chunk(port, pattern(100));
    });
    const res = await hc.respond(get('/_hc_remote/d/s'), page.client);
    await res.body!.cancel();
    await vi.waitFor(() => expect(page.cancelled()).toBe(true));
  });

  it('an end before every announced byte, or more bytes than announced, errors the body', async () => {
    const short = fakePage((port) => {
      send.head(port, { total: 1000, start: 0, end: 999, mime: 'audio/mpeg' });
      send.chunk(port, pattern(100));
      send.end(port);
    });
    const res = await hc.respond(get('/_hc_remote/d/s'), short.client);
    await expect(res.arrayBuffer()).rejects.toThrow();

    const long = fakePage((port) => {
      send.head(port, { total: 1000, start: 0, end: 99, mime: 'audio/mpeg' });
      send.chunk(port, pattern(150));
      send.end(port);
    });
    const res2 = await hc.respond(get('/_hc_remote/d/s', 'bytes=0-99'), long.client);
    await expect(res2.arrayBuffer()).rejects.toThrow();
    await vi.waitFor(() => expect(long.cancelled()).toBe(true));
  });

  it('a chunk before the head or a bad head answers 502; an empty range 416', async () => {
    const early = fakePage((port) => send.chunk(port, pattern(10)));
    expect((await hc.respond(get('/_hc_remote/d/s'), early.client)).status).toBe(502);
    await vi.waitFor(() => expect(early.cancelled()).toBe(true));

    const bad = fakePage((port) => send.head(port, { total: 10, start: 5, end: 20, mime: 'audio/mpeg' }));
    expect((await hc.respond(get('/_hc_remote/d/s'), bad.client)).status).toBe(502);

    const empty = fakePage((port) => send.head(port, { total: 100, start: 100, end: 99, mime: 'audio/mpeg' }));
    expect((await hc.respond(get('/_hc_remote/d/s', 'bytes=100-'), empty.client)).status).toBe(416);
  });

  it('an aborted request cancels the page', async () => {
    const ac = new AbortController();
    const page = fakePage(() => {});
    const pending = hc.respond(get('/_hc_remote/d/s', 'bytes=0-', ac.signal), page.client);
    ac.abort();
    expect((await pending).type).toBe('error');
    await vi.waitFor(() => expect(page.cancelled()).toBe(true));
  });

  it('a bad path is 404 without asking the page; a page that is gone is 503', async () => {
    const page = fakePage(() => {});
    expect((await hc.respond(get('/_hc_remote/only-one'), page.client)).status).toBe(404);
    expect(page.asks).toHaveLength(0);
    const gone: PageClient = {
      postMessage: () => {
        throw new Error('gone');
      },
    };
    expect((await hc.respond(get('/_hc_remote/d/s'), gone)).status).toBe(503);
  });
});

describe('bridges/sw.ts (page side) with sw-remote.js', () => {
  it('streams a song from the handler to the reader, with credit as it reads', async () => {
    const song = pattern(5000);
    const asked: RangeRequest[] = [];
    const credits: number[] = [];
    const handler: RangeHandler = async (r, sink) => {
      asked.push(r);
      const last = r.end ?? song.length - 1;
      sink.head({ total: song.length, start: r.start, end: last, mime: 'audio/flac' });
      let credit = 1024; // the link's window
      let more: (() => void) | undefined;
      sink.onConsumed?.((n) => {
        credits.push(n);
        credit += n;
        more?.();
      });
      for (let at = r.start, i = 0; at <= last; i++) {
        while (credit <= 0) await new Promise<void>((resolve) => (more = resolve));
        const n = Math.min(300, last - at + 1, credit);
        // even chunks: views into the whole song (copied); odd ones: their own buffer (transferred)
        sink.chunk(i % 2 ? song.slice(at, at + n) : song.subarray(at, at + n));
        credit -= n;
        at += n;
      }
      sink.end();
    };
    const page = new FakeContainer();
    const stop = startSwBridge(handler, page);
    const res = await hc.respond(get('/_hc_remote/my%20pc/s9', 'bytes=1000-'), page.client);
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe('bytes 1000-4999/5000');
    expect(res.headers.get('Content-Length')).toBe('4000');
    expect(res.headers.get('Content-Type')).toBe('audio/flac');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(song.subarray(1000));
    expect(song.byteLength).toBe(5000);
    expect(asked).toEqual([{ req: expect.stringMatching(UUID), song: 'my pc/s9', start: 1000 }]);
    await vi.waitFor(() => expect(sum(credits)).toBe(4000));
    // one credit per chunk handed to the reader
    expect(credits.every((n) => n > 0 && n <= 300)).toBe(true);
    expect(page.posted().filter((m) => (m as { chunk?: unknown }).chunk)).toHaveLength(credits.length);
    stop();
  });

  it('a cancel from the reader aborts the handler and nothing more goes to the worker', async () => {
    let signal: AbortSignal | undefined;
    let wrote = false;
    const handler: RangeHandler = async (_r, sink, s) => {
      signal = s;
      sink.head({ total: 100_000, start: 0, end: 99_999, mime: 'audio/mpeg' });
      sink.chunk(new Uint8Array(1000).fill(1));
      await new Promise<void>((resolve) => s.addEventListener('abort', () => resolve()));
      sink.chunk(new Uint8Array(1000).fill(2));
      sink.end();
      wrote = true;
    };
    const page = new FakeContainer();
    const stop = startSwBridge(handler, page);
    const res = await hc.respond(get('/_hc_remote/d/s'), page.client);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(1000);
    await reader.cancel();
    await vi.waitFor(() => expect(wrote).toBe(true));
    expect(signal?.aborted).toBe(true);
    expect(page.posted()).toEqual([
      { head: { total: 100_000, start: 0, end: 99_999, mime: 'audio/mpeg' } },
      { chunk: expect.any(Uint8Array) },
    ]);
    stop();
  });

  describe('watchdog: bytes wait in the worker and no credit comes', () => {
    /** a worker that took the request and then went quiet (stopped, crashed) or still answers pings (paused) */
    function worker(page: FakeContainer, opts: { pong: boolean; consume?: boolean }) {
      const { port1, port2 } = new MessageChannel();
      const got: Array<Record<string, unknown>> = [];
      port1.onmessage = (e: MessageEvent) => {
        const d = e.data as Record<string, unknown>;
        got.push(d);
        if (opts.pong && typeof d.ping === 'number') port1.postMessage({ pong: d.ping });
        if (opts.consume && d.chunk instanceof Uint8Array) port1.postMessage({ consumed: d.chunk.byteLength });
      };
      const event = new MessageEvent('message', { data: { type: 'hc-remote', req: 'r1', song: 'd/s', start: 0 }, ports: [port2] });
      for (const cb of page.listeners) cb(event);
      return { got, close: () => port1.close() };
    }
    const holding = () => {
      const seen: { signal?: AbortSignal } = {};
      const handler: RangeHandler = async (_r, sink, s) => {
        seen.signal = s;
        sink.head({ total: 100_000, start: 0, end: 99_999, mime: 'audio/mpeg' });
        sink.chunk(new Uint8Array(1000).fill(1));
        await new Promise<void>((resolve) => s.addEventListener('abort', () => resolve()));
      };
      return { handler, seen };
    };

    it('a worker that does not answer the ping: the read is cancelled', async () => {
      const { handler, seen } = holding();
      const page = new FakeContainer();
      const stop = startSwBridge(handler, page, { stallMs: 30, pongMs: 20 });
      const w = worker(page, { pong: false });
      await sleep(20);
      expect(seen.signal?.aborted).toBe(false);
      await vi.waitFor(() => expect(seen.signal?.aborted).toBe(true), { timeout: 500 });
      expect(w.got.filter((m) => typeof m.ping === 'number')).toHaveLength(1);
      w.close();
      stop();
    });

    it('a worker that answers (the element is paused) keeps the read; one that reads is never pinged', async () => {
      const { handler, seen } = holding();
      const page = new FakeContainer();
      const stop = startSwBridge(handler, page, { stallMs: 20, pongMs: 20 });
      const w = worker(page, { pong: true });
      await sleep(150);
      expect(seen.signal?.aborted).toBe(false);
      expect(w.got.filter((m) => typeof m.ping === 'number').length).toBeGreaterThanOrEqual(3);
      w.close();
      stop();

      const second = holding();
      const page2 = new FakeContainer();
      const stop2 = startSwBridge(second.handler, page2, { stallMs: 20, pongMs: 20 });
      const w2 = worker(page2, { pong: false, consume: true });
      await sleep(100);
      expect(second.seen.signal?.aborted).toBe(false);
      expect(w2.got.some((m) => typeof m.ping === 'number')).toBe(false);
      w2.close();
      stop2();
    });
  });

  it('a handler that throws before the end answers read_failed (502)', async () => {
    const page = new FakeContainer();
    const stop = startSwBridge(async () => {
      throw new Error('Disk gone');
    }, page);
    const res = await hc.respond(get('/_hc_remote/d/s', 'bytes=0-'), page.client);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('Disk gone');
    stop();

    const sync = new FakeContainer();
    const stopSync = startSwBridge(() => {
      throw new Error('Not here');
    }, sync);
    expect((await hc.respond(get('/_hc_remote/d/s'), sync.client)).status).toBe(502);
    stopSync();
  });

  it('a handler fail and end go through as they are', async () => {
    const page = new FakeContainer();
    const stop = startSwBridge(async (_r, sink) => sink.fail('not_sharing', 'Sharing is off'), page);
    const res = await hc.respond(get('/_hc_remote/d/s'), page.client);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('Sharing is off');
    stop();
  });

  it('credit that comes before onConsumed is handed over when it registers', async () => {
    const page = new FakeContainer();
    let register: (() => void) | undefined;
    const got: number[] = [];
    const stop = startSwBridge(async (_r, sink) => {
      sink.head({ total: 10, start: 0, end: 9, mime: 'audio/mpeg' });
      await new Promise<void>((resolve) => (register = resolve));
      sink.onConsumed?.((n) => got.push(n));
    }, page);
    const { port1, port2 } = new MessageChannel();
    page.client.postMessage({ type: 'hc-remote', req: 'r1', song: 'd/s', start: 0 }, [port2]);
    port1.postMessage({ consumed: 4 });
    port1.postMessage({ consumed: 3 });
    await vi.waitFor(() => expect(register).toBeDefined());
    await sleep(20);
    register?.();
    await vi.waitFor(() => expect(got).toEqual([7]));
    port1.postMessage({ consumed: 5 });
    await vi.waitFor(() => expect(got).toEqual([7, 5]));
    port1.close();
    stop();
  });

  it('refuses a bad request at once and ignores other messages', async () => {
    const page = new FakeContainer();
    const handler = vi.fn<RangeHandler>(async () => {});
    const stop = startSwBridge(handler, page);
    const { port1, port2 } = new MessageChannel();
    const answer = new Promise((resolve) => (port1.onmessage = (e: MessageEvent) => resolve(e.data)));
    page.client.postMessage({ type: 'something-else', req: 'r0', song: 'd/s', start: 0 }, [port2]);
    page.client.postMessage({ type: 'hc-remote', req: 'r1', song: 'd/s', start: 10, end: 5 }, [port2]);
    expect(await answer).toEqual({ fail: { code: 'bad_range', message: 'Bad song request' } });
    expect(handler).not.toHaveBeenCalled();
    port1.close();
    stop();
  });

  it('starts once per container, uses the newer handler; stop fails what still streams', async () => {
    const page = new FakeContainer();
    const first = vi.fn<RangeHandler>(async () => {});
    let signal: AbortSignal | undefined;
    const second: RangeHandler = async (_r, _sink, s) => {
      signal = s;
      await new Promise(() => {});
    };
    const stop = startSwBridge(first, page);
    expect(startSwBridge(second, page)).toBe(stop);
    expect(page.listeners.size).toBe(1);
    expect(page.started).toBe(1);
    const pending = hc.respond(get('/_hc_remote/d/s'), page.client);
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(first).not.toHaveBeenCalled();
    stop();
    expect(page.listeners.size).toBe(0);
    expect(signal?.aborted).toBe(true);
    expect((await pending).status).toBe(503);
    stop();
    const again = startSwBridge(first, page);
    expect(again).not.toBe(stop);
    expect(page.listeners.size).toBe(1);
    again();
    expect(startSwBridge(first, undefined)).toBeTypeOf('function');
  });
});

describe('swBridgeReady / swRemoteUrl', () => {
  function fakeWorker(answer: (msg: unknown, port: MessagePort) => void) {
    const seen = { pings: 0 };
    const controller = {
      postMessage(msg: unknown, transfer: Transferable[]) {
        seen.pings += 1;
        answer(msg, transfer[0] as MessagePort);
      },
    };
    return { controller, seen };
  }

  it('is true when the controlling worker answers the ping, and remembers it', async () => {
    const worker = fakeWorker((msg, port) => hc.answerPing({ data: msg, ports: [port] }));
    expect(await swBridgeReady(1000, worker)).toBe(true);
    expect(await swBridgeReady(1000, worker)).toBe(true);
    expect(worker.seen.pings).toBe(1);
  });

  it('is false for an old worker that never answers, and asks again next time', async () => {
    const worker = fakeWorker(() => {});
    expect(await swBridgeReady(30, worker)).toBe(false);
    expect(await swBridgeReady(30, worker)).toBe(false);
    expect(worker.seen.pings).toBe(2);
  });

  it('is false without a controller or for another bridge version', async () => {
    expect(await swBridgeReady(30, { controller: null })).toBe(false);
    expect(await swBridgeReady(30)).toBe(false); // node: no navigator.serviceWorker
    const other = fakeWorker((_msg, port) => port.postMessage({ type: 'hc-remote-pong', v: 1 }));
    expect(await swBridgeReady(1000, other)).toBe(false);
  });

  it('swRemoteUrl encodes both ids under /_hc_remote/', () => {
    expect(swRemoteUrl('my pc', 's1')).toBe('/_hc_remote/my%20pc/s1');
    expect(swRemoteUrl('3f2a-uuid', 's123')).toBe('/_hc_remote/3f2a-uuid/s123');
  });
});

describe('public/sw.js', () => {
  function loadWorker() {
    const listeners = new Map<string, (event: unknown) => void>();
    const byId = new Map<string, PageClient>();
    const windows: PageClient[] = [];
    const opened: string[] = [];
    const imported: string[] = [];
    const scope: { hcRemote?: HcRemote } & Record<string, unknown> = {
      location: new URL(ORIGIN + '/sw.js'),
      addEventListener: (type: string, cb: (event: unknown) => void) => listeners.set(type, cb),
      skipWaiting: async () => {},
      clients: {
        get: async (id: string) => byId.get(id),
        matchAll: async () => windows,
        claim: async () => {},
      },
    };
    const caches = {
      open: async (name: string) => {
        opened.push(name);
        return { addAll: async () => {}, put: async () => {} };
      },
      keys: async () => [],
      match: async () => undefined,
      delete: async () => true,
    };
    const importScripts = (name: string) => {
      imported.push(name);
      loadRemote(scope);
    };
    const network = vi.fn(async () => new Response('network'));
    new Function('self', 'caches', 'importScripts', 'fetch', SW_JS)(scope, caches, importScripts, network);
    const fire = (type: string, event: unknown) => {
      const cb = listeners.get(type);
      if (!cb) throw new Error(`sw.js has no ${type} listener`);
      cb(event);
    };
    const kept: Array<Promise<unknown>> = [];
    const fetchEvent = (url: string, init: RequestInit = {}, clientId = ''): Promise<Response> | undefined => {
      let responded: Promise<Response> | undefined;
      const respondWith = (p: Promise<Response>) => (responded = p);
      fire('fetch', { request: new Request(url, init), clientId, respondWith, waitUntil: (p: Promise<unknown>) => kept.push(p) });
      return responded;
    };
    return { fire, fetchEvent, byId, windows, opened, imported, network, kept };
  }

  const songPage = () =>
    fakePage((port) => {
      send.head(port, { total: 10, start: 0, end: 9, mime: 'audio/mpeg' });
      send.chunk(port, pattern(10));
      send.end(port);
    });

  it('loads sw-remote.js and keeps the shell cache, now v2', async () => {
    const sw = loadWorker();
    expect(sw.imported).toEqual(['sw-remote.js?v=2']);
    const waits: Array<Promise<unknown>> = [];
    sw.fire('install', { waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
    expect(sw.opened).toEqual(['hostcaster-shell-v2']);
  });

  it('answers /_hc_remote/ through the page that asked, and leaves other requests alone', async () => {
    const sw = loadWorker();
    const own = songPage();
    const other = songPage();
    sw.byId.set('tab-1', own.client);
    sw.windows.push({ ...other.client, focused: true });
    const res = await sw.fetchEvent(ORIGIN + '/_hc_remote/dev-1/s1', { headers: { Range: 'bytes=0-' } }, 'tab-1');
    expect(res?.status).toBe(206);
    expect(new Uint8Array(await res!.arrayBuffer())).toEqual(pattern(10));
    expect(own.asks.map((a) => a.song)).toEqual(['dev-1/s1']);
    expect(other.asks).toHaveLength(0);

    // unknown client: the focused window
    const res2 = await sw.fetchEvent(ORIGIN + '/_hc_remote/dev-1/s2', {}, 'tab-gone');
    expect(res2?.status).toBe(200);
    expect(other.asks.map((a) => a.song)).toEqual(['dev-1/s2']);

    expect(sw.fetchEvent(ORIGIN + '/api/x')).toBeUndefined();
    expect(sw.fetchEvent(ORIGIN + '/_hc_remote/dev-1/s1', { method: 'POST' })).toBeUndefined();
    expect(sw.fetchEvent('https://elsewhere.test/_hc_remote/dev-1/s1')).toBeUndefined();
    expect(sw.network).not.toHaveBeenCalled();
  });

  it('answers 503 when no window can read the song, 404 for a bad path', async () => {
    const sw = loadWorker();
    expect((await sw.fetchEvent(ORIGIN + '/_hc_remote/dev-1/s1'))?.status).toBe(503);
    sw.windows.push(songPage().client);
    expect((await sw.fetchEvent(ORIGIN + '/_hc_remote/dev-1'))?.status).toBe(404);
  });

  it('answers the ping on its port', async () => {
    const sw = loadWorker();
    const { port1, port2 } = new MessageChannel();
    const pong = new Promise((resolve) => (port1.onmessage = (e: MessageEvent) => resolve(e.data)));
    sw.fire('message', { data: { type: 'hc-remote-ping' }, ports: [port2] });
    expect(await pong).toEqual({ type: 'hc-remote-pong', v: 2 });
    port1.close();
  });

  it('keeps itself alive (waitUntil) until a song body is over, also when no page can read it', async () => {
    const sw = loadWorker();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slow = fakePage((port) => {
      send.head(port, { total: 20, start: 0, end: 19, mime: 'audio/mpeg' });
      send.chunk(port, pattern(10));
      void held.then(() => {
        send.chunk(port, pattern(10));
        send.end(port);
      });
    });
    sw.windows.push(slow.client);
    const res = await sw.fetchEvent(ORIGIN + '/_hc_remote/dev-1/s1');
    expect(res?.status).toBe(200);
    expect(sw.kept).toHaveLength(1);
    let over = false;
    void sw.kept[0]!.then(() => (over = true));
    await sleep(20);
    expect(over).toBe(false); // the body is still open
    release();
    expect((await res!.arrayBuffer()).byteLength).toBe(20);
    await sleep(5);
    expect(over).toBe(true);
    // no page: the 503 settles it at once
    const sw2 = loadWorker();
    expect((await sw2.fetchEvent(ORIGIN + '/_hc_remote/dev-1/s1'))?.status).toBe(503);
    await expect(Promise.race([sw2.kept[0], sleep(50).then(() => 'open')])).resolves.toBeUndefined();
  });
});
