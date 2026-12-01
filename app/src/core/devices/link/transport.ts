// Your devices: what a link sends its frames over. Two kinds: the WebRTC data channel (peer.ts, 'direct') and the
// server relay (relay.ts, 'relay'). Both are ordered and reliable; one message = one frame.

export type TransportKind = 'direct' | 'relay';

export interface Transport {
  readonly kind: TransportKind;
  /** DATA payload size (from the data channel's maxMessageSize; 64 KB at most) */
  readonly chunkSize: number;
  /** bytes handed to send() that are not on their way yet */
  readonly bufferedAmount: number;
  readonly closed: boolean;
  /** one frame; throws when closed */
  send(frame: Uint8Array): void;
  /** resolves when bufferedAmount is down to BUFFER_LOW (at once when it is, or when the transport closes) */
  whenLow(): Promise<void>;
  /** set by the link */
  onmessage?: (frame: Uint8Array) => void;
  /** set by the link: called once, when either side closes or the connection is lost */
  onclose?: (reason: string) => void;
  close(reason?: string): void;
}

/** Resolvers waiting for the buffer to drain (shared by both transports). */
export class LowWaiters {
  private waiting: (() => void)[] = [];

  wait(): Promise<void> {
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  wake(): void {
    const list = this.waiting;
    this.waiting = [];
    for (const fn of list) fn();
  }
}

/** Frames that arrive before the link took the transport wait here (the link attaches right after it opens). */
export class Inbox {
  private fn?: (frame: Uint8Array) => void;
  private early: Uint8Array[] = [];

  get handler(): ((frame: Uint8Array) => void) | undefined {
    return this.fn;
  }

  set handler(fn: ((frame: Uint8Array) => void) | undefined) {
    this.fn = fn;
    if (!fn || !this.early.length) return;
    const list = this.early;
    this.early = [];
    for (const f of list) fn(f);
  }

  push(frame: Uint8Array): void {
    if (this.fn) this.fn(frame);
    else if (this.early.length < 4096) this.early.push(frame);
  }
}
