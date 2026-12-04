// Your devices: the server relay, used when no direct connection opens and the server relays (hub ticket `relay`).
// The player sends `relay-hello` and the serving device answers `relay-ack`, each with an ephemeral P-256 key, inside
// AMK-sealed signals; sk = HKDF(ECDH, salt sid, info 'hc-relay') (crypto.ts). Frames then travel as hub binary frames
// the server only forwards: it sees ciphertext.
//
// Relay frame (the hub's binary payload after the 16-byte device id it adds and strips):
//   tag (8 bytes, from the sid: tells sessions apart) || counter (u64, big-endian) || AES-GCM(frame) with
//   IV = direction (u32: 1 player -> serving device, 2 back) || counter.
// Counters start at 0 in each direction; a frame whose counter is not the next one (a gap or a replay), or that does
// not open, closes the session.
import { b64u, openRelayFrame, randomBytes, relayIv, sealRelayFrame, type RelayDirection } from '../crypto';
import { BUFFER_LOW, MAX_CHUNK } from './protocol';
import { Inbox, LowWaiters, type Transport } from './transport';

export const RELAY_TAG_BYTES = 8;
export const RELAY_HEADER_BYTES = RELAY_TAG_BYTES + 8;

/** What the relay needs from the hub. */
export interface RelayHub {
  sendBinary(to: string, data: Uint8Array): boolean;
  /**
   * Bytes the hub's socket still holds (WebSocket.bufferedAmount): sent frames wait there, so they count as buffered
   * too, or a fast sender would pile megabytes up in front of the next song's HEAD.
   */
  readonly bufferedAmount?: number;
}

/** the socket says nothing when its buffer drains: it is looked at this often while only it holds bytes */
export const RELAY_DRAIN_POLL_MS = 20;

/** A new link attempt id (sid). */
export const newSid = (): string => b64u(randomBytes(12));

/** The 8-byte session tag of `sid` (first bytes of SHA-256('hc-relay-tag|' + sid)). */
export async function relayTag(sid: string): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(`hc-relay-tag|${sid}`));
  return new Uint8Array(digest, 0, RELAY_TAG_BYTES).slice();
}

export const tagKey = (tag: Uint8Array): string => Array.from(tag.subarray(0, RELAY_TAG_BYTES), (b) => b.toString(16).padStart(2, '0')).join('');

/** counter as 8 big-endian bytes (the same encoding as the IV's last 8 bytes) */
const counterBytes = (direction: RelayDirection, counter: number) => relayIv(direction, counter).subarray(4);

function readCounter(view: DataView, at: number): number {
  return view.getUint32(at) * 2 ** 32 + view.getUint32(at + 4);
}

export class RelayTransport implements Transport {
  readonly kind = 'relay' as const;
  readonly chunkSize = MAX_CHUNK;
  closed = false;
  onclose?: (reason: string) => void;
  private inbox = new Inbox();
  private sendCounter = 0;
  private recvCounter = 0;
  private pending = 0;
  private sendTail: Promise<void> = Promise.resolve();
  private recvTail: Promise<void> = Promise.resolve();
  private low = new LowWaiters();
  private readonly out: RelayDirection;
  private readonly in: RelayDirection;

  /**
   * `key` may still be on its way (the player makes its transport when it sends relay-hello, so frames that arrive
   * with the ack are kept in order until the key is there).
   */
  constructor(
    private hub: RelayHub,
    readonly peer: string,
    readonly sid: string,
    readonly tag: Uint8Array,
    private key: Promise<CryptoKey>,
    initiator: boolean,
  ) {
    this.out = initiator ? 1 : 2;
    this.in = initiator ? 2 : 1;
    key.catch(() => this.close('relay-key'));
  }

  /** frames not sealed and sent yet, plus what the hub's socket still holds (shared with the hub's other traffic) */
  get bufferedAmount(): number {
    return this.pending + (this.closed ? 0 : (this.hub.bufferedAmount ?? 0));
  }

  get onmessage(): ((frame: Uint8Array) => void) | undefined {
    return this.inbox.handler;
  }

  set onmessage(fn: ((frame: Uint8Array) => void) | undefined) {
    this.inbox.handler = fn;
  }

  send(frame: Uint8Array): void {
    if (this.closed) throw new Error('Relay closed');
    const counter = this.sendCounter++;
    const plain = frame.slice();
    this.pending += plain.length;
    this.sendTail = this.sendTail.then(async () => {
      if (this.closed) return;
      try {
        const sealed = await sealRelayFrame(await this.key, this.out, counter, plain);
        if (this.closed) return;
        const msg = new Uint8Array(RELAY_HEADER_BYTES + sealed.length);
        msg.set(this.tag.subarray(0, RELAY_TAG_BYTES), 0);
        msg.set(counterBytes(this.out, counter), RELAY_TAG_BYTES);
        msg.set(sealed, RELAY_HEADER_BYTES);
        if (!this.hub.sendBinary(this.peer, msg)) this.close('hub-closed');
      } catch {
        this.close('relay-send');
      } finally {
        this.pending -= plain.length;
        if (this.pending <= BUFFER_LOW) this.low.wake();
      }
    });
  }

  async whenLow(): Promise<void> {
    while (!this.closed && this.bufferedAmount > BUFFER_LOW) {
      // frames still being sealed wake us when they are out; the socket's own buffer is looked at now and then
      if (this.pending > BUFFER_LOW) await this.low.wait();
      else await new Promise((r) => setTimeout(r, RELAY_DRAIN_POLL_MS));
    }
  }

  /** A relay frame for this session (its tag matched). */
  receive(data: Uint8Array): void {
    if (this.closed) return;
    if (data.length < RELAY_HEADER_BYTES + 16) return this.close('relay-bad-frame');
    const counter = readCounter(new DataView(data.buffer, data.byteOffset, data.byteLength), RELAY_TAG_BYTES);
    if (counter !== this.recvCounter) return this.close(counter < this.recvCounter ? 'relay-replay' : 'relay-gap');
    this.recvCounter++;
    const sealed = data.slice(RELAY_HEADER_BYTES);
    this.recvTail = this.recvTail.then(async () => {
      if (this.closed) return;
      try {
        const frame = await openRelayFrame(await this.key, this.in, counter, sealed);
        if (!this.closed) this.inbox.push(frame);
      } catch {
        this.close('relay-bad-frame');
      }
    });
  }

  close(reason = 'closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.low.wake();
    this.onclose?.(reason);
  }
}
