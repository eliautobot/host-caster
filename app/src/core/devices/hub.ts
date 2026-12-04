// Your devices: the hub socket (presence, "the list changed", sealed signals, relay frames). One per device:
// POST /api/devices/socket for a one-time ticket, then a WebSocket to the server (same origin on the web, api.baseUrl
// in the apps). Reconnects 1 s .. 30 s with jitter, at once when the network or the app comes back. A newer socket of
// this device closes this one with 4000: in a browser that is another tab, and this one waits until its page is shown
// again (or, while it is shown, asks for the socket back after PARK_MIN_MS .. PARK_MAX_MS), so two tabs never take the
// socket from each other in a quick loop; the desktop and phone apps have one window, so they connect again after a
// short wait (longer each time in a row). A refused ticket (signed out, no device for this session, a proxy in the
// way) is tried again after REFUSED_MIN_MS .. REFUSED_MAX_MS and at once when the app wakes; the devices service stops
// the hub when the refusal is for good (signed out, removed). Every wait of that kind says why in the log.
// This device's id is its own (deps.me()), never the one the server's hello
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
/** a refused ticket is asked for again after this long, doubling up to REFUSED_MAX_MS (and at once on wake) */
export const REFUSED_MIN_MS = 30_000;
export const REFUSED_MAX_MS = 5 * 60_000;
/** a browser tab whose socket another tab took asks for it back after this long while it is shown, doubling */
export const PARK_MIN_MS = 60_000;
export const PARK_MAX_MS = 10 * 60_000;
/** a socket that stayed open this long was not in a replace loop: the waits after a replace start over */
const REPLACED_STABLE_MS = 5 * 60_000;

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
  /**
   * the ticket was refused (signed out, no device for this session, removed, or a proxy in the way): the hub asks again
   * later (REFUSED_MIN_MS, doubling) and on wake; the caller checks and stops it when the refusal is for good
   */
  onRefused?(err: ApiError): void;
  /**
   * this app has one window (the desktop and phone apps): a newer socket of this device is never another tab, so a
   * replaced socket connects again after a short wait instead of waiting to be shown again
   */
  singleWindow?(): boolean;
  /** the page is shown right now (a parked browser tab asks for the socket back only while shown); default: shown */
  visible?(): boolean;
  /** one line for the app's log about why the hub is not connected (default: the console) */
  log?(line: string): void;
  random?(): number;
  now?(): number;
}

const OPEN = 1;

/** Reconnect delay after `attempt` failures in a row: 1 s, 2 s, 4 s ... 30 s, each +-20 % (never under 1 s). */
export function backoffMs(attempt: number, random = Math.random(), min = RECONNECT_MIN_MS, max = RECONNECT_MAX_MS): number {
  const base = Math.min(max, min * 2 ** Math.max(0, attempt));
  return Math.round(Math.min(max, Math.max(min, base * (0.8 + 0.4 * random))));
}

/** the ticket answers that mean "not for this device right now" (signed out, no device bound, removed, no hub here) */
const isRefusal = (err: unknown): err is ApiError =>
  err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404 || (err.status === 409 && err.code === 'no_device'));

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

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
  /** a browser tab closed by a newer socket of this device: waits until shown again (or parkTimer, while shown) */
  private parked = false;
  private parkTimer?: ReturnType<typeof setTimeout>;
  /** sockets replaced by a newer one in a row (the waits after a replace grow with it) */
  private replaced = 0;
  /** when the socket said hello (how long it stayed decides whether a replace starts the waits over) */
  private connectedAt?: number;
  /** the last ticket refusal while the hub waits to ask again; refusals in a row */
  private refusal?: ApiError;
  private refusals = 0;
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
  /** the last ticket was refused: the hub asks again later (or on wake) */
  get refused(): boolean {
    return Boolean(this.refusal);
  }
  /** a browser tab that gave the socket to another tab of this device */
  get isParked(): boolean {
    return this.parked;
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
    this.replaced = 0;
    this.refusal = undefined;
    this.refusals = 0;
    this.offWake = this.deps.onWake?.(() => this.wake());
    void this.connect();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.offWake?.();
    this.offWake = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.parkTimer);
    this.parkTimer = undefined;
    this.refusal = undefined;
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

  /**
   * The network or the app came back, or a request needs the hub now: connect now (also after a refused ticket, or
   * parked in a tab), or check the open socket still answers.
   */
  wake(): void {
    if (this.stopped) return;
    this.unpark();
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

  /** a line for the log: why the hub is not connected */
  private note(line: string): void {
    try {
      if (this.deps.log) this.deps.log(line);
      else console.warn(`[hostcaster] devices: ${line}`);
    } catch {
      // logging never stops the hub
    }
  }

  private unpark(): void {
    this.parked = false;
    clearTimeout(this.parkTimer);
    this.parkTimer = undefined;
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
      if (isRefusal(err)) return this.ticketRefused(err);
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

  private random(): number {
    return this.deps.random?.() ?? Math.random();
  }

  private retry(): void {
    this.retryIn(backoffMs(this.attempt++, this.random()));
  }

  private retryIn(wait: number): void {
    if (this.stopped || this.parked) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.connect();
    }, wait);
  }

  /**
   * The server refused the ticket. Signed out, removed or no device for this session: the devices service hears it
   * (onRefused), takes the device back or stops the hub. Until then (and when it was a proxy or a server restarting)
   * the hub asks again later, never stopping by itself: an app that stays open must not stay off Your devices.
   */
  private ticketRefused(err: ApiError): void {
    this.refusal = err;
    const wait = backoffMs(this.refusals++, this.random(), REFUSED_MIN_MS, REFUSED_MAX_MS);
    this.note(`hub: the server refused the socket ticket (${err.status} ${err.code}); trying again in ${seconds(wait)} or when the app wakes`);
    this.deps.onRefused?.(err);
    this.retryIn(wait);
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
    const since = this.connectedAt;
    this.connectedAt = undefined;
    if (was) this.emitter.emit('close', { code, reason });
    if (this.stopped) return;
    if (code === CLOSE_REPLACED) return this.replacedBy(since);
    this.retry();
  }

  /** A newer socket of this device took this one's place (`since`: when this one said hello). */
  private replacedBy(since: number | undefined): void {
    if (since !== undefined && this.localNow() - since >= REPLACED_STABLE_MS) this.replaced = 0;
    const n = this.replaced++;
    if (this.deps.singleWindow?.()) {
      // one window: the newer socket was this app's own (one the server still held, a start that overlapped), so the
      // app would otherwise stay off Your devices while it is open; connect again, waiting longer each time in a row
      const wait = backoffMs(n + 1, this.random());
      this.note(`hub: the socket was replaced by a newer one of this device; connecting again in ${seconds(wait)}`);
      this.retryIn(wait);
      return;
    }
    // a browser: another tab of this device took the socket. This one waits until it is shown again, and while it is
    // shown asks for the socket back after a while (the other tab may be gone), waiting longer each time in a row
    this.parked = true;
    const wait = backoffMs(n, this.random(), PARK_MIN_MS, PARK_MAX_MS);
    this.note(`hub: another tab of this device took the socket; this one waits until it is shown again (or ${seconds(wait)} while shown)`);
    clearTimeout(this.parkTimer);
    this.parkTimer = setTimeout(() => {
      this.parkTimer = undefined;
      if (this.stopped || !this.parked || this.deps.visible?.() === false) return;
      this.note('hub: taking the socket back after a while (this page is shown)');
      this.unpark();
      this.attempt = 0;
      void this.connect();
    }, wait);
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
        this.connectedAt = this.localNow();
        this.attempt = 0;
        this.refusal = undefined;
        this.refusals = 0;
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
