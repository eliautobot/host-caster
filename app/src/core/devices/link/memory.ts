// An in-memory transport pair (tests, and a stand-in while a real one is not needed): ordered, reliable, with a
// simulated send buffer that drains `bandwidth` bytes per tick, so backpressure can be tested.
import { BUFFER_LOW, MAX_CHUNK } from './protocol';
import { Inbox, LowWaiters, type Transport, type TransportKind } from './transport';

export interface MemoryTransportOptions {
  kind?: TransportKind;
  chunkSize?: number;
  /** bytes delivered per tick (default: everything queued) */
  bandwidth?: number;
  /** ms per tick (default 0) */
  tickMs?: number;
  /**
   * Frames that left the send buffer arrive this much later (default 0: with the tick). Like a data channel, bytes on
   * their way no longer count in bufferedAmount: a far link needs no bigger send buffer, only more credit.
   */
  latencyMs?: number;
}

export class MemoryTransport implements Transport {
  readonly kind: TransportKind;
  readonly chunkSize: number;
  closed = false;
  onclose?: (reason: string) => void;
  private inbox = new Inbox();
  /** the highest bufferedAmount seen (tests) */
  maxBuffered = 0;
  /** frames sent (tests) */
  sent: Uint8Array[] = [];
  peer?: MemoryTransport;
  private queue: Uint8Array[] = [];
  private queued = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private low = new LowWaiters();

  constructor(private opts: MemoryTransportOptions = {}) {
    this.kind = opts.kind ?? 'direct';
    this.chunkSize = opts.chunkSize ?? MAX_CHUNK;
  }

  get bufferedAmount(): number {
    return this.queued;
  }

  get onmessage(): ((frame: Uint8Array) => void) | undefined {
    return this.inbox.handler;
  }

  set onmessage(fn: ((frame: Uint8Array) => void) | undefined) {
    this.inbox.handler = fn;
  }

  /** @internal a frame from the other end */
  deliver(frame: Uint8Array): void {
    this.inbox.push(frame);
  }

  send(frame: Uint8Array): void {
    if (this.closed) throw new Error('Transport closed');
    const copy = frame.slice();
    this.sent.push(copy);
    this.queue.push(copy);
    this.queued += copy.length;
    this.maxBuffered = Math.max(this.maxBuffered, this.queued);
    this.schedule();
  }

  whenLow(): Promise<void> {
    if (this.closed || this.queued <= BUFFER_LOW) return Promise.resolve();
    return this.low.wait();
  }

  close(reason = 'closed'): void {
    if (this.closed) return;
    this.finish(reason);
    const peer = this.peer;
    if (peer && !peer.closed) setTimeout(() => peer.finish(reason), 0);
  }

  /** both ends lose the connection at once (no goodbye) */
  drop(reason = 'lost'): void {
    this.finish(reason);
    this.peer?.finish(reason);
  }

  private finish(reason: string) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.queue = [];
    this.queued = 0;
    this.low.wake();
    this.onclose?.(reason);
  }

  private schedule() {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => this.pump(), this.opts.tickMs ?? 0);
  }

  private pump() {
    this.timer = undefined;
    let budget = this.opts.bandwidth ?? Infinity;
    const out: Uint8Array[] = [];
    while (this.queue.length && budget > 0 && !this.closed) {
      const frame = this.queue.shift()!;
      this.queued -= frame.length;
      budget -= frame.length;
      out.push(frame);
    }
    const arrive = () => {
      const peer = this.peer;
      for (const frame of out) if (peer && !peer.closed && !this.closed) peer.deliver(frame);
    };
    if (this.opts.latencyMs && out.length) setTimeout(arrive, this.opts.latencyMs);
    else arrive();
    if (this.queued <= BUFFER_LOW) this.low.wake();
    if (this.queue.length && !this.closed) this.schedule();
  }
}

/** Two connected ends. */
export function memoryPair(opts: MemoryTransportOptions = {}, other: MemoryTransportOptions = opts): [MemoryTransport, MemoryTransport] {
  const a = new MemoryTransport(opts);
  const b = new MemoryTransport(other);
  a.peer = b;
  b.peer = a;
  return [a, b];
}
