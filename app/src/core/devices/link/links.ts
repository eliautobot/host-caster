// Your devices: this device's links. A player asks for a link to a serving device with open(): one link per pair,
// reused for every request, closed after 120 s without one. Direct first (WebRTC, 10 s to open), then the server
// relay when the server relays (hub ticket). The serving side answers offers and relay-hellos only while it shares
// (else bye 'not-sharing'); a new offer from a player replaces that player's older link (one per pair).
// Models (v2 FETCH, gateway.ts): a device that lets the others use its models accepts links too, also when it does not
// share music; open(device, 'models') takes a link whose HELLO says either, open(device) (music) one that shares.
import { ephemeralPair, relaySessionKey } from '../crypto';
import type { DeviceHub, OpenedSignal, SignalPayload } from '../types';
import type { DirectAttempt, DirectConnector } from './peer';
import { RelayTransport, newSid, relayTag, tagKey } from './relay';
import { Link, type FetchResponder, type LinkRole, type LinkStats, type Responder } from './session';
import type { Transport } from './transport';

export type LinkFailure = 'offline' | 'not_allowed' | 'not_sharing' | 'unreachable' | 'no_hub' | 'relay_off' | 'relay_limit';

/** what a link is opened for: songs (the other device must share its music) or its models (v2 FETCH) */
export type LinkPurpose = 'music' | 'models';

export class LinkError extends Error {
  override name = 'LinkError';
  constructor(
    readonly code: LinkFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface LinkManagerOptions {
  /** the hub emits signals already opened ('opened': account key, this pair, 120 s window, nonce once), in order */
  hub: DeviceHub;
  /** this device shares its music right now */
  sharing(): boolean;
  /** answers READ and ART on serving links (serve.ts) */
  respond: Responder;
  /** this device lets the account's other devices use the models that run on it right now (gateway.ts) */
  models?(): boolean;
  /** answers FETCH on serving links (gateway.ts) */
  fetchRespond?: FetchResponder;
  /**
   * `device` is an approved device of the account right now (the devices list this device holds). Links to any other
   * device close when the list changes (peersChanged, the hub's 'devices' event) and new ones are refused. Default:
   * every device the hub lets through.
   */
  approved?(device: string): boolean;
  /** WebRTC; undefined = links go through the relay only */
  direct?: DirectConnector;
  openTimeoutMs?: number;
  relayTimeoutMs?: number;
  idleMs?: number;
  /** a serving answer that waits this long for credit gives up (session.ts, default 3 min) */
  creditWaitMs?: number;
}

export interface LinkInfo extends LinkStats {
  sid: string;
}

const OPEN_TIMEOUT_MS = 10_000;
/** with no server relay to fall back on, a direct link gets longer (a phone waking up, a slow first ICE round) */
const OPEN_TIMEOUT_NO_RELAY_MS = 20_000;
const IDLE_MS = 120_000;
/** a serving link waits a little longer than the player's idle time (the player closes first) */
const SERVER_IDLE_EXTRA_MS = 30_000;
/** an existing link unused this long is pinged before a new song goes over it */
const CHECK_AFTER_MS = 20_000;

interface Attempt {
  peer: string;
  role: LinkRole;
  direct?: DirectAttempt;
  relay?: RelayTransport;
  /** relay: the serving device's epk */
  ack?: (epk: string) => void;
  /** fails a player's attempt from outside (presence, signal-failed, bye) */
  fail?: (err: LinkError) => void;
}

interface Entry {
  link: Link;
  sid: string;
  relay?: RelayTransport;
}

export class LinkManager {
  private players = new Map<string, Link>();
  private opening = new Map<string, Promise<Link>>();
  private entries = new Map<Link, Entry>();
  private attempts = new Map<string, Attempt>();
  private relays = new Map<string, RelayTransport>();
  private offs: (() => void)[] = [];
  private changeCbs = new Set<() => void>();
  private relayOnly = false;
  private started = false;

  constructor(private opts: LinkManagerOptions) {}

  private get hub(): DeviceHub {
    return this.opts.hub;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const hub = this.hub;
    this.offs = [
      hub.on('opened', (e) => this.onSignal(e)),
      hub.on('binary', (e) => this.onBinary(e.from, e.data)),
      hub.on('presence', (e) => this.onPresence(new Set(e.online))),
      hub.on('signal-failed', (e) => this.failPeer(e.to, e.reason === 'offline' ? new LinkError('offline', 'The device is offline') : new LinkError('not_allowed', 'The device may not connect'))),
      hub.on('relay-failed', (e) => this.relayFailed(e.to, e.reason)),
      hub.on('close', () => this.hubClosed()),
      hub.on('removed', () => this.closeAll('removed')),
      // the list changed (a device was removed or denied): links to devices that are not approved any more close
      hub.on('devices', () => this.peersChanged()),
    ];
  }

  stop(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.started = false;
    this.closeAll('stopped');
  }

  onChange(cb: () => void): () => void {
    this.changeCbs.add(cb);
    return () => this.changeCbs.delete(cb);
  }

  private changed() {
    for (const cb of this.changeCbs) cb();
  }

  // ------------------------------------------------------------------------------------------------ player side

  /**
   * An open link to `device` (made or reused) for `purpose`. Rejects with a LinkError: not_sharing when it does not
   * share its music (music) or neither shares nor lets this device use its models (models).
   */
  async open(device: string, purpose: LinkPurpose = 'music'): Promise<Link> {
    const cur = this.players.get(device);
    if (cur && !cur.closed) return fit(cur, purpose);
    let p = this.opening.get(device);
    if (!p) {
      p = this.connect(device).finally(() => this.opening.delete(device));
      this.opening.set(device, p);
    }
    return fit(await p, purpose);
  }

  /** Like open(), but a link unused for a while must answer a ping first (else a new one opens). */
  async ensure(device: string, purpose: LinkPurpose = 'music'): Promise<Link> {
    const cur = this.players.get(device);
    if (cur && !cur.closed && Date.now() - cur.stats().lastUsedAt > CHECK_AFTER_MS && !cur.active) {
      const alive = await cur.ping(4000).then(
        () => true,
        () => false,
      );
      if (!alive) cur.close('no-answer');
    }
    return this.open(device, purpose);
  }

  /** an open link to `device` exists (player side) */
  hasLink(device: string): boolean {
    const l = this.players.get(device);
    return Boolean(l && !l.closed);
  }

  private allowed(device: string): boolean {
    return this.opts.approved ? this.opts.approved(device) : true;
  }

  private async connect(device: string): Promise<Link> {
    const hub = this.hub;
    if (!hub.connected || !hub.me) throw new LinkError('no_hub', 'Not connected to your devices');
    if (!this.allowed(device)) throw new LinkError('not_allowed', 'The device is not one of your approved devices');
    if (!hub.online(device)) throw new LinkError('offline', 'The device is offline');
    let first: LinkError | undefined;
    if (this.opts.direct && !this.relayOnly) {
      try {
        return await this.connectDirect(device);
      } catch (err) {
        first = asLinkError(err);
        if (first.code !== 'unreachable') throw first;
      }
    }
    if (!hub.relay) throw first ?? new LinkError('unreachable', 'No direct connection and the server does not relay');
    return this.connectRelay(device);
  }

  private async connectDirect(device: string): Promise<Link> {
    const hub = this.hub;
    const sid = newSid();
    const timeoutMs = this.opts.openTimeoutMs ?? (hub.relay ? OPEN_TIMEOUT_MS : OPEN_TIMEOUT_NO_RELAY_MS);
    let fail!: (e: LinkError) => void;
    const failed = new Promise<never>((_, reject) => (fail = reject));
    failed.catch(() => undefined);
    const attempt = this.opts.direct!({ sid, initiator: true, iceServers: hub.iceServers, send: (p) => hub.signal(device, p), timeoutMs });
    this.attempts.set(sid, { peer: device, role: 'player', direct: attempt, fail });
    let transport: Transport | undefined;
    try {
      transport = await Promise.race([attempt.opened, failed]);
      return await this.ready(device, this.track(device, 'player', transport, sid), failed, timeoutMs);
    } catch (err) {
      const e = asLinkError(err);
      this.attempts.delete(sid);
      attempt.close(e.code);
      transport?.close(e.code);
      // they said no, or are gone: nothing to tell them
      if (e.code === 'unreachable') void hub.signal(device, { kind: 'bye', sid, reason: 'failed' });
      throw e;
    }
  }

  private async connectRelay(device: string): Promise<Link> {
    const hub = this.hub;
    const sid = newSid();
    const timeoutMs = this.opts.relayTimeoutMs ?? OPEN_TIMEOUT_MS;
    const [mine, tag] = await Promise.all([ephemeralPair(), relayTag(sid)]);
    let giveAck!: (epk: string) => void;
    let fail!: (e: LinkError) => void;
    const ack = new Promise<string>((resolve, reject) => {
      giveAck = resolve;
      fail = reject;
    });
    const failed = ack.then(() => new Promise<never>(() => undefined));
    failed.catch(() => undefined);
    const key = ack.then((theirs) => relaySessionKey(mine.privateKey, theirs, sid));
    key.catch(() => undefined);
    // the transport exists before the ack: frames that come with it wait for the key, in order
    const transport = new RelayTransport(hub, device, sid, tag, key, true);
    this.relays.set(relayKey(transport), transport);
    this.attempts.set(sid, { peer: device, role: 'player', relay: transport, ack: giveAck, fail });
    const timer = setTimeout(() => fail(new LinkError('unreachable', 'The device did not answer through the server')), timeoutMs);
    try {
      const link = this.track(device, 'player', transport, sid, transport);
      if (!(await hub.signal(device, { kind: 'relay-hello', sid, epk: mine.epk }))) throw new LinkError('no_hub', 'Not connected to your devices');
      return await this.ready(device, link, failed, timeoutMs);
    } catch (err) {
      const e = asLinkError(err);
      this.attempts.delete(sid);
      transport.close(e.code);
      if (e.code === 'unreachable') void hub.signal(device, { kind: 'bye', sid, reason: 'failed' });
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** waits for the serving device's HELLO; the link becomes this pair's link */
  private async ready(device: string, link: Link, failed: Promise<never>, timeoutMs: number): Promise<Link> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new LinkError('unreachable', 'The device did not answer')), timeoutMs)));
    try {
      const hello = await Promise.race([link.ready, failed, late]).catch((err: unknown) => {
        throw err instanceof LinkError ? err : new LinkError(link.closeReason === 'not-sharing' ? 'not_sharing' : 'unreachable', 'The connection closed');
      });
      // the device shares its music, or lets this device use its models (it said so: an older one only the first)
      if (!hello.serves && !hello.models) throw new LinkError('not_sharing', 'The device does not share its music');
    } catch (err) {
      link.close(asLinkError(err).code);
      throw err;
    } finally {
      clearTimeout(timer);
    }
    const old = this.players.get(device);
    if (old && old !== link) old.close('replaced');
    this.players.set(device, link);
    this.changed();
    return link;
  }

  // ------------------------------------------------------------------------------------------------ signals

  private onSignal({ from, payload: p }: OpenedSignal) {
    const attempt = this.attempts.get(p.sid);
    if (attempt && attempt.peer !== from) return; // a sid of another pair
    switch (p.kind) {
      case 'offer':
        return this.acceptOffer(from, p);
      case 'relay-hello':
        return void this.acceptRelay(from, p).catch(() => undefined);
      case 'relay-ack':
        return attempt?.ack?.(p.epk);
      case 'answer':
      case 'ice':
        return attempt?.direct?.signal(p);
      case 'bye': {
        const err =
          p.reason === 'not-sharing'
            ? new LinkError('not_sharing', 'The device does not share its music')
            : new LinkError('unreachable', p.reason === 'busy' ? 'The device is busy' : 'The device closed the connection');
        attempt?.fail?.(err);
        attempt?.direct?.signal(p);
        for (const [link, entry] of this.entries) if (entry.sid === p.sid && link.peer === from) link.close(p.reason === 'not-sharing' ? 'not-sharing' : 'bye');
        return;
      }
    }
  }

  private onBinary(from: string, data: Uint8Array) {
    if (data.length < 8) return;
    this.relays.get(`${from}|${tagKey(data)}`)?.receive(data);
  }

  // ------------------------------------------------------------------------------------------------ serving side

  private refuse(to: string, sid: string, reason: 'not-sharing' | 'failed' | 'busy') {
    void this.hub.signal(to, { kind: 'bye', sid, reason });
  }

  /** a player's older links and tries end when it starts a new one (one per pair) */
  private dropServing(from: string, keepSid: string) {
    for (const [link, entry] of this.entries) if (link.role === 'server' && link.peer === from && entry.sid !== keepSid) link.close('replaced');
    for (const [sid, a] of this.attempts) {
      if (a.role !== 'server' || a.peer !== from || sid === keepSid) continue;
      this.attempts.delete(sid);
      a.direct?.close('replaced');
      a.relay?.close('replaced');
    }
  }

  /** this device answers links: it shares its music or its models */
  private accepting(): boolean {
    return this.opts.sharing() || Boolean(this.opts.models?.());
  }

  private acceptOffer(from: string, p: Extract<SignalPayload, { kind: 'offer' }>) {
    if (!this.allowed(from)) return this.refuse(from, p.sid, 'failed');
    if (!this.accepting()) return this.refuse(from, p.sid, 'not-sharing');
    if (!this.opts.direct) return this.refuse(from, p.sid, 'failed');
    if (this.attempts.has(p.sid)) return;
    this.dropServing(from, p.sid);
    const hub = this.hub;
    const attempt = this.opts.direct({
      sid: p.sid,
      initiator: false,
      offer: p.sdp,
      iceServers: hub.iceServers,
      send: (x) => hub.signal(from, x),
      timeoutMs: (this.opts.openTimeoutMs ?? OPEN_TIMEOUT_MS) + 5000,
    });
    this.attempts.set(p.sid, { peer: from, role: 'server', direct: attempt });
    attempt.opened.then(
      (t) => {
        if (this.attempts.get(p.sid)?.direct !== attempt) return t.close('replaced');
        this.track(from, 'server', t, p.sid);
        this.changed();
      },
      () => this.attempts.get(p.sid)?.direct === attempt && this.attempts.delete(p.sid),
    );
  }

  private async acceptRelay(from: string, p: Extract<SignalPayload, { kind: 'relay-hello' }>) {
    if (!this.allowed(from)) return this.refuse(from, p.sid, 'failed');
    if (!this.accepting()) return this.refuse(from, p.sid, 'not-sharing');
    if (!this.hub.relay) return this.refuse(from, p.sid, 'failed');
    if (this.attempts.has(p.sid)) return;
    this.dropServing(from, p.sid);
    const [mine, tag] = await Promise.all([ephemeralPair(), relayTag(p.sid)]);
    const key = relaySessionKey(mine.privateKey, p.epk, p.sid);
    const transport = new RelayTransport(this.hub, from, p.sid, tag, key, false);
    this.relays.set(relayKey(transport), transport);
    this.attempts.set(p.sid, { peer: from, role: 'server', relay: transport });
    this.track(from, 'server', transport, p.sid, transport);
    try {
      await key;
    } catch {
      transport.close('relay-key');
      return this.refuse(from, p.sid, 'failed');
    }
    if (!(await this.hub.signal(from, { kind: 'relay-ack', sid: p.sid, epk: mine.epk }))) transport.close('hub-closed');
    this.changed();
  }

  // ------------------------------------------------------------------------------------------------ links

  private track(peer: string, role: LinkRole, transport: Transport, sid: string, relay?: RelayTransport): Link {
    const idle = this.opts.idleMs ?? IDLE_MS;
    const link = new Link({
      me: this.hub.me ?? '',
      peer,
      role,
      transport,
      serves: role === 'server' && this.opts.sharing(),
      models: role === 'server' && Boolean(this.opts.models?.()),
      respond: role === 'server' ? this.opts.respond : undefined,
      fetch: role === 'server' ? this.opts.fetchRespond : undefined,
      idleMs: role === 'player' ? idle : idle + SERVER_IDLE_EXTRA_MS,
      helloTimeoutMs: (this.opts.openTimeoutMs ?? OPEN_TIMEOUT_MS) + 5000,
      creditWaitMs: this.opts.creditWaitMs,
    });
    this.entries.set(link, { link, sid, relay });
    link.onClose((reason) => {
      this.entries.delete(link);
      this.attempts.delete(sid);
      if (relay && this.relays.get(relayKey(relay)) === relay) this.relays.delete(relayKey(relay));
      if (this.players.get(peer) === link) this.players.delete(peer);
      // our own decision (idle, replaced, a switch): say so, so the other side lets go at once
      if (LOCAL_REASONS.has(reason) && this.hub.connected) void this.hub.signal(peer, { kind: 'bye', sid, reason: 'closed' });
      this.changed();
    });
    return link;
  }

  /** every link (debug, state) */
  stats(): LinkInfo[] {
    return [...this.entries.values()].filter((e) => !e.link.closed).map((e) => ({ ...e.link.stats(), sid: e.sid }));
  }

  /** debug: every new link goes through the relay (true), or tries direct first again (false) */
  forceRelay(on: boolean): void {
    this.relayOnly = on;
    for (const [device, link] of this.players) if (link.kind === (on ? 'direct' : 'relay')) {
      link.close('switch');
      this.players.delete(device);
    }
  }

  get relayForced(): boolean {
    return this.relayOnly;
  }

  /**
   * Sharing (music or models) changed: with neither on, serving links close (players see not_sharing on their next
   * request); else they say the new switches again (a v2 player takes them; requests check them anyway).
   */
  sharingChanged(): void {
    const serving = [...this.entries.keys()].filter((l) => l.role === 'server');
    if (!this.accepting()) {
      for (const link of serving) link.close('not-sharing');
      return;
    }
    const flags = { serves: this.opts.sharing(), models: Boolean(this.opts.models?.()) };
    for (const link of serving) link.announce(flags);
  }

  /**
   * The account's device list changed: every link and try (player and serving side) whose other device is not an
   * approved device any more closes at once. A removed device keeps no direct link, also when it never got (or did
   * not obey) its own 'removed' message.
   */
  peersChanged(): void {
    if (!this.opts.approved) return;
    let any = false;
    for (const [sid, a] of [...this.attempts]) {
      if (this.allowed(a.peer)) continue;
      any = true;
      this.attempts.delete(sid);
      a.fail?.(new LinkError('not_allowed', 'The device is not one of your approved devices'));
      a.direct?.close('not-approved');
      a.relay?.close('not-approved');
    }
    for (const link of [...this.entries.keys()]) {
      if (link.closed || this.allowed(link.peer)) continue;
      any = true;
      link.close('not-approved');
    }
    if (any) this.changed();
  }

  closeAll(reason = 'closed'): void {
    for (const a of this.attempts.values()) {
      a.fail?.(new LinkError('unreachable', 'Closed'));
      a.direct?.close(reason);
      a.relay?.close(reason);
    }
    this.attempts.clear();
    for (const link of [...this.entries.keys()]) link.close(reason);
    this.players.clear();
    this.changed();
  }

  private failPeer(device: string, err: LinkError) {
    for (const a of this.attempts.values()) if (a.peer === device) a.fail?.(err);
  }

  private onPresence(online: Set<string>) {
    // a direct link does not need the hub and may outlive a hub blip; tries and relayed links do
    for (const a of this.attempts.values()) if (!online.has(a.peer)) a.fail?.(new LinkError('offline', 'The device is offline'));
    for (const t of this.relays.values()) if (!online.has(t.peer)) t.close('offline');
  }

  /** reason: 'off' | 'limit' | 'offline' | 'not_allowed' (and whatever a newer server sends) */
  private relayFailed(device: string, reason: string) {
    const err =
      reason === 'off'
        ? new LinkError('relay_off', 'The server does not relay')
        : reason === 'limit'
          ? new LinkError('relay_limit', "Today's relay limit is used up")
          : reason === 'not_allowed'
            ? new LinkError('not_allowed', 'The device may not connect')
            : new LinkError('offline', 'The device is offline');
    for (const a of this.attempts.values()) if (a.peer === device && a.relay) a.fail?.(err);
    for (const t of this.relays.values()) if (t.peer === device) t.close(`relay-${reason}`);
  }

  private hubClosed() {
    for (const a of this.attempts.values()) a.fail?.(new LinkError('no_hub', 'Not connected to your devices'));
    for (const t of [...this.relays.values()]) t.close('hub-closed');
  }
}

const relayKey = (t: RelayTransport) => `${t.peer}|${tagKey(t.tag)}`;

/** closes decided here (the other side is told with a bye) */
const LOCAL_REASONS = new Set(['idle', 'replaced', 'switch', 'closed', 'not-sharing', 'stopped', 'no-answer']);

/** `link` fits `purpose` now (its HELLO, kept up to date by a v2 peer), else a LinkError */
function fit(link: Link, purpose: LinkPurpose): Link {
  const h = link.hello;
  if (purpose === 'music' && h && !h.serves) throw new LinkError('not_sharing', 'The device does not share its music');
  return link;
}

export function asLinkError(err: unknown): LinkError {
  if (err instanceof LinkError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === 'not-sharing') return new LinkError('not_sharing', 'The device does not share its music');
  if (msg === 'signal-failed') return new LinkError('no_hub', 'Not connected to your devices');
  return new LinkError('unreachable', msg || 'No connection');
}
