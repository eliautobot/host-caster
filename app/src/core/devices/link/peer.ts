// Your devices: the direct connection. One RTCPeerConnection with one ordered, reliable data channel 'hc' per
// (player, serving device) pair. The player makes the offer; offer, answer and trickled ICE candidates travel in
// AMK-sealed signals, so the DTLS fingerprints in the SDP come from the account's own devices and the server that
// forwards the signals cannot step in between. ICE servers (STUN, the operator's TURN) come with the hub ticket.
import type { SignalPayload } from '../types';
import { BUFFER_LOW, chunkSizeFor } from './protocol';
import { Inbox, LowWaiters, type Transport } from './transport';

export const CHANNEL_LABEL = 'hc';
/** a connection that stays 'disconnected' this long is given up */
const DISCONNECTED_MS = 8000;

/** One try at a direct connection (either side). */
export interface DirectAttempt {
  readonly sid: string;
  /** the open data channel; rejects when the try fails or takes longer than `timeoutMs` */
  readonly opened: Promise<Transport>;
  /** an answer, ICE candidate or bye for this sid */
  signal(payload: SignalPayload): void;
  close(reason: string): void;
}

export interface DirectOptions {
  sid: string;
  /** the player starts (offer); the serving device answers */
  initiator: boolean;
  iceServers: RTCIceServer[];
  /** sends a signal to the other device */
  send(payload: SignalPayload): Promise<boolean>;
  timeoutMs: number;
  /** responder: the offer's SDP */
  offer?: string;
}

export type DirectConnector = (opts: DirectOptions) => DirectAttempt;

/** The data channel as a Transport. */
export class DataChannelTransport implements Transport {
  readonly kind = 'direct' as const;
  readonly chunkSize: number;
  closed = false;
  onclose?: (reason: string) => void;
  private low = new LowWaiters();
  private inbox = new Inbox();

  constructor(
    private pc: RTCPeerConnection,
    private dc: RTCDataChannel,
  ) {
    this.chunkSize = chunkSizeFor(pc.sctp?.maxMessageSize);
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = BUFFER_LOW;
    dc.onbufferedamountlow = () => this.low.wake();
    dc.onmessage = (e: MessageEvent) => {
      const d = e.data as unknown;
      if (d instanceof ArrayBuffer) this.inbox.push(new Uint8Array(d));
      else if (ArrayBuffer.isView(d)) this.inbox.push(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
    };
    dc.onclose = () => this.shut('channel-closed');
    dc.onerror = () => this.shut('channel-error');
  }

  get bufferedAmount(): number {
    return this.dc.readyState === 'open' ? this.dc.bufferedAmount : 0;
  }

  get onmessage(): ((frame: Uint8Array) => void) | undefined {
    return this.inbox.handler;
  }

  set onmessage(fn: ((frame: Uint8Array) => void) | undefined) {
    this.inbox.handler = fn;
  }

  send(frame: Uint8Array): void {
    if (this.closed || this.dc.readyState !== 'open') throw new Error('Data channel closed');
    this.dc.send(frame as Uint8Array<ArrayBuffer>);
  }

  whenLow(): Promise<void> {
    if (this.closed || this.dc.bufferedAmount <= BUFFER_LOW) return Promise.resolve();
    return this.low.wait();
  }

  /** the connection failed underneath (ICE) */
  lost(reason: string): void {
    this.shut(reason);
  }

  close(reason = 'closed'): void {
    if (this.closed) return;
    this.shut(reason);
  }

  private shut(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.low.wake();
    try {
      this.dc.close();
      this.pc.close();
    } catch {
      // already closed
    }
    this.onclose?.(reason);
  }
}

/** The WebRTC try (browsers, the desktop app's Chromium, the Android WebView). */
export class PeerAttempt implements DirectAttempt {
  readonly sid: string;
  readonly opened: Promise<Transport>;
  private pc: RTCPeerConnection;
  private resolve!: (t: Transport) => void;
  private reject!: (e: Error) => void;
  private settled = false;
  private transport?: DataChannelTransport;
  private remoteSet = false;
  private queued: (RTCIceCandidateInit | null)[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private downTimer?: ReturnType<typeof setTimeout>;

  constructor(private opts: DirectOptions) {
    this.sid = opts.sid;
    this.opened = new Promise<Transport>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.opened.catch(() => undefined);
    this.pc = new RTCPeerConnection({ iceServers: opts.iceServers });
    this.pc.onicecandidate = (e) => void opts.send({ kind: 'ice', sid: this.sid, candidate: e.candidate ? e.candidate.toJSON() : null });
    this.pc.onconnectionstatechange = () => this.stateChanged();
    this.timer = setTimeout(() => this.fail('timeout'), opts.timeoutMs);
    if (opts.initiator) {
      this.channel(this.pc.createDataChannel(CHANNEL_LABEL, { ordered: true }));
      void this.offer();
    } else {
      this.pc.ondatachannel = (e) => e.channel.label === CHANNEL_LABEL && this.channel(e.channel);
      void this.answer(opts.offer ?? '');
    }
  }

  signal(p: SignalPayload): void {
    if (p.sid !== this.sid) return;
    switch (p.kind) {
      case 'answer':
        if (this.opts.initiator && !this.remoteSet) void this.remote({ type: 'answer', sdp: p.sdp });
        return;
      case 'ice':
        if (!this.remoteSet) this.queued.push(p.candidate);
        else void this.addIce(p.candidate);
        return;
      case 'bye':
        return this.fail(p.reason === 'not-sharing' ? 'not-sharing' : `bye-${p.reason}`);
      default:
        return;
    }
  }

  close(reason: string): void {
    this.fail(reason);
  }

  private async offer() {
    try {
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      const sent = await this.opts.send({ kind: 'offer', sid: this.sid, sdp: this.pc.localDescription?.sdp ?? offer.sdp ?? '' });
      if (!sent) this.fail('signal-failed');
    } catch (err) {
      this.fail(`offer-failed: ${message(err)}`);
    }
  }

  private async answer(sdp: string) {
    try {
      await this.remote({ type: 'offer', sdp });
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      const sent = await this.opts.send({ kind: 'answer', sid: this.sid, sdp: this.pc.localDescription?.sdp ?? answer.sdp ?? '' });
      if (!sent) this.fail('signal-failed');
    } catch (err) {
      this.fail(`answer-failed: ${message(err)}`);
    }
  }

  private async remote(desc: RTCSessionDescriptionInit) {
    try {
      await this.pc.setRemoteDescription(desc);
    } catch (err) {
      return this.fail(`bad-sdp: ${message(err)}`);
    }
    this.remoteSet = true;
    const list = this.queued;
    this.queued = [];
    for (const c of list) await this.addIce(c);
  }

  private async addIce(c: RTCIceCandidateInit | null) {
    try {
      if (c) await this.pc.addIceCandidate(c);
      else await this.pc.addIceCandidate();
    } catch {
      // a candidate that does not fit (another network kind) is fine to leave out
    }
  }

  private channel(dc: RTCDataChannel) {
    const ready = () => {
      if (this.settled || this.transport) return;
      this.transport = new DataChannelTransport(this.pc, dc);
      this.settled = true;
      clearTimeout(this.timer);
      this.resolve(this.transport);
    };
    if (dc.readyState === 'open') ready();
    else dc.addEventListener('open', ready, { once: true });
  }

  private stateChanged() {
    const s = this.pc.connectionState;
    if (s === 'failed' || s === 'closed') return this.fail(`ice-${s}`);
    clearTimeout(this.downTimer);
    if (s === 'disconnected') this.downTimer = setTimeout(() => this.pc.connectionState === 'disconnected' && this.fail('disconnected'), DISCONNECTED_MS);
  }

  private fail(reason: string) {
    clearTimeout(this.timer);
    clearTimeout(this.downTimer);
    if (this.transport) return this.transport.lost(reason);
    if (this.settled) return;
    this.settled = true;
    try {
      this.pc.close();
    } catch {
      // already closed
    }
    this.reject(new Error(reason));
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** WebRTC here (undefined: no RTCPeerConnection, links go through the relay only). */
export function webrtcConnector(): DirectConnector | undefined {
  if (typeof RTCPeerConnection === 'undefined') return undefined;
  return (opts) => new PeerAttempt(opts);
}
