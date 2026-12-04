// Your devices: one link between a player device and a serving device, over a Transport (peer.ts or relay.ts).
// Requests are multiplexed by id. Each READ/ART has its own credit: the sender never sends more than the request's
// window plus what the receiver granted with CREDIT (it grants as its consumer reads), and it also waits while the
// transport holds more than BUFFER_HIGH (until BUFFER_LOW).
// FETCH (v2): the requester sends FETCH then its body as BODY frames (behind the transport's buffer, no credit: the
// serving side takes at most MAX_FETCH_BODY and refuses more at once); the serving side collects the body and hands
// the whole request to its fetch responder (gateway.ts), whose answer is RESP + DATA + END within credit like a song.
import {
  BUFFER_HIGH,
  DEFAULT_WINDOW,
  FEATURES,
  MAX_FETCH_BODY,
  PROTOCOL_VERSION,
  ProtocolError,
  clampWindow,
  decodeFrame,
  encodeData,
  encodeFrame,
  type ArtBody,
  type FetchBody,
  type Frame,
  type HeadBody,
  type HelloBody,
  type LinkErrorCode,
  type ReadBody,
  type RespBody,
} from './protocol';
import type { Transport, TransportKind } from './transport';

export type LinkRole = 'player' | 'server';

export interface ReadHandlers {
  head(head: HeadBody): void;
  data(bytes: Uint8Array): void;
  end(): void;
  /** `code`: an ERROR code from the serving device, or 'link_lost' */
  error(code: string, message: string): void;
}

/** A FETCH's answer as it arrives (requester side). */
export interface FetchHandlers {
  resp(head: RespBody): void;
  data(bytes: Uint8Array): void;
  end(): void;
  /** `code`: an ERROR code from the serving device, or 'link_lost' */
  error(code: string, message: string): void;
}

export interface ReadHandle {
  readonly req: number;
  /** the consumer used `bytes`: credit for the sender */
  consumed(bytes: number): void;
  /** stops the request (nothing more reaches the handlers) */
  cancel(): void;
}

/** One answer being sent (serving side). write() calls of one answer must not overlap. */
export interface Outgoing {
  readonly req: number;
  /** aborted when the player cancels or the link closes */
  readonly signal: AbortSignal;
  head(head: HeadBody): void;
  /** FETCH: the model's status and headers (before any DATA) */
  respond(head: RespBody): void;
  /** sends `bytes` as DATA within the credit and the transport's buffer; resolves when all of it went out */
  write(bytes: Uint8Array): Promise<void>;
  /** waits for credit; resolves with how many bytes may go now (one chunk at most) */
  ready(): Promise<number>;
  end(): void;
  error(code: LinkErrorCode, message: string): void;
}

/** Serving side: answers READ and ART (serve.ts). */
export type Responder = (request: { kind: 'read'; body: ReadBody } | { kind: 'art'; body: ArtBody }, out: Outgoing, link: Link) => void;

/** Serving side: answers FETCH with its whole request body (gateway.ts). */
export type FetchResponder = (request: FetchBody, body: Uint8Array, out: Outgoing, link: Link) => void;

export interface LinkOptions {
  /** this device */
  me: string;
  /** the other device */
  peer: string;
  role: LinkRole;
  transport: Transport;
  /** this device shares its music (HELLO) */
  serves: boolean;
  /** this device answers FETCH for its models (HELLO) */
  models?: boolean;
  respond?: Responder;
  /** answers FETCH (serving side); without it a FETCH gets ERROR not_supported */
  fetch?: FetchResponder;
  /** closes after this long without a request (0 = never) */
  idleMs?: number;
  /**
   * A link that carried a song (READ, either side) stays open at least this long after that song's last request, so
   * the next songs of the queue come over it instead of a new link (default 0: only idleMs counts).
   */
  songIdleMs?: number;
  /** the other side's HELLO must come within this long */
  helloTimeoutMs?: number;
  /**
   * Serving side: an answer that waits this long for credit (the player stopped reading and never cancelled: its page,
   * service worker or app died) ends with ERROR read_failed, so a stuck player cannot hold a stream slot for ever.
   * Default 3 min; 0 = never.
   */
  creditWaitMs?: number;
}

export interface LinkStats {
  device: string;
  role: LinkRole;
  transport: TransportKind;
  bytesIn: number;
  bytesOut: number;
  /** requests in flight */
  active: number;
  /** requests answered or made since the link opened */
  requests: number;
  openedAt: number;
  lastUsedAt: number;
}

/** The request stopped because it was cancelled or the link closed. */
export class LinkAbort extends Error {
  override name = 'AbortError';
}

const PING_TIMEOUT_MS = 5000;
export const CREDIT_WAIT_MS = 180_000;

interface PendingRead {
  handlers: Partial<Pick<ReadHandlers, 'head'>> & Partial<Pick<FetchHandlers, 'resp'>> & Pick<ReadHandlers, 'data' | 'end' | 'error'>;
  received: number;
  granted: number;
  ungranted: number;
  step: number;
  /** a READ (keeps the link longer, see songIdleMs) */
  song: boolean;
}

class Answer implements Outgoing {
  credit: number;
  private ctrl = new AbortController();
  private wake?: () => void;
  done = false;
  /** answers a READ (keeps the link longer, see songIdleMs) */
  song = false;

  constructor(
    readonly req: number,
    window: number,
    private link: Link,
  ) {
    this.credit = window;
  }

  get signal(): AbortSignal {
    return this.ctrl.signal;
  }

  abort() {
    this.done = true;
    this.ctrl.abort(new LinkAbort('Cancelled'));
    this.poke();
  }

  addCredit(n: number) {
    this.credit += n;
    this.poke();
  }

  private poke() {
    const fn = this.wake;
    this.wake = undefined;
    fn?.();
  }

  private check() {
    if (this.ctrl.signal.aborted || this.done) throw new LinkAbort('Cancelled');
  }

  head(head: HeadBody): void {
    if (this.done) return;
    this.link.sendFrame({ type: 'head', req: this.req, body: head });
  }

  respond(head: RespBody): void {
    if (this.done) return;
    this.link.sendFrame({ type: 'resp', req: this.req, body: head });
  }

  async ready(): Promise<number> {
    let since: number | undefined;
    for (;;) {
      this.check();
      if (this.credit > 0) return Math.min(this.credit, this.link.chunkSize);
      const limit = this.link.creditWaitMs;
      if (!(limit > 0)) {
        await new Promise<void>((r) => (this.wake = r));
        continue;
      }
      since ??= Date.now();
      const left = limit - (Date.now() - since);
      if (left <= 0) {
        this.stuck();
        continue; // check() throws
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((r) => {
        this.wake = r;
        timer = setTimeout(r, left);
      });
      clearTimeout(timer);
    }
  }

  /** no credit for too long: the player is told (ERROR) and whatever sends this answer stops */
  private stuck() {
    this.error('read_failed', 'The player stopped reading this song');
    this.ctrl.abort(new LinkAbort('No credit'));
  }

  async write(bytes: Uint8Array): Promise<void> {
    let at = 0;
    while (at < bytes.length) {
      await this.ready();
      await this.link.room();
      this.check();
      // credit can only have grown while waiting for room: take what is allowed now
      const n = Math.min(this.credit, this.link.chunkSize, bytes.length - at);
      if (n <= 0) continue;
      this.link.sendData(this.req, bytes.subarray(at, at + n));
      this.credit -= n;
      at += n;
    }
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    this.link.sendFrame({ type: 'end', req: this.req });
    this.link.finishAnswer(this.req);
  }

  error(code: LinkErrorCode, message: string): void {
    if (this.done) return;
    this.done = true;
    this.link.sendFrame({ type: 'error', req: this.req, body: { code, message } });
    this.link.finishAnswer(this.req);
  }
}

export class Link {
  readonly peer: string;
  readonly role: LinkRole;
  readonly transport: Transport;
  /** the other side's HELLO */
  hello?: HelloBody;
  closed = false;
  closeReason?: string;
  /** resolves with the other side's HELLO; rejects when the link closes first */
  readonly ready: Promise<HelloBody>;
  private resolveReady!: (h: HelloBody) => void;
  private rejectReady!: (e: Error) => void;
  private nextReq = 1;
  private nextPing = 1;
  private reads = new Map<number, PendingRead>();
  private answers = new Map<number, Answer>();
  /** FETCH bodies being received (serving side) */
  private bodies = new Map<number, { request: FetchBody; parts: Uint8Array[]; got: number }>();
  private pings = new Map<number, () => void>();
  private closeCbs: ((reason: string) => void)[] = [];
  private idleTimer?: ReturnType<typeof setTimeout>;
  private helloTimer?: ReturnType<typeof setTimeout>;
  private bytesIn = 0;
  private bytesOut = 0;
  private requests = 0;
  private readonly openedAt = Date.now();
  private lastUsedAt = Date.now();
  /** the last time a song request (READ) ended on this link (0 = never) */
  private lastSongAt = 0;

  constructor(private opts: LinkOptions) {
    this.peer = opts.peer;
    this.role = opts.role;
    this.transport = opts.transport;
    this.ready = new Promise<HelloBody>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => undefined);
    this.transport.onmessage = (bytes) => this.receive(bytes);
    this.transport.onclose = (reason) => this.shut(reason, false);
    if (this.transport.closed) {
      this.shut('closed', false);
      return;
    }
    this.sendFrame({ type: 'hello', req: 0, body: this.helloBody() });
    const helloMs = opts.helloTimeoutMs ?? 10_000;
    if (helloMs > 0) this.helloTimer = setTimeout(() => !this.hello && this.close('hello-timeout'), helloMs);
    this.armIdle();
  }

  get chunkSize(): number {
    return this.transport.chunkSize;
  }

  private helloBody(): HelloBody {
    const body: HelloBody = { v: PROTOCOL_VERSION, device: this.opts.me, serves: this.opts.serves, features: [...FEATURES] };
    if (this.role === 'server') body.models = Boolean(this.opts.models);
    return body;
  }

  /**
   * The serving side's switches changed (music sharing, models): says so again with a new HELLO. A v2 peer takes the
   * new flags; an older one ignores a second HELLO (its next request gets the ERROR it would get anyway).
   */
  announce(flags: { serves: boolean; models: boolean }): void {
    if (this.opts.serves === flags.serves && Boolean(this.opts.models) === flags.models) return;
    this.opts = { ...this.opts, serves: flags.serves, models: flags.models };
    this.sendFrame({ type: 'hello', req: 0, body: this.helloBody() });
  }

  /** The other device takes FETCH (v2 with the feature). */
  get canFetch(): boolean {
    return Boolean(this.hello && this.hello.v >= 2 && this.hello.features?.includes('fetch'));
  }

  /** @internal see LinkOptions.creditWaitMs */
  get creditWaitMs(): number {
    return this.opts.creditWaitMs ?? CREDIT_WAIT_MS;
  }

  get kind(): TransportKind {
    return this.transport.kind;
  }

  /** requests in flight (both directions) */
  get active(): number {
    return this.reads.size + this.answers.size;
  }

  onClose(cb: (reason: string) => void): () => void {
    if (this.closed) {
      cb(this.closeReason ?? 'closed');
      return () => undefined;
    }
    this.closeCbs.push(cb);
    return () => (this.closeCbs = this.closeCbs.filter((c) => c !== cb));
  }

  stats(): LinkStats {
    return {
      device: this.peer,
      role: this.role,
      transport: this.transport.kind,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      active: this.active,
      requests: this.requests,
      openedAt: this.openedAt,
      lastUsedAt: this.lastUsedAt,
    };
  }

  // ---------------------------------------------------------------------------------------------- player side

  /** Asks for bytes of a song. */
  read(body: Omit<ReadBody, 'window'> & { window?: number }, handlers: ReadHandlers): ReadHandle {
    const window = clampWindow(body.window ?? DEFAULT_WINDOW);
    return this.request(window, handlers, (req) => ({ type: 'read', req, body: { ...body, window } }), true);
  }

  /** Asks for a cover thumbnail (HEAD, DATA, END). */
  art(art: string, handlers: ReadHandlers, window = DEFAULT_WINDOW): ReadHandle {
    const w = clampWindow(window);
    return this.request(w, handlers, (req) => ({ type: 'art', req, body: { art, window: w } }));
  }

  /**
   * Asks the serving device to call one of its models (FETCH, then the body as BODY frames). The answer comes as
   * resp, data (call consumed() as it is used), end, or error. Only for a peer that can (`canFetch`): an older peer
   * would close the link on the unknown frame, so this answers not_supported itself.
   */
  fetch(body: Omit<FetchBody, 'window' | 'size'> & { window?: number }, payload: Uint8Array | undefined, handlers: FetchHandlers): ReadHandle {
    const window = clampWindow(body.window ?? DEFAULT_WINDOW);
    if (!this.closed && !this.canFetch) {
      queueMicrotask(() => handlers.error('not_supported', 'The other device needs a newer Host-Caster'));
      return { req: 0, consumed: () => undefined, cancel: () => undefined };
    }
    const bytes = payload ?? new Uint8Array(0);
    const handle = this.request(window, handlers, (req) => ({ type: 'fetch', req, body: { ...body, size: bytes.length, window } }));
    if (bytes.length && !this.closed) void this.sendBody(handle.req, bytes);
    return handle;
  }

  /** the FETCH body, chunk by chunk behind the transport's buffer; stops when the request ends early */
  private async sendBody(req: number, bytes: Uint8Array): Promise<void> {
    const pending = this.reads.get(req);
    let at = 0;
    try {
      while (at < bytes.length) {
        await this.room();
        if (this.reads.get(req) !== pending || this.closed) return;
        const n = Math.min(this.chunkSize, bytes.length - at);
        this.sendFrame({ type: 'body', req, data: bytes.subarray(at, at + n) });
        at += n;
      }
    } catch {
      // the link closed: the request's error handler says so
    }
  }

  /** Round trip time in ms; rejects after `timeoutMs` or when the link closes. */
  ping(timeoutMs = PING_TIMEOUT_MS): Promise<number> {
    if (this.closed) return Promise.reject(new Error('Link closed'));
    const id = this.nextPing++;
    const t0 = Date.now();
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pings.delete(id);
        reject(new Error('No answer'));
      }, timeoutMs);
      this.pings.set(id, () => {
        clearTimeout(timer);
        this.pings.delete(id);
        if (this.closed) reject(new Error('Link closed'));
        else resolve(Date.now() - t0);
      });
      this.sendFrame({ type: 'ping', req: id });
    });
  }

  private request(window: number, handlers: PendingRead['handlers'], frame: (req: number) => Frame, song = false): ReadHandle {
    const req = this.nextReq;
    this.nextReq = this.nextReq >= 0xffff_fff0 ? 1 : this.nextReq + 1;
    const link = this;
    if (this.closed) {
      queueMicrotask(() => handlers.error('link_lost', 'The connection closed'));
      return { req, consumed: () => undefined, cancel: () => undefined };
    }
    const pending: PendingRead = { handlers, received: 0, granted: window, ungranted: 0, step: Math.max(1, Math.min(256 * 1024, Math.floor(window / 4))), song };
    this.reads.set(req, pending);
    this.requests++;
    this.touch();
    this.sendFrame(frame(req));
    return {
      req,
      consumed(bytes: number) {
        if (link.reads.get(req) !== pending || !(bytes > 0)) return;
        pending.ungranted += bytes;
        if (pending.ungranted >= pending.step) {
          const n = pending.ungranted;
          pending.ungranted = 0;
          pending.granted += n;
          link.sendFrame({ type: 'credit', req, bytes: n });
        }
      },
      cancel() {
        if (link.reads.get(req) !== pending) return;
        link.reads.delete(req);
        if (!link.closed) link.sendFrame({ type: 'cancel', req });
        link.finished(pending.song);
      },
    };
  }

  // ---------------------------------------------------------------------------------------------- frames

  /** @internal */
  sendFrame(f: Frame): void {
    if (this.closed || this.transport.closed) return;
    const bytes = encodeFrame(f);
    this.bytesOut += bytes.length;
    try {
      this.transport.send(bytes);
    } catch {
      this.shut('send-failed', true);
    }
  }

  /** @internal */
  sendData(req: number, bytes: Uint8Array): void {
    if (this.closed || this.transport.closed) throw new LinkAbort('Link closed');
    const frame = encodeData(req, bytes);
    this.bytesOut += frame.length;
    try {
      this.transport.send(frame);
    } catch {
      this.shut('send-failed', true);
      throw new LinkAbort('Link closed');
    }
  }

  /** @internal resolves when the transport has room (below BUFFER_HIGH) */
  async room(): Promise<void> {
    while (!this.closed && this.transport.bufferedAmount > BUFFER_HIGH) await this.transport.whenLow();
    if (this.closed) throw new LinkAbort('Link closed');
  }

  /** @internal */
  finishAnswer(req: number): void {
    const a = this.answers.get(req);
    this.answers.delete(req);
    this.bodies.delete(req);
    this.finished(a?.song);
  }

  private receive(bytes: Uint8Array) {
    if (this.closed) return;
    this.bytesIn += bytes.length;
    let f: Frame;
    try {
      f = decodeFrame(bytes);
    } catch (err) {
      this.close(err instanceof ProtocolError ? 'protocol' : 'bad-frame');
      return;
    }
    switch (f.type) {
      case 'hello':
        return this.onHello(f.body);
      case 'ping':
        return this.sendFrame({ type: 'pong', req: f.req });
      case 'pong':
        return this.pings.get(f.req)?.();
      case 'read':
      case 'art':
        return this.onRequest(f);
      case 'fetch':
        return this.onFetch(f.req, f.body);
      case 'body':
        return this.onBody(f.req, f.data);
      case 'resp':
        return this.reads.get(f.req)?.handlers.resp?.(f.body);
      case 'credit':
        return this.answers.get(f.req)?.addCredit(f.bytes);
      case 'cancel': {
        const a = this.answers.get(f.req);
        if (!a) return;
        this.answers.delete(f.req);
        this.bodies.delete(f.req);
        a.abort();
        return this.finished(a.song);
      }
      case 'head':
        return this.reads.get(f.req)?.handlers.head?.(f.body);
      case 'data': {
        const p = this.reads.get(f.req);
        if (!p) return; // cancelled: frames in flight
        p.received += f.data.length;
        if (p.received > p.granted) return this.close('protocol'); // more than the credit allows
        return p.handlers.data(f.data);
      }
      case 'end': {
        const p = this.reads.get(f.req);
        if (!p) return;
        this.reads.delete(f.req);
        this.finished(p.song);
        return p.handlers.end();
      }
      case 'error': {
        const p = this.reads.get(f.req);
        if (!p) return;
        this.reads.delete(f.req);
        this.finished(p.song);
        return p.handlers.error(f.body.code, f.body.message);
      }
    }
  }

  private onHello(h: HelloBody) {
    if (h.device !== this.peer) return this.close('wrong-device');
    if (this.hello) {
      // a later HELLO (v2): the other side's switches changed
      this.hello = { ...this.hello, serves: h.serves, ...(h.models !== undefined ? { models: h.models } : {}), ...(h.features ? { features: h.features } : {}) };
      return;
    }
    this.hello = h;
    clearTimeout(this.helloTimer);
    this.resolveReady(h);
  }

  private onRequest(f: Extract<Frame, { type: 'read' | 'art' }>) {
    if (this.answers.has(f.req)) return this.close('protocol');
    const window = clampWindow(f.body.window);
    const answer = new Answer(f.req, window, this);
    this.answers.set(f.req, answer);
    this.requests++;
    this.touch();
    answer.song = f.type === 'read';
    const respond = this.role === 'server' ? this.opts.respond : undefined;
    if (!respond) return answer.error('not_sharing', 'This device does not share its music');
    try {
      respond(f.type === 'read' ? { kind: 'read', body: f.body } : { kind: 'art', body: f.body }, answer, this);
    } catch (err) {
      answer.error('read_failed', err instanceof Error ? err.message : String(err));
    }
  }

  private onFetch(req: number, body: FetchBody) {
    if (this.answers.has(req)) return this.close('protocol');
    const answer = new Answer(req, clampWindow(body.window), this);
    this.answers.set(req, answer);
    this.requests++;
    this.touch();
    const respond = this.role === 'server' ? this.opts.fetch : undefined;
    if (!respond) return answer.error('not_supported', 'This device does not answer model requests');
    // refused at once: the BODY frames already on their way find no request and are dropped
    if (body.size > MAX_FETCH_BODY) return answer.error('too_large', 'That request is too large');
    if (body.size === 0) return this.runFetch(answer, body, new Uint8Array(0));
    this.bodies.set(req, { request: body, parts: [], got: 0 });
  }

  private onBody(req: number, data: Uint8Array) {
    const b = this.bodies.get(req);
    if (!b) return; // refused or cancelled: frames in flight
    b.got += data.length;
    if (b.got > b.request.size) return this.close('protocol');
    // the frame is a view into a transport buffer: keep a copy
    b.parts.push(data.slice());
    if (b.got < b.request.size) return;
    this.bodies.delete(req);
    const answer = this.answers.get(req);
    if (!answer) return;
    const all = new Uint8Array(b.got);
    let at = 0;
    for (const part of b.parts) {
      all.set(part, at);
      at += part.length;
    }
    this.runFetch(answer, b.request, all);
  }

  private runFetch(answer: Answer, request: FetchBody, body: Uint8Array) {
    try {
      this.opts.fetch!(request, body, answer, this);
    } catch (err) {
      answer.error('read_failed', err instanceof Error ? err.message : String(err));
    }
  }

  // ---------------------------------------------------------------------------------------------- idle, close

  private touch() {
    this.lastUsedAt = Date.now();
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private finished(song = false) {
    this.lastUsedAt = Date.now();
    if (song) this.lastSongAt = this.lastUsedAt;
    this.armIdle();
  }

  /** closes after idleMs without a request, but not before songIdleMs after the last song request */
  private armIdle() {
    const ms = this.opts.idleMs ?? 0;
    if (!(ms > 0) || this.closed || this.active) return;
    clearTimeout(this.idleTimer);
    const songMs = this.opts.songIdleMs ?? 0;
    const wait = this.lastSongAt && songMs > ms ? Math.max(ms, this.lastSongAt + songMs - Date.now()) : ms;
    this.idleTimer = setTimeout(() => !this.active && this.close('idle'), wait);
  }

  close(reason = 'closed'): void {
    this.shut(reason, true);
  }

  private shut(reason: string, closeTransport: boolean) {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    clearTimeout(this.idleTimer);
    clearTimeout(this.helloTimer);
    if (closeTransport) this.transport.close(reason);
    const reads = [...this.reads.values()];
    this.reads.clear();
    const answers = [...this.answers.values()];
    this.answers.clear();
    this.bodies.clear();
    for (const a of answers) a.abort();
    for (const p of this.pings.values()) p();
    this.pings.clear();
    this.rejectReady(new Error(`Link closed (${reason})`));
    for (const p of reads) p.handlers.error('link_lost', 'The connection was lost');
    const cbs = this.closeCbs;
    this.closeCbs = [];
    for (const cb of cbs) cb(reason);
  }
}
