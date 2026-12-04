// Your devices: this device's links. A player asks for a link to a serving device with open(): one link per pair,
// reused for every request, closed after 120 s without one (10 min after a song, so the queue's next songs use it).
// Direct first (WebRTC, 10 s to open); when the server relays (hub ticket) a relay try starts beside it after 3 s
// (at once when direct fails) and the first link that is ready is used, the other try is called off (bye).
// The serving side answers offers and relay-hellos only while it shares (else bye 'not-sharing'); a new offer from a
// player replaces that player's older link (one per pair), except the direct try a relay-hello names as `alongside`.
// Models (v2 FETCH, gateway.ts): a device that lets the others use its models accepts links too, also when it does not
// share music; open(device, 'models') takes a link whose HELLO says either, open(device) (music) one that shares.
import { ephemeralPair, relaySessionKey } from '../crypto';
import { waitForPresence } from '../presence';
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
  /** the direct try runs alone this long before the relay try starts beside it (default 3 s) */
  directHeadStartMs?: number;
  idleMs?: number;
  /** a link that carried a song stays this long after it (default 10 min) */
  songIdleMs?: number;
  /** a serving answer that waits this long for credit gives up (session.ts, default 3 min) */
  creditWaitMs?: number;
  /** a song request's late-HEAD check (session.ts READ_START_MS, READ_CHECK_MS, READ_HEAD_MS) */
  readStartMs?: number;
  readCheckMs?: number;
  readHeadMs?: number;
  /** ensure(): the ping of a link in doubt must answer within this long (default 4 s) */
  checkMs?: number;
  /** a hub that is not connected, or a device it says is offline, is woken and waited for this long first (presence.ts) */
  presenceWaitMs?: number;
}

export interface LinkInfo extends LinkStats {
  sid: string;
}

const OPEN_TIMEOUT_MS = 10_000;
/** with no server relay to fall back on, a direct link gets longer (a phone waking up, a slow first ICE round) */
const OPEN_TIMEOUT_NO_RELAY_MS = 20_000;
/** with the server relay to fall back on, the direct try runs alone this long, then the relay try starts beside it */
const DIRECT_HEAD_START_MS = 3000;
const IDLE_MS = 120_000;
/** a link that carried a song stays open this long after it: the queue's next songs come over it */
const SONG_IDLE_MS = 600_000;
/** a serving link waits a little longer than the player's idle times (the player closes first) */
const SERVER_IDLE_EXTRA_MS = 30_000;
/** an existing link the other device sent nothing on for this long is pinged before a new song goes over it */
const CHECK_AFTER_MS = 20_000;
/** that ping's answer must come within this long, else the link closes and a new one opens */
const ENSURE_PING_MS = 4000;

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

/** one of the two tries connectBoth runs side by side */
interface Lane {
  /** the try's link is ready: true when it may become the pair's link (the other try was not ready first) */
  claim(): boolean;
  /** set when the try is called off (the other one won, or the race is over) */
  stopped?: LinkError;
  /** set by the try once it runs: ends it with `err` */
  stop?(err: LinkError): void;
  /** set by the direct try: its sid */
  sid?: string;
  /** the relay try: the sid of the direct try still running beside it (its relay-hello names it) */
  beside?(): string | undefined;
}

export class LinkManager {
  private players = new Map<string, Link>();
  private opening = new Map<string, Promise<Link>>();
  private entries = new Map<Link, Entry>();
  private attempts = new Map<string, Attempt>();
  private relays = new Map<string, RelayTransport>();
  /** direct and relay tries running side by side (connectBoth): ends one with an error */
  private races = new Set<(err: LinkError) => void>();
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

  /**
   * Like open(), but a link that nothing shows alive must answer a ping first (else a new one opens): quiet for a while,
   * or a song request on it was given up (cancelled, timed out) and nothing came since (Link.needsCheck).
   */
  async ensure(device: string, purpose: LinkPurpose = 'music'): Promise<Link> {
    const cur = this.players.get(device);
    if (cur && cur.needsCheck(CHECK_AFTER_MS) && !(await cur.check(this.opts.checkMs ?? ENSURE_PING_MS)) && !cur.closed) cur.close('no-answer');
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
    if (!this.allowed(device)) throw new LinkError('not_allowed', 'The device is not one of your approved devices');
    // presence may be behind (this hub reconnecting, the other device just back): wake the hub and wait a little
    await waitForPresence(hub, () => hub.connected && Boolean(hub.me) && hub.online(device), { ms: this.opts.presenceWaitMs });
    if (!hub.connected || !hub.me) throw new LinkError('no_hub', 'Not connected to your devices');
    if (!this.allowed(device)) throw new LinkError('not_allowed', 'The device is not one of your approved devices');
    if (!hub.online(device)) throw new LinkError('offline', 'The device is offline');
    if (!this.opts.direct || this.relayOnly) {
      if (!hub.relay) throw new LinkError('unreachable', 'No direct connection and the server does not relay');
      return this.connectRelay(device);
    }
    // no relay to fall back on: direct alone, with more time
    if (!hub.relay) return this.connectDirect(device);
    return this.connectBoth(device);
  }

  /**
   * Direct and relay side by side: the direct try starts, the relay try DIRECT_HEAD_START_MS later (at once when the
   * direct try fails as unreachable), and the first link that is ready is the pair's link; the other try is called
   * off (its attempt, transport and the other side's half end through the usual bye). A direct try that fails for
   * another reason (not sharing, offline, not allowed) ends both. Both failed: the relay's error when direct was
   * only unreachable (relay_off, relay_limit say more).
   */
  private connectBoth(device: string): Promise<Link> {
    return new Promise<Link>((resolve, reject) => {
      let won = false;
      let over = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let directErr: LinkError | undefined;
      let relayErr: LinkError | undefined;
      let relayRuns = false;
      const off = (lane: Lane, err: LinkError) => {
        lane.stopped ??= err;
        lane.stop?.(lane.stopped);
      };
      // the first try whose link is ready wins; the other one is called off at once
      const claim = (other: Lane) => {
        if (won || over) return false;
        won = true;
        off(other, new LinkError('unreachable', 'Another connection was ready first'));
        return true;
      };
      const direct: Lane = { claim: () => claim(relay) };
      const relay: Lane = { claim: () => claim(direct), beside: () => (directErr || direct.stopped ? undefined : direct.sid) };
      const finish = (err?: LinkError, link?: Link) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        this.races.delete(finish);
        if (link) return resolve(link);
        off(direct, err!);
        off(relay, err!);
        reject(err!);
      };
      this.races.add(finish);
      const startRelay = () => {
        clearTimeout(timer);
        if (relayRuns || over || won) return;
        // the server stopped relaying meanwhile: direct alone
        if (!this.hub.relay) {
          if (directErr) finish(directErr);
          return;
        }
        relayRuns = true;
        this.connectRelay(device, relay).then(
          (link) => finish(undefined, link),
          (err: unknown) => {
            relayErr = asLinkError(err);
            if (directErr) finish(directErr.code === 'unreachable' ? relayErr : directErr);
          },
        );
      };
      this.connectDirect(device, direct).then(
        (link) => finish(undefined, link),
        (err: unknown) => {
          directErr = asLinkError(err);
          if (over || won) return;
          if (directErr.code !== 'unreachable') return finish(directErr);
          if (!relayRuns) return startRelay();
          if (relayErr) finish(relayErr);
        },
      );
      timer = setTimeout(startRelay, this.opts.directHeadStartMs ?? DIRECT_HEAD_START_MS);
    });
  }

  private async connectDirect(device: string, lane?: Lane): Promise<Link> {
    const hub = this.hub;
    const sid = newSid();
    const timeoutMs = this.opts.openTimeoutMs ?? (hub.relay ? OPEN_TIMEOUT_MS : OPEN_TIMEOUT_NO_RELAY_MS);
    let fail!: (e: LinkError) => void;
    const failed = new Promise<never>((_, reject) => (fail = reject));
    failed.catch(() => undefined);
    const attempt = this.opts.direct!({ sid, initiator: true, iceServers: hub.iceServers, send: (p) => hub.signal(device, p), timeoutMs });
    this.attempts.set(sid, { peer: device, role: 'player', direct: attempt, fail });
    if (lane) {
      lane.sid = sid;
      lane.stop = fail;
      if (lane.stopped) fail(lane.stopped);
    }
    let transport: Transport | undefined;
    try {
      transport = await Promise.race([attempt.opened, failed]);
      return await this.ready(device, this.track(device, 'player', transport, sid), failed, timeoutMs, lane);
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

  private async connectRelay(device: string, lane?: Lane): Promise<Link> {
    const hub = this.hub;
    const sid = newSid();
    const timeoutMs = this.opts.relayTimeoutMs ?? OPEN_TIMEOUT_MS;
    const [mine, tag] = await Promise.all([ephemeralPair(), relayTag(sid)]);
    // called off while the keys were made: nothing was sent yet
    if (lane?.stopped) throw lane.stopped;
    let giveAck!: (epk: string) => void;
    let fail!: (e: LinkError) => void;
    // a failure ends the try also after the ack (while the HELLO is still on its way)
    const failed = new Promise<never>((_, reject) => (fail = reject));
    failed.catch(() => undefined);
    const ack = new Promise<string>((resolve) => (giveAck = resolve));
    const key = Promise.race([ack, failed]).then((theirs) => relaySessionKey(mine.privateKey, theirs, sid));
    key.catch(() => undefined);
    if (lane) lane.stop = fail;
    // the transport exists before the ack: frames that come with it wait for the key, in order
    const transport = new RelayTransport(hub, device, sid, tag, key, true);
    this.relays.set(relayKey(transport), transport);
    this.attempts.set(sid, { peer: device, role: 'player', relay: transport, ack: giveAck, fail });
    const timer = setTimeout(() => fail(new LinkError('unreachable', 'The device did not answer through the server')), timeoutMs);
    try {
      const link = this.track(device, 'player', transport, sid, transport);
      // the direct try still running beside this one: the serving device keeps it (one per pair, but these two race)
      const alongside = lane?.beside?.();
      if (!(await hub.signal(device, { kind: 'relay-hello', sid, epk: mine.epk, ...(alongside ? { alongside } : {}) })))
        throw new LinkError('no_hub', 'Not connected to your devices');
      return await this.ready(device, link, failed, timeoutMs, lane);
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
  private async ready(device: string, link: Link, failed: Promise<never>, timeoutMs: number, lane?: Lane): Promise<Link> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new LinkError('unreachable', 'The device did not answer')), timeoutMs)));
    try {
      const hello = await Promise.race([link.ready, failed, late]).catch((err: unknown) => {
        throw err instanceof LinkError ? err : new LinkError(link.closeReason === 'not-sharing' ? 'not_sharing' : 'unreachable', 'The connection closed');
      });
      // the device shares its music, or lets this device use its models (it said so: an older one only the first)
      if (!hello.serves && !hello.models) throw new LinkError('not_sharing', 'The device does not share its music');
      // racing the other kind of link (connectBoth): it was ready first, this one is called off
      if (lane && !lane.claim()) throw lane.stopped ?? new LinkError('unreachable', 'Another connection was ready first');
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

  /**
   * A player's older links and tries end when it starts a new one (one per pair); `alongside`: the player's direct try
   * that races this relay try (it ends with a bye when the relay wins).
   */
  private dropServing(from: string, keepSid: string, alongside?: string) {
    const keep = (sid: string) => sid === keepSid || (alongside !== undefined && sid === alongside);
    for (const [link, entry] of this.entries) if (link.role === 'server' && link.peer === from && !keep(entry.sid)) link.close('replaced');
    for (const [sid, a] of this.attempts) {
      if (a.role !== 'server' || a.peer !== from || keep(sid)) continue;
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
    this.dropServing(from, p.sid, typeof p.alongside === 'string' ? p.alongside : undefined);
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
    const songIdle = this.opts.songIdleMs ?? SONG_IDLE_MS;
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
      songIdleMs: role === 'player' ? songIdle : songIdle + SERVER_IDLE_EXTRA_MS,
      helloTimeoutMs: (this.opts.openTimeoutMs ?? OPEN_TIMEOUT_MS) + 5000,
      creditWaitMs: this.opts.creditWaitMs,
      readStartMs: this.opts.readStartMs,
      readCheckMs: this.opts.readCheckMs,
      readHeadMs: this.opts.readHeadMs,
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
    // a race ends first, so a direct try that fails here does not start its relay try
    for (const end of [...this.races]) end(new LinkError('unreachable', 'Closed'));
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
