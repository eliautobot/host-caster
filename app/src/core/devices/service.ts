// Your devices: the DevicesApi state machine (signed-out -> loading -> off | join | pending | ready | reset). Everything
// it talks to comes in as deps (tests pass fakes); core/devices/index.ts wires the app's singleton. Contract:
// .work/device-share.md, "App core > C1", and .work/fix-round.md section 1 (pairing).
//
// The account key: a device takes it only from itself (setup, the recovery key) or from an approval it can check (a v2
// wrap whose MAC comes from the pairing it ran, pairing.ts), or takes back the very key it had (its id is pinned in
// devices:identity). A device that holds a key never follows another one the server names: it goes to 'reset' and
// stays disconnected until the person connects it again on this device.
import { ApiError, isOffline } from '../api/client';
import { db as appDb } from '../db/db';
import type { HostCasterDB } from '../db/schema';
import type { Track } from '../types';
import { createEmitter } from '../util/emitter';
import type { DevicesClient } from './api';
import { CatalogSync, type ArtFetcher } from './catalog';
import { parseRecoveryText, recoveryText } from './codes';
import {
  keyIdOf,
  keyRing,
  newAmk,
  newRecoverySecret,
  openRecovery,
  parseWrappedKey,
  purposeKey,
  rebindProof,
  sealRecovery,
  unwrapAmk,
  wrapAmk,
  wrapAmkPaired,
  type KeyRing,
} from './crypto';
import { Hub, type SocketFactory } from './hub';
import {
  clearIdentity,
  clearKey,
  ensureIdentity,
  loadIdentity,
  loadKey,
  loadPairingRecords,
  PAIRING_KEY,
  saveKey,
  savePairingRecords,
  setIdentityDevice,
  setTrustedKey,
  type DeviceIdentity,
} from './identity';
import { pairedWrapChecks, pairMacKey, Pairings, type PairRecord } from './pairing';
import type { AccountDevice, AccountDevicePlatform, DevicePairProblem, DevicesApi, DevicesListResponse, DevicesState, OpenedSignal } from './types';

export interface DevicesDeps {
  client: DevicesClient;
  /** the signed-in account (undefined: signed out) */
  userId(): string | undefined;
  /** WebCrypto and WebRTC are here */
  supported(): boolean;
  /** what this device registers as */
  platform(): AccountDevicePlatform;
  /** desktop app or Android app (or forced in debug builds) */
  canServe(): boolean;
  defaultName(): Promise<string>;
  /** which `device` songs play here (catalog) */
  songPlatform(): string | undefined;
  /** hub: '' = same origin */
  baseUrl(): string;
  socket?: SocketFactory;
  /** network or app came back */
  onWake?(cb: () => void): () => void;
  /** the app has one window (desktop and phone apps): a replaced hub socket connects again (hub.ts) */
  singleWindow?(): boolean;
  /** the page is shown right now (hub.ts: a parked browser tab asks for the socket back only while shown) */
  visible?(): boolean;
  /** one line for the app's log (the hub says why it is not connected) */
  log?(line: string): void;
  /** the server answers again after it did not */
  onReachable?(cb: () => void): () => void;
  now?(): number;
  random?(): number;
  pullEveryMs?: number;
  pendingPollMs?: number;
  /** pairing timeout (3 minutes) */
  pairTimeoutMs?: number;
  /** publish this long after the library changes (5 s) */
  publishDelayMs?: number;
  /** the app's database by default (tests run two devices in one process) */
  db?: HostCasterDB;
}

export const PULL_EVERY_MS = 10 * 60_000;
const PENDING_POLL_MS = 20_000;
/** a device whose approval could not be checked asks again by itself at most this often */
const ASK_AGAIN_MS = 60_000;

const INITIAL: DevicesState = {
  phase: 'signed-out',
  devices: [],
  connected: false,
  relay: false,
  canServe: false,
  sharedSongs: 0,
  activeStreams: 0,
};

const isApi = (err: unknown, status: number, code?: string): err is ApiError =>
  err instanceof ApiError && err.status === status && (code === undefined || err.code === code);

const readable = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** the server cannot be reached or failed: try again later, keep what is shown */
const passing = (err: unknown): boolean => isOffline(err) || (err instanceof ApiError && err.status >= 500);

const minutesText = (m: number) => `${m} minute${m === 1 ? '' : 's'}`;

/** What a pending device shows when a pairing or an approval did not work. */
export function pairingProblemText(reason: DevicePairProblem | 'unchecked', name = 'your other device'): string {
  switch (reason) {
    case 'unchecked':
      return 'That approval could not be checked. Approve again.';
    case 'key_mismatch':
      return `${name} was given another key for this device, so it cannot be approved that way. Approve again from ${name}, or use your recovery key.`;
    case 'bad_commit':
      return `The code from ${name} could not be checked. Approve again from ${name}.`;
    case 'timeout':
      return `The approval from ${name} took too long. Approve again from ${name}.`;
    default:
      return `The approval from ${name} stopped. Approve again from ${name}.`;
  }
}

/** What an approving device shows when the pairing with `name` did not work. */
export function approvalProblemText(reason: DevicePairProblem | undefined, name: string): string {
  switch (reason) {
    case 'offline':
      return `${name} is offline. Open Host-Caster on it: both devices need to be online to approve.`;
    case 'busy':
      return `${name} is being approved on another of your devices.`;
    case 'key_mismatch':
      return `${name} has another key than the one this device was given. Don't approve it; ask again on ${name}.`;
    case 'bad_commit':
      return `The codes could not be checked. Try again.`;
    case 'timeout':
      return `${name} did not answer in time. Try again.`;
    case 'cancelled':
      return `${name} stopped asking.`;
    case 'not_pending':
      return `${name} is not asking to join any more.`;
    case 'limit':
      return 'Too many tries in a short time. Wait a minute, then try again.';
    case 'not_connected':
      return 'This device is not connected right now. Check your connection, then try again.';
    case 'not_allowed':
      return `${name} cannot be approved from this device.`;
    default:
      return 'The approval stopped. Try again.';
  }
}

export class DevicesService implements DevicesApi {
  private emitter = createEmitter<{ change: DevicesState }>();
  private _state: DevicesState;
  private userId?: string;
  private identity?: DeviceIdentity;
  private ring?: KeyRing;
  private starting?: Promise<void>;
  private refreshing?: Promise<void>;
  private refreshAgain = false;
  private actions: Promise<unknown> = Promise.resolve();
  private gen = 0;
  private offs: (() => void)[] = [];
  private pullTimer?: ReturnType<typeof setInterval>;
  private pendingTimer?: ReturnType<typeof setInterval>;
  private forced = false;
  /** the device whose socket ticket the server refused (cleared by stop, register and rebind: a rebind after a refusal
   * lets the waiting hub connect at once instead of at its next try) */
  private hubRefused?: string;
  /** a rebind or a key fetch failed for a passing reason: try again when the server is reachable or the app wakes */
  private retryOnWake = false;
  /** Start over runs: a refresh in the middle must not see the old key gone */
  private keyChanging = false;
  /** a signal failed only the time test: the words, and which device it came from */
  private clockNote?: { from: string; text: string; minutes: number };
  /** when this device last asked again by itself after an approval it could not check */
  private askedAgainAt = 0;
  /** pending: why the last approval could not be taken (shown until a new pairing starts) */
  private pairNote?: string;
  readonly hub: Hub;
  readonly catalog: CatalogSync;
  readonly pairings: Pairings;
  private db: HostCasterDB;

  constructor(private deps: DevicesDeps) {
    this.db = deps.db ?? appDb;
    this._state = { ...INITIAL, canServe: this.canServe() };
    this.hub = new Hub({
      ticket: () => deps.client.socketTicket(),
      baseUrl: () => deps.baseUrl(),
      socket: deps.socket,
      signalKey: () => this.ring?.signal,
      // this device's own id (the row it holds the private key of), never the one a server hello names
      me: () => this.identity?.deviceId,
      onWake: deps.onWake,
      onRefused: () => {
        // the hub asks again later by itself; the refresh takes this device's row back (a renewed session) or finds it
        // removed or signed out (and stops the hub)
        this.hubRefused = this.identity?.deviceId ?? this._state.me?.id ?? '';
        void this.refresh();
      },
      singleWindow: deps.singleWindow,
      visible: deps.visible,
      log: deps.log,
      random: deps.random,
      now: deps.now,
    });
    this.pairings = new Pairings({
      send: (to, data) => this.hub.sendPair(to, data),
      identity: () => this.identity,
      accepting: () => this._state.phase === 'pending' && !this.ring,
      onChange: () => this.showPairing(),
      onRecords: (records) => {
        const userId = this.userId;
        if (userId) void savePairingRecords(userId, records, this.db).catch(() => undefined);
      },
      now: deps.now,
      timeoutMs: deps.pairTimeoutMs,
    });
    this.catalog = new CatalogSync({
      client: deps.client,
      context: () => {
        const me = this._state.me;
        if (this._state.phase !== 'ready' || !me || !this.ring || !this.userId) return undefined;
        return { userId: this.userId, me, ring: this.ring, devices: this._state.devices, serving: me.serves && this.canServe() };
      },
      songPlatform: () => deps.songPlatform(),
      isOnline: (id) => this.isOnline(id),
      onShared: (n) => this._state.sharedSongs !== n && this.set({ sharedSongs: n }),
      now: deps.now,
      db: this.db,
      publishDelayMs: deps.publishDelayMs,
    });
  }

  get state(): DevicesState {
    return this._state;
  }

  on(event: 'change', cb: (s: DevicesState) => void): () => void {
    return this.emitter.on(event, cb);
  }

  private set(patch: Partial<DevicesState>): void {
    this._state = { ...this._state, ...patch };
    this.emitter.emit('change', this._state);
  }

  private canServe(): boolean {
    return this.forced || this.deps.canServe();
  }

  /** debug builds: this browser shares like the desktop app (two-browser e2e); call before setup()/join() */
  forceServe(on = true): void {
    this.forced = on;
    this.set({ canServe: this.canServe() });
  }

  /** what this device registers as (a forced browser registers as a desktop: the server lets only those share) */
  private platform(): AccountDevicePlatform {
    const p = this.deps.platform();
    return this.forced && (p === 'web' || p === 'ios') ? 'desktop' : p;
  }

  private syncRing?: { keyId: string; key: CryptoKey };

  /**
   * Locked synced lists (builder V, core/api/syncLock.ts): K(sync) = HKDF(AMK, 'hc-sync') and this device's id while it
   * holds the account key (ready; or loading / error with the key it holds), else undefined. Waits up to 10 s for a
   * start in progress, so a sync round right after launch does not miss a held key.
   */
  async syncKey(): Promise<{ keyId: string; key: CryptoKey; deviceId?: string } | undefined> {
    if (this.starting) {
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.starting, new Promise((r) => (t = setTimeout(r, 10_000)))]);
      clearTimeout(t);
    }
    const ring = this.ring;
    const phase = this._state.phase;
    if (!ring || !(phase === 'ready' || phase === 'loading' || phase === 'error')) return undefined;
    if (this.syncRing?.keyId !== ring.keyId) this.syncRing = { keyId: ring.keyId, key: await purposeKey(ring.amk, 'sync') };
    return { ...this.syncRing, deviceId: this._state.me?.id ?? this.identity?.deviceId };
  }

  /** C2's serve.ts reports how many songs it is sending right now. */
  setActiveStreams(n: number): void {
    if (this._state.activeStreams !== n) this.set({ activeStreams: Math.max(0, n) });
  }

  // ---- lifecycle --------------------------------------------------------------------------------------------------------

  start(): Promise<void> {
    const userId = this.deps.userId();
    if (!userId) {
      this.stop();
      return Promise.resolve();
    }
    if (this.userId === userId && this.starting) return this.starting;
    if (this.userId && this.userId !== userId) this.stop();
    if (!this.deps.supported()) {
      this.set({ ...INITIAL, phase: 'unsupported', canServe: this.canServe() });
      return Promise.resolve();
    }
    this.userId = userId;
    const gen = ++this.gen;
    this.set({ ...INITIAL, phase: 'loading', canServe: this.canServe() });
    this.starting = (async () => {
      this.identity = await loadIdentity(userId, this.db);
      const k = await loadKey(userId, this.db);
      this.ring = k ? await keyRing(k.amk, k.keyId).catch(() => undefined) : undefined;
      // devices that took their key before the id was pinned: pin the one they hold
      if (this.ring && this.identity && !this.identity.keyId) this.identity = await setTrustedKey(userId, this.ring.keyId, this.db);
      this.pairings.restoreRecords(await loadPairingRecords<PairRecord>(userId, this.db));
      if (gen !== this.gen) return;
      this.watch();
      await this.refresh();
    })().catch((err: unknown) => {
      if (gen === this.gen) this.set({ phase: 'error', error: readable(err) });
    });
    return this.starting;
  }

  stop(): void {
    this.gen++;
    this.userId = undefined;
    this.starting = undefined;
    this.identity = undefined;
    this.ring = undefined;
    this.hubRefused = undefined;
    this.retryOnWake = false;
    this.clockNote = undefined;
    this.hub.stop();
    this.catalog.stop();
    this.pairings.stop();
    clearInterval(this.pullTimer);
    clearInterval(this.pendingTimer);
    this.pullTimer = this.pendingTimer = undefined;
    for (const off of this.offs.splice(0)) off();
    if (this._state.phase !== 'signed-out' || this._state.devices.length) this.set({ ...INITIAL, canServe: this.canServe() });
  }

  /**
   * Sign-out: removes this device from the account (best effort, before the session ends), then forgets the key, this
   * device's identity and the other devices' songs here (also when the account's data stays on this device), and stops.
   */
  async leave(): Promise<void> {
    if (this.userId && (this._state.me || this.identity?.deviceId)) {
      await this.deps.client.remove('me', { timeoutMs: 5000 }).catch(() => undefined);
    }
    if (this.userId) await this.forgetThisDevice().catch((err: unknown) => console.warn('[hostcaster] devices: could not forget this device', readable(err)));
    this.stop();
  }

  /**
   * The account was deleted: the local part of leave() (the server removed the rows already): the key, this device's
   * identity, the published marker and the other devices' songs and covers go here.
   */
  async forgetHere(): Promise<void> {
    this.stop();
    await this.forgetThisDevice().catch((err: unknown) => console.warn('[hostcaster] devices: could not forget this device', readable(err)));
  }

  /**
   * The session ended by itself (expired, signed out elsewhere: a 401): the key, the other devices' songs and their
   * covers go; this device's identity stays, so the same account can take its row back (with proof) and its key (the
   * pinned one, never another) after signing in again.
   */
  async sessionEnded(): Promise<void> {
    this.stop();
    try {
      await clearKey(this.db);
      await this.db.kv.delete(PAIRING_KEY);
      await this.catalog.removeAllRemote();
    } catch (err) {
      console.warn('[hostcaster] devices: could not clear after the session ended', readable(err));
    }
  }

  private watch(): void {
    const gen = this.gen;
    const mine = <T extends unknown[]>(fn: (...a: T) => void) => (...a: T) => {
      if (gen === this.gen) fn(...a);
    };
    this.offs.push(
      this.hub.on(
        'open',
        mine(() => {
          this.set({ connected: true, devices: this.withPresence(this._state.devices) });
          void this.refresh();
        }),
      ),
      this.hub.on(
        'close',
        mine(() => this.set({ connected: false })),
      ),
      this.hub.on(
        'presence',
        mine(() => {
          const before = new Set(this._state.devices.filter((d) => d.online).map((d) => d.id));
          this.set({ devices: this.withPresence(this._state.devices) });
          // covers missing from a device that just came online
          for (const d of this._state.devices) if (d.online && !before.has(d.id) && d.id !== this._state.me?.id) void this.catalog.retryArt(d.id);
        }),
      ),
      this.hub.on(
        'devices',
        mine(() => void this.refresh()),
      ),
      this.hub.on(
        'removed',
        mine(() => void this.forgetThisDevice().then(() => this.refresh())),
      ),
      this.hub.on(
        'pair',
        mine((e) => void this.pairings.onMessage(e.from, e.data)),
      ),
      this.hub.on(
        'pair-failed',
        mine((e) => this.pairings.onFailed(e.to, e.reason)),
      ),
      this.hub.on(
        'clock',
        mine((e) => this.clockOff(e.from, e.skewMs)),
      ),
      this.hub.on(
        'opened',
        mine((e) => {
          if (this.clockNote?.from !== e.from) return;
          this.clockNote = undefined;
          this.set({ error: undefined, clockOffMinutes: undefined });
        }),
      ),
    );
    const again = mine(() => (this._state.phase === 'error' || this.retryOnWake) && void this.refresh());
    if (this.deps.onReachable) this.offs.push(this.deps.onReachable(again));
    if (this.deps.onWake) this.offs.push(this.deps.onWake(again));
    this.pullTimer = setInterval(
      mine(() => this._state.phase === 'ready' && void this.catalog.pullAll()),
      this.deps.pullEveryMs ?? PULL_EVERY_MS,
    );
    this.pendingTimer = setInterval(
      mine(() => this._state.phase === 'pending' && !this.hub.connected && void this.refresh()),
      this.deps.pendingPollMs ?? PENDING_POLL_MS,
    );
  }

  /** a signal opened but failed only the time test: say which clock is off (state.error) */
  private clockOff(from: string, skewMs: number): void {
    const minutes = Math.max(1, Math.round(Math.abs(skewMs) / 60_000));
    const name = this.deviceName(from);
    // with the server's time both devices date their signals alike: the sender's clock is the one off
    const text =
      this.hub.clockOffsetMs !== undefined && name
        ? `The clock on ${name} is off by ${minutesText(minutes)}. Set it to the right time so your devices can connect.`
        : `This device's clock is off by ${minutesText(minutes)}. Set it to the right time so your devices can connect.`;
    this.clockNote = { from, text, minutes };
    this.set({ error: text, clockOffMinutes: minutes });
  }

  /** the pairing parts of the state (both sides) changed */
  private showPairing(): void {
    this.set(this.pairingView(this._state.phase));
  }

  private withPresence(list: AccountDevice[]): AccountDevice[] {
    if (!this.hub.connected) return list;
    const me = this._state.me?.id;
    return list.map((d) => {
      const online = d.id === me || this.hub.online(d.id);
      return d.online === online ? d : { ...d, online };
    });
  }

  // ---- loading ----------------------------------------------------------------------------------------------------------

  /** GET /api/devices again (serialized: a call during a refresh runs once more after it). */
  refresh(): Promise<void> {
    if (!this.userId) return Promise.resolve();
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.refreshAgain = false;
        await this.load();
      } while (this.refreshAgain && this.userId);
    })().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async load(): Promise<void> {
    const gen = this.gen;
    const userId = this.userId;
    // Start over runs here: its last step refreshes
    if (!userId || this.keyChanging) return;
    let list: DevicesListResponse;
    try {
      list = await this.deps.client.list();
    } catch (err) {
      if (gen !== this.gen) return;
      // a server without Your devices (an older self-hosted one): nothing to show
      if (isApi(err, 404)) {
        this.hub.stop();
        this.set({ ...INITIAL, phase: 'unsupported', canServe: this.canServe(), error: 'This server does not offer Your devices yet' });
        return;
      }
      // keep what is shown (and the songs here); say why when there is nothing to show
      this.set({ phase: this._state.phase === 'loading' ? 'error' : this._state.phase, error: readable(err) });
      return;
    }
    if (gen !== this.gen || this.keyChanging) return;
    let me = list.me ? list.devices.find((d) => d.id === list.me) : undefined;

    // this device registered before (its session was renewed): take its row back, proving it holds the row's key
    if (!me && this.identity?.deviceId) {
      const row = list.devices.find((d) => d.id === this.identity!.deviceId);
      if (row && row.publicKey === this.identity.publicKey) {
        try {
          const device = await this.rebind(row);
          me = device;
          list = { ...list, me: device.id, devices: list.devices.map((d) => (d.id === device.id ? device : d)) };
        } catch (err) {
          if (gen !== this.gen) return;
          if (isApi(err, 404)) await this.forgetThisDevice();
          else if (!isApi(err, 409, 'device_key_mismatch')) {
            // keep the phase, the key and the songs here; try again when the server answers or the app wakes
            this.retryOnWake = true;
            this.set({ phase: this._state.phase === 'loading' ? 'error' : this._state.phase, error: `This device could not reconnect to Your devices. ${readable(err)}` });
            return;
          }
        }
      } else if (!row) {
        // removed while this device was away
        await this.forgetThisDevice();
      }
      if (gen !== this.gen) return;
    }
    this.retryOnWake = false;

    // a row this device holds no private key for cannot be used here (Connect again replaces it)
    const usable = Boolean(me && this.identity && me.publicKey === this.identity.publicKey);
    if (me && usable && this.identity!.deviceId !== me.id) this.identity = await setIdentityDevice(userId, me.id, this.db);

    // a device that holds (or held) the account key never follows another one by itself
    const trusted = this.ring?.keyId ?? this.identity?.keyId;
    if (trusted && list.key?.id !== trusted) return this.showReset(list, usable ? me : undefined);

    let phase: DevicesState['phase'];
    let error: string | undefined;
    if (!list.key) phase = 'off';
    else if (me && usable && me.status === 'approved') {
      if (!this.ring) {
        const took = await this.takeKey(userId, me, list.key.id);
        if (gen !== this.gen) return;
        if (took === 'passing') return;
        if (took === 'unchecked') {
          // the pairing that ran is over either way: this device says why and waits for a new one
          this.pairings.stop();
          this.pairNote = pairingProblemText('unchecked');
          const again = await this.askAgain(me);
          if (gen !== this.gen) return;
          if (again) {
            list = { ...list, me: again.id, devices: [again, ...list.devices.filter((d) => d.id !== me!.id)] };
            me = again;
          }
        }
      }
      phase = this.ring ? 'ready' : 'pending';
    } else if (me && usable && me.status === 'pending') {
      // this device holds the account key already (its row went back to pending): it approves itself with it
      if (this.ring && (await this.selfApprove(me))) {
        if (gen !== this.gen) return;
        me = { ...me, status: 'approved' };
        list = { ...list, devices: list.devices.map((d) => (d.id === me!.id ? me! : d)) };
        phase = 'ready';
      } else phase = 'pending';
    } else phase = 'join';
    if (gen !== this.gen) return;

    if (phase === 'ready') {
      // approvals of devices that are no longer pending end
      for (const id of Object.keys(this.pairings.outgoing)) if (!list.devices.some((d) => d.id === id && d.status === 'pending')) this.pairings.done(id);
    } else if (phase !== 'pending') this.pairings.stop();

    const shown = phase === 'ready' || phase === 'pending' || (phase === 'off' && usable) ? me : undefined;
    this.set({
      phase,
      me: shown,
      devices: this.withPresence(list.devices),
      relay: list.relay,
      error: error ?? this.clockNote?.text,
      clockOffMinutes: this.clockNote?.minutes,
      canServe: this.canServe(),
      connected: this.hub.connected,
      resetBy: undefined,
      resetAt: undefined,
      ...this.pairingView(phase),
    });
    this.afterLoad(phase, Boolean(shown));
  }

  /** the pairing parts of the state for `phase` */
  private pairingView(phase: DevicesState['phase']): Pick<DevicesState, 'pairing' | 'pairingError' | 'approvals'> {
    const approvals = phase === 'ready' ? this.pairings.outgoing : {};
    if (phase !== 'pending') return { pairing: undefined, pairingError: undefined, approvals: Object.keys(approvals).length ? approvals : undefined };
    const inc = this.pairings.incoming;
    const problem = this.pairings.problem;
    if (problem || inc) this.pairNote = undefined;
    const pairingError = problem ? pairingProblemText(problem.reason, this.deviceName(problem.from)) : inc ? undefined : this.pairNote;
    return { pairing: inc, pairingError, approvals: undefined };
  }

  /** the server names another account key than the one this device holds: stay disconnected until the person says */
  private showReset(list: DevicesListResponse, me: AccountDevice | undefined): void {
    const mark = me?.resetAt
      ? { by: me.resetBy ?? null, at: me.resetAt }
      : list.key?.resetAt
        ? { by: list.key.resetBy ?? null, at: list.key.resetAt }
        : (list.reset ?? undefined);
    const by = mark?.by ? list.devices.find((d) => d.id === mark.by && d.id !== me?.id)?.name : undefined;
    this.pairings.stop();
    this.hub.stop();
    this.catalog.stop();
    this.set({
      phase: 'reset',
      me,
      devices: list.devices,
      relay: list.relay,
      resetBy: by,
      resetAt: mark?.at,
      connected: false,
      sharedSongs: 0,
      error: undefined,
      clockOffMinutes: undefined,
      pairing: undefined,
      pairingError: undefined,
      approvals: undefined,
      canServe: this.canServe(),
    });
    // the songs of the other devices cannot be checked any more; the old key stays until the person connects again
    void this.catalog.removeAllRemote().catch((err: unknown) => console.warn('[hostcaster] devices: could not remove songs', readable(err)));
  }

  /**
   * An approved row and no key here: take the wrapped key only when it checks: a v2 wrap whose MAC comes from the
   * pairing this device ran, or the very key this device had before (its pinned id). Never a v1 wrap of another key.
   */
  private async takeKey(userId: string, me: AccountDevice, keyId: string): Promise<'ok' | 'passing' | 'unchecked'> {
    const identity = this.identity!;
    let got: { wrappedKey: string; keyId: string };
    try {
      got = await this.deps.client.myKey();
    } catch (err) {
      if (!passing(err)) return 'unchecked';
      this.retryOnWake = true;
      this.set({ phase: this._state.phase === 'loading' ? 'error' : this._state.phase, error: readable(err) });
      return 'passing';
    }
    try {
      if (got.keyId !== keyId) return 'unchecked';
      const wrap = parseWrappedKey(got.wrappedKey);
      const record = wrap.v === 2 && wrap.pid ? this.pairings.record(wrap.pid) : undefined;
      const paired = record ? await pairedWrapChecks(wrap, record, identity.privateJwk) : false;
      if (!paired && identity.keyId !== got.keyId) return 'unchecked';
      const amk = await unwrapAmk(got.wrappedKey, me.id, identity.privateJwk, got.keyId);
      this.ring = await keyRing(amk, got.keyId);
      await saveKey(userId, got.keyId, amk, this.db);
      this.identity = (await setTrustedKey(userId, got.keyId, this.db)) ?? identity;
      this.pairNote = undefined;
      this.pairings.stop();
      this.pairings.forgetRecords();
      return 'ok';
    } catch (err) {
      console.warn('[hostcaster] devices: an approval could not be checked', readable(err));
      return 'unchecked';
    }
  }

  /**
   * The approval of this device could not be checked: its row is approved with a key it does not take, so nobody can
   * approve it again. It asks again with a new request (at most once a minute; else the person cancels and connects).
   */
  private async askAgain(me: AccountDevice): Promise<AccountDevice | undefined> {
    const now = this.deps.now?.() ?? Date.now();
    if (now - this.askedAgainAt < ASK_AGAIN_MS) return undefined;
    this.askedAgainAt = now;
    try {
      // this device's own socket goes first: the server's "removed" for the old row must not make it forget itself
      this.hub.stop();
      await this.deps.client.remove(me.id);
      return await this.register();
    } catch (err) {
      console.warn('[hostcaster] devices: could not ask again', readable(err));
      return undefined;
    }
  }

  /** a pending row of a device that holds the account key: it approves itself (the recovery route, its own wrap) */
  private async selfApprove(me: AccountDevice): Promise<boolean> {
    const ring = this.ring;
    const identity = this.identity;
    if (!ring || !identity) return false;
    try {
      await this.deps.client.recover(await wrapAmk(ring.amk, ring.keyId, me.id, identity.publicKey));
      return true;
    } catch (err) {
      console.warn('[hostcaster] devices: could not approve this device with its key', readable(err));
      return false;
    }
  }

  /** takes this device's row back for this session, proving it holds the row's private key */
  private async rebind(row: AccountDevice): Promise<AccountDevice> {
    const identity = this.identity!;
    for (let attempt = 0; ; attempt++) {
      let proof: { challenge: string; mac: string } | undefined;
      try {
        const ch = await this.deps.client.challenge();
        proof = { challenge: ch.id, mac: await rebindProof(identity.privateJwk, ch.serverKey, ch.id, row.id) };
      } catch (err) {
        // an older server asks for no proof
        if (!isApi(err, 404)) throw err;
      }
      try {
        const { device } = await this.deps.client.register({ id: row.id, name: row.name, platform: row.platform, publicKey: row.publicKey, ...(proof ? { proof } : {}) });
        this.hubRefused = undefined;
        return device;
      } catch (err) {
        // the challenge ran out between the two calls: once more with a new one
        if (attempt >= 1 || !isApi(err, 409, 'proof_required')) throw err;
      }
    }
  }

  private afterLoad(phase: DevicesState['phase'], hasRow: boolean): void {
    // the hub: every device with a row (pending ones pair through it and hear when they are approved)
    if (hasRow) {
      this.hub.start();
      // the row was taken back after the hub's ticket was refused: connect now, not at the hub's next try
      if (this.hub.refused && this.hubRefused === undefined) this.hub.wake();
    } else this.hub.stop();
    if (phase === 'ready') {
      this.catalog.start();
      void this.catalog.publish().catch((err: unknown) => console.warn('[hostcaster] devices: publish failed', readable(err)));
      void this.catalog.pullAll();
    } else {
      this.catalog.stop();
      if (this._state.sharedSongs) this.set({ sharedSongs: 0 });
      // no key here: songs of the other devices cannot play (a device that still holds the key keeps them)
      if (!this.ring) void this.catalog.removeAllRemote();
    }
  }

  /** this device leaves: its key, identity, published catalog and the other devices' songs go */
  private async forgetThisDevice(): Promise<void> {
    this.hub.stop();
    this.catalog.stop();
    this.pairings.stop();
    this.ring = undefined;
    this.identity = undefined;
    this.pairNote = undefined;
    await clearKey(this.db);
    await clearIdentity(this.db);
    await this.db.kv.delete(PAIRING_KEY);
    await this.catalog.forgetPublished();
    await this.catalog.removeAllRemote();
    this.set({ me: undefined, pairing: undefined, pairingError: undefined, approvals: undefined, connected: false, sharedSongs: 0 });
  }

  // ---- actions ----------------------------------------------------------------------------------------------------------

  /** one action at a time (a double tap does not register twice) */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.actions.then(fn, fn);
    this.actions = run.catch(() => undefined);
    return run;
  }

  private requireUser(): string {
    if (!this.userId) throw new Error('Sign in to use Your devices');
    if (this._state.phase === 'unsupported') throw new Error('This browser cannot connect your devices');
    return this.userId;
  }

  private requireRing(): KeyRing {
    if (!this.ring || this._state.phase !== 'ready') throw new Error('Set up this device first');
    return this.ring;
  }

  /** this session's device row with this device's key pair (registered now when there is none) */
  private async ensureRegistered(): Promise<AccountDevice> {
    const userId = this.requireUser();
    const me = this._state.me;
    this.identity = await ensureIdentity(userId, this.db);
    if (me && me.publicKey === this.identity.publicKey) return me;
    return this.register();
  }

  private async register(): Promise<AccountDevice> {
    const userId = this.requireUser();
    this.identity = await ensureIdentity(userId, this.db);
    const name = (await this.deps.defaultName().catch(() => '')).trim().slice(0, 60) || 'My device';
    const { device } = await this.deps.client.register({ name, platform: this.platform(), publicKey: this.identity.publicKey, serves: this.canServe() });
    this.identity = await setIdentityDevice(userId, device.id, this.db);
    // a new row: the hub connects again with a ticket for it
    this.hubRefused = undefined;
    this.hub.stop();
    this.set({ me: device });
    return device;
  }

  /** a new account key, approved on this device; returns the recovery key text */
  private async createKey(): Promise<string> {
    const userId = this.requireUser();
    let me = await this.ensureRegistered();
    const identity = this.identity!;
    const amk = newAmk();
    const keyId = await keyIdOf(amk);
    const secret = newRecoverySecret();
    const recovery = await sealRecovery(amk, keyId, secret);
    const send = async (deviceId: string) => this.deps.client.createKey({ keyId, recovery, wrappedKey: await wrapAmk(amk, keyId, deviceId, identity.publicKey) });
    try {
      await send(me.id);
    } catch (err) {
      if (!isApi(err, 409, 'no_device')) throw err;
      // this device's request was gone (removed or expired): ask again, once
      me = await this.register();
      await send(me.id);
    }
    await saveKey(userId, keyId, amk, this.db);
    this.identity = (await setTrustedKey(userId, keyId, this.db)) ?? this.identity;
    this.ring = await keyRing(amk, keyId);
    return recoveryText(secret);
  }

  setup(): Promise<{ recoveryKey: string }> {
    return this.exclusive(async () => {
      this.requireUser();
      let recoveryKey: string;
      try {
        recoveryKey = await this.createKey();
      } catch (err) {
        if (isApi(err, 409, 'key_exists')) {
          // another device set up first: this one asks to join instead (its request is in already)
          await this.refresh();
          throw new ApiError(409, 'key_exists', 'Your account already has a key. Approve this device on one of your other devices, or use your recovery key.');
        }
        throw err;
      }
      await this.refresh();
      return { recoveryKey };
    });
  }

  join(): Promise<void> {
    return this.exclusive(async () => {
      const userId = this.requireUser();
      if (this._state.phase === 'ready') return;
      if (this._state.phase === 'reset') {
        // the person confirmed on this device: the old key goes, this device asks again like a new one
        this.ring = undefined;
        await clearKey(this.db);
        this.identity = (await setTrustedKey(userId, undefined, this.db)) ?? this.identity;
        await this.catalog.forgetPublished();
        await this.catalog.removeAllRemote();
        this.pairings.stop();
        this.pairings.forgetRecords();
        this.set({ resetBy: undefined, resetAt: undefined });
      }
      let me = this._state.me;
      // an approved row whose key this device cannot open (and does not hold): start again with a new request
      if (me && me.status === 'approved' && !this.ring) {
        this.hub.stop();
        await this.deps.client.remove(me.id).catch(() => undefined);
        this.set({ me: undefined });
        me = undefined;
      }
      // this device's row from an earlier session: take it back (with proof) before asking with a new one
      if (!me && this.identity?.deviceId) {
        const list = await this.deps.client.list();
        const row = list.devices.find((d) => d.id === this.identity!.deviceId && d.publicKey === this.identity!.publicKey);
        if (row) {
          try {
            me = await this.rebind(row);
            this.set({ me });
          } catch (err) {
            if (!isApi(err, 404) && !isApi(err, 409, 'device_key_mismatch')) throw err;
          }
        }
      }
      me = await this.ensureRegistered();
      // this device holds the account key: it approves itself with it (no pairing needed)
      if (this.ring && me.status === 'pending') await this.selfApprove(me);
      await this.refresh();
    });
  }

  recover(recoveryKey: string): Promise<void> {
    return this.exclusive(async () => {
      const userId = this.requireUser();
      const secret = parseRecoveryText(recoveryKey);
      let blob;
      try {
        blob = await this.deps.client.getKey();
      } catch (err) {
        if (isApi(err, 404)) throw new ApiError(404, 'no_key', 'Your account has no key yet. Set up Your devices on this device.');
        throw err;
      }
      const amk = await openRecovery(blob.recovery, blob.keyId, secret);
      let me = await this.ensureRegistered();
      const send = async (deviceId: string) => this.deps.client.recover(await wrapAmk(amk, blob.keyId, deviceId, this.identity!.publicKey));
      try {
        await send(me.id);
      } catch (err) {
        if (!isApi(err, 409, 'no_device')) throw err;
        me = await this.register();
        await send(me.id);
      }
      await saveKey(userId, blob.keyId, amk, this.db);
      this.identity = (await setTrustedKey(userId, blob.keyId, this.db)) ?? this.identity;
      this.ring = await keyRing(amk, blob.keyId);
      this.pairNote = undefined;
      this.pairings.stop();
      this.pairings.forgetRecords();
      await this.refresh();
    });
  }

  cancelJoin(): Promise<void> {
    return this.exclusive(async () => {
      this.requireUser();
      const me = this._state.me;
      if (me) {
        try {
          await this.deps.client.remove(me.id);
        } catch (err) {
          if (!isApi(err, 404)) throw err;
        }
      }
      await this.forgetThisDevice();
      await this.refresh();
    });
  }

  async pair(deviceId: string): Promise<void> {
    this.requireRing();
    const d = this._state.devices.find((x) => x.id === deviceId);
    if (!d || d.status !== 'pending') throw new Error('That device is not asking to join any more');
    await this.pairings.start(d.id, d.publicKey);
  }

  cancelPair(deviceId: string): void {
    this.pairings.cancel(deviceId);
  }

  approve(deviceId: string): Promise<void> {
    return this.exclusive(async () => {
      const ring = this.requireRing();
      const identity = this.identity;
      const d = this._state.devices.find((x) => x.id === deviceId);
      if (!d) throw new Error('That device is not asking to join any more');
      if (d.status === 'approved') {
        this.pairings.done(deviceId);
        return;
      }
      const p = this.pairings.approval(deviceId);
      if (!identity?.deviceId || !p) throw new Error('Wait until the code shows on both devices, then approve.');
      if (p.pn !== d.publicKey) throw new Error(`${d.name}'s request changed. Start the approval again.`);
      const macKey = await pairMacKey(identity.privateJwk, p.pn, p.pid, p.ra, p.rn);
      await this.deps.client.approve(d.id, await wrapAmkPaired(ring.amk, ring.keyId, d.id, p.pn, { by: identity.deviceId, pid: p.pid, macKey }));
      this.pairings.done(deviceId);
      await this.refresh();
    });
  }

  deny(deviceId: string): Promise<void> {
    return this.exclusive(async () => {
      this.requireUser();
      await this.deps.client.deny(deviceId);
      this.pairings.done(deviceId);
      await this.refresh();
    });
  }

  rename(deviceId: string, name: string): Promise<void> {
    return this.exclusive(async () => {
      this.requireUser();
      const clean = name.trim().replace(/\s+/g, ' ');
      if (!clean) throw new Error('Give the device a name');
      if (clean.length > 60) throw new Error('Use at most 60 characters');
      await this.deps.client.update(deviceId, { name: clean });
      this.set({
        devices: this._state.devices.map((d) => (d.id === deviceId ? { ...d, name: clean } : d)),
        me: this._state.me?.id === deviceId ? { ...this._state.me, name: clean } : this._state.me,
      });
      await this.refresh();
    });
  }

  remove(deviceId: string): Promise<void> {
    return this.exclusive(async () => {
      this.requireUser();
      const self = deviceId === this._state.me?.id || deviceId === this.identity?.deviceId;
      try {
        await this.deps.client.remove(deviceId);
      } catch (err) {
        if (!isApi(err, 404)) throw err;
      }
      if (self) await this.forgetThisDevice();
      await this.refresh();
    });
  }

  setServing(on: boolean): Promise<void> {
    return this.exclusive(async () => {
      this.requireUser();
      const me = this._state.me;
      if (!me) throw new Error('Set up this device first');
      if (on && !this.canServe()) throw new Error('Only the desktop app and the Android app can share music');
      await this.deps.client.update(me.id, { serves: on });
      this.set({ me: { ...me, serves: on } });
      if (!on) await this.catalog.unpublish();
      await this.refresh();
    });
  }

  newRecoveryKey(): Promise<string> {
    return this.exclusive(async () => {
      const ring = this.requireRing();
      const secret = newRecoverySecret();
      await this.deps.client.putRecovery({ keyId: ring.keyId, recovery: await sealRecovery(ring.amk, ring.keyId, secret) });
      return recoveryText(secret);
    });
  }

  resetKey(): Promise<{ recoveryKey: string }> {
    return this.exclusive(async () => {
      const userId = this.requireUser();
      // a refresh in the middle (the hub's "the list changed") must not take this for a reset from elsewhere
      this.keyChanging = true;
      let recoveryKey: string;
      try {
        await this.deps.client.deleteKey();
        // the old key, its catalogs and every song of the other devices go; this device makes the new key
        this.ring = undefined;
        await clearKey(this.db);
        this.identity = (await setTrustedKey(userId, undefined, this.db)) ?? this.identity;
        this.pairings.stop();
        this.pairings.forgetRecords();
        await this.catalog.forgetPublished();
        await this.catalog.removeAllRemote();
        recoveryKey = await this.createKey();
      } finally {
        this.keyChanging = false;
      }
      await this.refresh();
      return { recoveryKey };
    });
  }

  /** online as the hub says (the server's list while the hub is not connected) */
  isOnline(deviceId: string): boolean {
    return Boolean(this._state.devices.find((x) => x.id === deviceId)?.online);
  }

  deviceName(deviceId: string): string | undefined {
    return this._state.devices.find((d) => d.id === deviceId)?.name;
  }

  // ---- for C2 (links and streaming) -------------------------------------------------------------------------------------

  /** Opens a sealed signal from another device (see Hub.openSignal). */
  openSignal(from: string, data: string): Promise<OpenedSignal | undefined> {
    return this.hub.openSignal(from, data);
  }

  localSong(songId: string): Promise<Track | undefined> {
    return this.catalog.localSong(songId);
  }

  localArt(artKey: string): Promise<Blob | undefined> {
    return this.catalog.localArt(artKey);
  }

  /** C2's fetchArt: fills covers of remote songs after a pull */
  setArtFetcher(fn: ArtFetcher | undefined): void {
    this.catalog.setArtFetcher(fn);
    if (fn && this._state.phase === 'ready') {
      for (const d of this._state.devices) if (d.online && d.id !== this._state.me?.id) void this.catalog.retryArt(d.id);
    }
  }
}
