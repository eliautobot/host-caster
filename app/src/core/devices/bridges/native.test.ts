import { describe, expect, it } from 'vitest';
import type { DesktopRemoteBridge, RangeHead, RangeRequest, RangeSink } from '../types';
import { startAndroidBridge, toBase64, type HostCasterRemotePlugin } from './android';
import { startDesktopBridge } from './desktop';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HEAD: RangeHead = { total: 10, start: 0, end: 9, mime: 'audio/mpeg' };

/** a range handler that writes a head, `n` chunks (waiting for credit between them) and an end */
function writer(n = 3, opts: { waitCredit?: boolean } = {}) {
  const seen: { req: RangeRequest; signal: AbortSignal; credit: number[] }[] = [];
  const handle = async (req: RangeRequest, sink: RangeSink, signal: AbortSignal) => {
    const entry = { req, signal, credit: [] as number[] };
    seen.push(entry);
    let granted = 0;
    sink.onConsumed?.((b) => {
      entry.credit.push(b);
      granted += b;
    });
    sink.head(HEAD);
    for (let i = 0; i < n; i++) {
      if (signal.aborted) return;
      await sink.chunk(new Uint8Array([i, i, i]));
      if (opts.waitCredit) while (granted < (i + 1) * 3 && !signal.aborted) await wait(2);
    }
    if (!signal.aborted) sink.end();
  };
  return { seen, handle };
}

class FakeDesktop implements DesktopRemoteBridge {
  calls: unknown[][] = [];
  req?: (r: RangeRequest) => void;
  consumed?: (e: { req: string; bytes: number }) => void;
  cancel?: (e: { req: string }) => void;
  onRequest(cb: (r: RangeRequest) => void) {
    this.req = cb;
    return () => (this.req = undefined);
  }
  head(req: string, info: RangeHead) {
    this.calls.push(['head', req, info]);
  }
  chunk(req: string, bytes: Uint8Array) {
    this.calls.push(['chunk', req, Array.from(bytes)]);
    // the main process reports what the media element read
    setTimeout(() => this.consumed?.({ req, bytes: bytes.length }), 1);
  }
  end(req: string) {
    this.calls.push(['end', req]);
  }
  fail(req: string, code: string, message: string) {
    this.calls.push(['fail', req, code, message]);
  }
  onConsumed(cb: (e: { req: string; bytes: number }) => void) {
    this.consumed = cb;
    return () => (this.consumed = undefined);
  }
  onCancel(cb: (e: { req: string }) => void) {
    this.cancel = cb;
    return () => (this.cancel = undefined);
  }
}

describe('desktop bridge (page side)', () => {
  it('answers a range request with head, chunks, end and passes consumption on as credit', async () => {
    const b = new FakeDesktop();
    const w = writer(3, { waitCredit: true });
    const stop = startDesktopBridge(w.handle, b)!;
    b.req!({ req: 'd1', song: 'dev/s1', start: 0 });
    await wait(60);
    expect(b.calls).toEqual([
      ['head', 'd1', HEAD],
      ['chunk', 'd1', [0, 0, 0]],
      ['chunk', 'd1', [1, 1, 1]],
      ['chunk', 'd1', [2, 2, 2]],
      ['end', 'd1'],
    ]);
    expect(w.seen[0]!.credit).toEqual([3, 3, 3]);
    stop();
    expect(b.req).toBeUndefined();
  });

  it('cancel aborts the handler and nothing more is sent', async () => {
    const b = new FakeDesktop();
    const w = writer(50, { waitCredit: true });
    b.chunk = function (req: string, bytes: Uint8Array) {
      this.calls.push(['chunk', req, Array.from(bytes)]); // nobody reads: no credit
    };
    startDesktopBridge(w.handle, b);
    b.req!({ req: 'd2', song: 'dev/s1', start: 5, end: 9 });
    await wait(10);
    b.cancel!({ req: 'd2' });
    await wait(10);
    expect(w.seen[0]!.signal.aborted).toBe(true);
    expect(w.seen[0]!.req).toEqual({ req: 'd2', song: 'dev/s1', start: 5, end: 9 });
    expect(b.calls.filter((c) => c[0] === 'end')).toHaveLength(0);
    expect(b.calls.filter((c) => c[0] === 'chunk')).toHaveLength(1);
  });

  it('a handler that throws fails the request', async () => {
    const b = new FakeDesktop();
    startDesktopBridge(async () => {
      throw new Error('boom');
    }, b);
    b.req!({ req: 'd3', song: 'dev/s1', start: 0 });
    await wait(5);
    expect(b.calls).toEqual([['fail', 'd3', 'read_failed', 'boom']]);
  });
});

function fakePlugin(opts: { chunkOk?: (n: number) => boolean } = {}) {
  const listeners = new Map<string, (e: never) => void>();
  const calls: unknown[] = [];
  let chunks = 0;
  const p = {
    status: async () => ({ base: '/_hostcaster_remote_/tok/' }),
    head: async (o: unknown) => {
      calls.push(['head', o]);
      return { ok: true };
    },
    chunk: async (o: { req: string; data: string }) => {
      calls.push(['chunk', o.req, Array.from(Buffer.from(o.data, 'base64'))]);
      return { ok: opts.chunkOk ? opts.chunkOk(chunks++) : true };
    },
    end: async (o: unknown) => {
      calls.push(['end', o]);
      return { ok: true };
    },
    fail: async (o: unknown) => {
      calls.push(['fail', o]);
      return { ok: true };
    },
    addListener: async (event: string, cb: (e: never) => void) => {
      listeners.set(event, cb);
      return { remove: async () => void listeners.delete(event) };
    },
  } as unknown as HostCasterRemotePlugin;
  const emit = (event: string, e: unknown) => (listeners.get(event) as ((x: unknown) => void) | undefined)?.(e);
  return { p, calls, emit, listeners };
}

describe('Android bridge (page side)', () => {
  it('base64 for the plugin, also past 32 KB', () => {
    const big = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 7) & 0xff);
    expect(toBase64(big)).toBe(Buffer.from(big).toString('base64'));
    expect(toBase64(new Uint8Array())).toBe('');
  });

  it('answers the plugin: head, base64 chunks in order, end; consumed grants credit', async () => {
    const f = fakePlugin();
    const w = writer(3);
    const stop = startAndroidBridge(w.handle, f.p)!;
    await wait(0);
    f.emit('request', { req: 'a1', song: 'dev/s2', start: 3, end: 9 });
    await wait(10);
    f.emit('consumed', { req: 'a1', bytes: 262_144 });
    expect(f.calls).toEqual([
      ['head', { req: 'a1', ...HEAD }],
      ['chunk', 'a1', [0, 0, 0]],
      ['chunk', 'a1', [1, 1, 1]],
      ['chunk', 'a1', [2, 2, 2]],
      ['end', { req: 'a1' }],
    ]);
    expect(w.seen[0]!.req).toEqual({ req: 'a1', song: 'dev/s2', start: 3, end: 9 });
    stop();
    await wait(0);
    expect(f.listeners.size).toBe(0);
  });

  it('cancel from the WebView aborts; a chunk the plugin no longer takes (ok false) ends the request', async () => {
    const f = fakePlugin({ chunkOk: (n) => n < 1 });
    const w = writer(10);
    startAndroidBridge(w.handle, f.p);
    await wait(0);
    f.emit('request', { req: 'a2', song: 'dev/s2', start: 0 });
    await wait(10);
    expect(w.seen[0]!.signal.aborted).toBe(true);
    expect(f.calls.filter((c) => (c as unknown[])[0] === 'chunk')).toHaveLength(2);
    expect(f.calls.some((c) => (c as unknown[])[0] === 'end')).toBe(false);

    const g = fakePlugin();
    const slow = writer(100, { waitCredit: true });
    startAndroidBridge(slow.handle, g.p);
    await wait(0);
    g.emit('request', { req: 'a3', song: 'dev/s2', start: 0 });
    await wait(5);
    g.emit('cancel', { req: 'a3' });
    await wait(5);
    expect(slow.seen[0]!.signal.aborted).toBe(true);
  });
});
