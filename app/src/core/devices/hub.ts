// Your devices: the hub socket (presence, "the list changed", sealed signals, relay frames). One per device:
// POST /api/devices/socket for a one-time ticket, then a WebSocket to the server (same origin on the web, api.baseUrl
// in the apps). Reconnects 1 s .. 30 s with jitter, at once when the network or the app comes back. A newer socket of
// this device (another tab) closes this one with 4000: this one waits until its app is shown again, so two tabs never
// take the socket from each other in a loop. This device's id is its own (deps.me()), never the one the server's hello
// names (a mismatch closes the socket and asks for a refresh). The server's clock (hello and pong carry `now`) dates
// sealed signals, so two devices whose clocks differ still link. Contract: .work/device-share.md, "Hub".
import { ApiError } from '../api/client';
import { createEmitter } from '../util/emitter';
import { NonceCache, openSignalChecked, sealSignal } from './crypto';
import type { DeviceHub, DeviceHubEvents, OpenedSignal, SignalPayload, SocketTicket } from './types';

export const RECONNECT_MIN_MS = 1000;
export const RECONNECT_MAX_MS = 30_000;
/** a socket that says nothing (no hello) this long is closed and tried again */
const HELLO_TIMEOUT_MS = 15_000;
const PING_EVERY_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
/** server limits */
const MAX_SIGNAL_CHARS = 32 * 1024;
const MAX_PAIR_CHARS = 4096;
const MAX_BINARY_BYTES = 256 * 1024;
/** close code of a socket replaced by a newer one of the same device */
export const CLOSE_REPLACED = 4000;

/** The WebSocket parts the hub uses (tests pass a fake). */
export interface HubSocket {
  readonly readyState: number;
  binaryType: string;
  readonly bufferedAmount: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string) => HubSocket;

export interface HubDeps {
  ticket(): Promise<SocketTicket>;
  /** '' = same origin as the page */
  baseUrl(): string;
  socket?: SocketFactory;
  /** the account key's signal key and this device's own id (kept by the device, not taken from the server) */
  signalKey(): CryptoKey | undefined;
  me(): string | undefined;
  /** the server's hello named another device than deps.me(): the socket closed; refresh the list */
  onMismatch?(serverMe: string): void;
  /** calls cb when the network or the app comes back; returns the unsubscribe */
  onWake?(cb: () => void): () => void;
  /** the ticket says this device cannot connect (removed, signed out): the hub stops */
  onRefused?(err: ApiError): void;
  random?(): number;
  now?(): number;
}

const OPEN = 1;

/** Reconnect delay after `attempt` failures in a row: 1 s, 2 s, 4 s ... 30 s, each +-20 % (never under 1 s). */
export function backoffMs(attempt: number, random = Math.random()): number {
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, attempt));
  return Math.round(Math.min(RECONNECT_MAX_MS, Math.max(RECONNECT_MIN_MS, base * (0.8 + 0.4 * random))));
}

/** wss://host/api/devices/socket?ticket=... from the API base ('' = this page's origin) */
export function socketUrl(baseUrl: string, path: string, ticket: string): string {
  const origin = baseUrl || (typeof location !== 'undefined' ? location.origin : '');
  const url = `${origin.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}${path.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket)}`;
  return url.replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`);
}

const HEX = /^[0-9a-f]{32}$/;

/** UUID text -> its 16 bytes (the relay frame's device id) */
export function uuidBytes(id: string): Uint8Array<ArrayBuffer> {
  const hex = id.replace(/-/g, '').toLowerCase();
  if (!HEX.test(hex)) throw new Error('Not a device id');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function uuidFromBytes(b: Uint8Array): string {
  const hex = Array.from(b.subarray(0, 16), (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type HubEvents = DeviceHubEvents;

export class Hub implements DeviceHub {
  private emitter = createEmitter<HubEvents>();
  private ws?: HubSocket;
  private stopped = true;
  private connecting = false;
  private attempt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private helloTimer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongTimer?: ReturnType<typeof setTimeout>;
  private offWake?: () => void;
  /** closed by a newer socket of this device: wait for the app to be shown again */
  private parked = false;
  private onlineSet = new Set<string>();
  private nonces = new NonceCache();
  private opened = new Map<string, Promise<OpenedSignal | undefined>>();
  /** signals that arrived lately: the same one again is a replay and goes nowhere */
  private arrived = new Set<string>();
  private openChain: Promise<unknown> = Promise.resolve();
  private _connected = false;
  /** server time - local time (ms), from hello and pong; undefined until a server said its time */
  private offset?: number;
  private pingSentAt?: number;
  private _iceServers: RTCIceServer[] = [];
  private _relay = false;

  constructor(private deps: HubDeps) {}

  get connected(): boolean {
    return this._connected;
  }
  get me(): string | undefined {
    return this.deps.me();
  }
  /** server time - this device's clock (ms); undefined while no server said its time */
  get clockOffsetMs(): number | undefined {
    return this.offset;
  }
  get iceServers(): RTCIceServer[] {
    return this._iceServers;
  }
  get relay(): boolean {
    return this._relay;
  }
  /** bytes queued on the socket (relay senders keep it low) */
  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }
  /** the devices online right now (as the hub said last) */
  get onlineIds(): string[] {
    return [...this.onlineSet];
  }
  get running(): boolean {
    return !this.stopped;
  }

  online(deviceId: string): boolean {
    return this._connected && this.onlineSet.has(deviceId);
  }

  on<K extends keyof HubEvents>(event: K, cb: (e: HubEvents[K]) => void): () => void {
    return this.emitter.on(event, cb);
  }

  /** Connects and stays connected until stop(). Idempotent. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.parked = false;
    this.attempt = 0;
    this.offWake = this.deps.onWake?.(() => this.wake());
    void this.connect();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.offWake?.();
    this.offWake = undefined;
    clearTimeout(this.timer);
    const ws = this.ws;
    this.detach();
    if (ws) {
      try {
        ws.close(1000, 'bye');
      } catch {
        // already closed
      }
    }
  }

  /** The network or the app came back: connect now, or check the open socket still answers. */
  wake(): void {
    if (this.stopped) return;
    this.parked = false;
    if (this._connected) return this.ping(5000);
    if (this.connecting || (this.ws && !this._connected)) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.attempt = 0;
    void this.connect();
  }

  /** Seals `payload` for `to` with K(signal) and sends it; false when the socket is not open (or no key here). */
  async signal(to: string, payload: SignalPayload): Promise<boolean> {
    const key = this.deps.signalKey();
    const me = this.deps.me();
    if (!key || !me || !this.isOpen()) return false;
    const data = await sealSignal(key, me, to, payload, this.now());
    if (data.length > MAX_SIGNAL_CHARS || !this.isOpen()) return false;
    this.ws!.send(JSON.stringify({ t: 'signal', to, data }));
    return true;
  }

  /** A pairing message (plaintext JSON, pairing.ts) to `to`; false when the socket is not open or it is too big. */
  sendPair(to: string, data: string): boolean {
    if (!this.isOpen() || typeof data !== 'string' || data.length > MAX_PAIR_CHARS) return false;
    this.ws!.send(JSON.stringify({ t: 'pair', to, data }));
    return true;
  }

  /** A relay frame to `to` (the hub adds its 16-byte id); false when closed or too big for the server. */
  sendBinary(to: string, data: Uint8Array): boolean {
    if (!this.isOpen() || data.length + 16 > MAX_BINARY_BYTES) return false;
    let id: Uint8Array;
    try {
      id = uuidBytes(to);
    } catch {
      return false;
    }
    const frame = new Uint8Array(16 + data.length);
    frame.set(id);
    frame.set(data, 16);
    this.ws!.send(frame);
    return true;
  }

  /**
   * Opens a sealed signal from `from` (to this device). Undefined: not sealed with the account key, not for this device,
   * outside the 120 s window, or replayed. The same (from, data) opened twice (the hub's own `opened` event and a
   * caller) gives the same answer.
   */
  openSignal(from: string, data: string): Promise<OpenedSignal | undefined> {
    const cacheKey = `${from}\u0000${data}`;
    const have = this.opened.get(cacheKey);
    if (have) return have;
    const run = this.openChain.then(async (): Promise<OpenedSignal | undefined> => {
      const key = this.deps.signalKey();
      const me = this.deps.me();
      if (!key || !me) return undefined;
      const r = await openSignalChecked(key, from, me, data, this.nonces, this.now());
      if ('payload' in r) return { from, payload: r.payload };
      // sealed right, for this pair, but too old or too new: a clock is off
      if (r.fail === 'time') this.emitter.emit('clock', { from, skewMs: r.skewMs });
      return undefined;
    });
    this.openChain = run.catch(() => undefined);
    this.opened.set(cacheKey, run);
    if (this.opened.size > 256) this.opened.delete(this.opened.keys().next().value!);
    return run;
  }

  // ---- socket ---------------------------------------------------------------------------------------------------------

  private localNow(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** the server's time when known, else this device's */
  now(): number {
    return this.localNow() + (this.offset ?? 0);
  }

  private takeServerTime(serverNow: unknown, rttMs?: number): void {
    if (typeof serverNow !== 'number' || !Number.isFinite(serverNow) || serverNow <= 0) return;
    // the server's time is about half a round trip old when it arrives
    this.offset = Math.round(serverNow + (rttMs ?? 0) / 2 - this.localNow());
  }

  private isOpen(): boolean {
    return Boolean(this.ws && this._connected && this.ws.readyState === OPEN);
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting || this.parked) return;
    this.connecting = true;
    let ticket: SocketTicket;
    try {
      ticket = await this.deps.ticket();
    } catch (err) {
      this.connecting = false;
      if (this.stopped) return;
      // no device for this session (removed, or a request that expired) or signed out: no point in trying again
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || (err.status === 409 && err.code === 'no_device') || err.status === 404)) {
        this.stop();
        this.deps.onRefused?.(err);
        return;
      }
      this.retry();
      return;
    }
    this.connecting = false;
    if (this.stopped || this.parked) return;
    this._iceServers = Array.isArray(ticket.iceServers) ? ticket.iceServers : [];
    this._relay = Boolean(ticket.relay);
    let ws: HubSocket;
    try {
      ws = (this.deps.socket ?? defaultSocket)(socketUrl(this.deps.baseUrl(), ticket.path || '/api/devices/socket', ticket.ticket));
    } catch {
      this.retry();
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (ev) => {
      if (this.ws === ws) this.onMessage(ev.data);
    };
    ws.onclose = (ev) => {
      if (this.ws === ws) this.onClose(ev.code, ev.reason);
    };
    ws.onerror = () => {
      // onclose follows
    };
    clearTimeout(this.helloTimer);
    this.helloTimer = setTimeout(() => {
      if (this.ws === ws && !this._connected) this.drop(ws, 4001, 'no hello');
    }, HELLO_TIMEOUT_MS);
  }

  private retry(): void {
    if (this.stopped || this.parked) return;
    clearTimeout(this.timer);
    const wait = backoffMs(this.attempt++, this.deps.random?.() ?? Math.random());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.connect();
    }, wait);
  }

  /** Forgets the socket (and its timers) without waiting for a close handshake that may never come. */
  private detach(): void {
    clearTimeout(this.helloTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    this.pingTimer = undefined;
    this.pongTimer = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) ws.onmessage = ws.onclose = ws.onerror = null;
    const was = this._connected;
    this._connected = false;
    this.onlineSet.clear();
    if (was) this.emitter.emit('close', { code: 1000, reason: 'stopped' });
  }

  /** a socket that stopped answering: close it in the background, reconnect now */
  private drop(ws: HubSocket, code: number, reason: string): void {
    if (this.ws !== ws) return;
    try {
      ws.close(code, reason);
    } catch {
      // gone already
    }
    this.onClose(code, reason);
  }

  private onClose(code: number, reason: string): void {
    const was = this._connected;
    clearTimeout(this.helloTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    this.pingTimer = undefined;
    this.pongTimer = undefined;
    if (this.ws) this.ws.onmessage = this.ws.onclose = this.ws.onerror = null;
    this.ws = undefined;
    this._connected = false;
    this.onlineSet.clear();
    if (was) this.emitter.emit('close', { code, reason });
    if (this.stopped) return;
    if (code === CLOSE_REPLACED) {
      // another tab or window of this device took the socket: wait until this one is shown again
      this.parked = true;
      return;
    }
    this.retry();
  }

  private ping(timeoutMs = PONG_TIMEOUT_MS): void {
    const ws = this.ws;
    if (!ws || !this.isOpen() || this.pongTimer) return;
    try {
      ws.send(JSON.stringify({ t: 'ping' }));
      this.pingSentAt = this.localNow();
    } catch {
      return this.drop(ws, 4002, 'send failed');
    }
    this.pongTimer = setTimeout(() => {
      this.pongTimer = undefined;
      this.drop(ws, 4002, 'no pong');
    }, timeoutMs);
  }

  private onMessage(data: unknown): void {
    if (typeof data !== 'string') return this.onBinary(data);
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (msg.t) {
      case 'hello': {
        clearTimeout(this.helloTimer);
        const mine = this.deps.me();
        if (!mine || (typeof msg.me === 'string' && msg.me !== mine)) {
          // the server put this socket on another device than the one this device is: never sign as that one
          const ws = this.ws;
          if (ws) this.drop(ws, 4003, 'not this device');
          this.deps.onMismatch?.(typeof msg.me === 'string' ? msg.me : '');
          this.emitter.emit('devices', undefined);
          return;
        }
        this.takeServerTime(msg.now);
        this._connected = true;
        this.attempt = 0;
        this.onlineSet = new Set(Array.isArray(msg.online) ? (msg.online as string[]) : []);
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => this.ping(), PING_EVERY_MS);
        this.emitter.emit('open', { me: mine, online: [...this.onlineSet] });
        return;
      }
      case 'presence':
        this.onlineSet = new Set(Array.isArray(msg.online) ? (msg.online as string[]) : []);
        this.emitter.emit('presence', { online: [...this.onlineSet] });
        return;
      case 'devices':
        this.emitter.emit('devices', undefined);
        return;
      case 'sync':
        this.emitter.emit('sync', undefined);
        return;
      case 'signal': {
        if (typeof msg.from !== 'string' || typeof msg.data !== 'string') return;
        const e = { from: msg.from, data: msg.data };
        const seen = `${e.from}\u0000${e.data}`;
        if (this.arrived.has(seen)) return;
        this.arrived.add(seen);
        if (this.arrived.size > 512) this.arrived.delete(this.arrived.values().next().value!);
        this.emitter.emit('signal', e);
        void this.openSignal(e.from, e.data).then((opened) => opened && this.emitter.emit('opened', opened));
        return;
      }
      case 'signal-failed':
        this.emitter.emit('signal-failed', { to: String(msg.to), reason: msg.reason === 'not_allowed' ? 'not_allowed' : 'offline' });
        return;
      case 'relay-failed': {
        // the server also says 'not_allowed' (not an approved device of this account): for the player that device
        // cannot be reached, like an offline one
        const reason = msg.reason === 'limit' || msg.reason === 'off' ? msg.reason : 'offline';
        this.emitter.emit('relay-failed', { to: String(msg.to), reason });
        return;
      }
      case 'removed': {
        this.emitter.emit('removed', undefined);
        this.stop();
        return;
      }
      case 'pong':
        clearTimeout(this.pongTimer);
        this.pongTimer = undefined;
        this.takeServerTime(msg.now, this.pingSentAt !== undefined ? this.localNow() - this.pingSentAt : undefined);
        this.pingSentAt = undefined;
        return;
      case 'pair':
        if (typeof msg.from === 'string' && typeof msg.data === 'string' && msg.data.length <= MAX_PAIR_CHARS) this.emitter.emit('pair', { from: msg.from, data: msg.data });
        return;
      case 'pair-failed':
        this.emitter.emit('pair-failed', { to: String(msg.to), reason: typeof msg.reason === 'string' ? msg.reason : 'not_allowed' });
        return;
      default:
    }
  }

  private onBinary(data: unknown): void {
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return;
    if (bytes.length < 16) return;
    this.emitter.emit('binary', { from: uuidFromBytes(bytes), data: bytes.subarray(16) });
  }
}

function defaultSocket(url: string): HubSocket {
  if (typeof WebSocket === 'undefined') throw new Error('No WebSocket here');
  return new WebSocket(url) as unknown as HubSocket;
}
