// Your devices: the shared shapes between the server API, the device key and catalog code (C1), the links and
// streaming code (C2), the native bridges and the UI. Contract: .work/device-share.md. Small edits only.

export type AccountDevicePlatform = 'desktop' | 'android' | 'web' | 'ios';

/** A device of the account, as GET /api/devices lists it. */
export interface AccountDevice {
  id: string;
  name: string;
  platform: AccountDevicePlatform;
  status: 'pending' | 'approved';
  /** shares its music (desktop and Android only) */
  serves: boolean;
  online: boolean;
  lastSeenAt?: number;
  createdAt: number;
  approvedAt?: number;
  /** when it asked to join (pending devices) */
  requestedAt?: number;
  /** raw P-256 public key, base64url */
  publicKey: string;
  catalog?: { rev: number; count: number; size: number; updatedAt: number };
  /** marked by a Start over (until approved again): the device id that started it (null: a session without a device) */
  resetBy?: string | null;
  resetAt?: number;
}

export interface DevicesListResponse {
  /** the device of this session (null: this device has not set up or connected yet) */
  me: string | null;
  /** resetBy/resetAt: the key was made after a Start over */
  key: { id: string; createdAt: number; resetBy?: string | null; resetAt?: number } | null;
  /** the newest Start over mark of the account's devices (also while there is no key) */
  reset?: { by: string | null; at: number } | null;
  /** the server relays when a direct connection fails */
  relay: boolean;
  devices: AccountDevice[];
}

export interface SocketTicket {
  ticket: string;
  path: string;
  iceServers: RTCIceServer[];
  relay: boolean;
}

/**
 * Where this device stands:
 * signed-out (no account), unsupported (no WebCrypto or WebRTC here), loading, off (the account has no key: set up),
 * join (the account has a key, this device is not connected: connect), pending (asked, waits for approval or the
 * recovery key), ready (has the key), reset (this device held the account key and the server now names another one,
 * after a Start over or from a server that should not: it stays disconnected until the person connects it again here),
 * error.
 */
export type DevicesPhase = 'signed-out' | 'unsupported' | 'loading' | 'off' | 'join' | 'pending' | 'ready' | 'reset' | 'error';

/** Why a pairing stopped (the other device's abort, the hub's refusal, or this side). */
export type DevicePairProblem =
  | 'busy'
  | 'key_mismatch'
  | 'bad_commit'
  | 'timeout'
  | 'cancelled'
  | 'not_pending'
  | 'failed'
  | 'offline'
  | 'not_allowed'
  | 'limit'
  | 'not_connected';

/** On a device with the key: approving one pending device (pairing.ts). Approve only once `stage` is 'code'. */
export interface DeviceApproval {
  deviceId: string;
  /** connecting: waiting for the other device; code: both screens show `code`; offline / failed: see `problem` */
  stage: 'connecting' | 'code' | 'offline' | 'failed';
  /** 6 digits, '482 913' */
  code?: string;
  problem?: DevicePairProblem;
}

/** On a pending device: the pairing an approving device runs with it. */
export interface DevicePairing {
  /** the approving device */
  from: string;
  /** checking: keys exchanged, waiting for the code; code: `code` shows */
  stage: 'checking' | 'code';
  code?: string;
}

export interface DevicesState {
  phase: DevicesPhase;
  /** this device's row (pending or approved) */
  me?: AccountDevice;
  /** every device of the account, this one included, as the server lists them (online kept live by the hub) */
  devices: AccountDevice[];
  /** the hub socket is open */
  connected: boolean;
  /** pending: the pairing an approving device runs with this one (its code shows on both) */
  pairing?: DevicePairing;
  /** pending: why the last pairing or approval did not work, in plain words */
  pairingError?: string;
  /** ready: the pending devices this one is approving, by id */
  approvals?: Record<string, DeviceApproval>;
  /** reset: the name of the device that started over (undefined: not known) and when */
  resetBy?: string;
  resetAt?: number;
  /** a signal failed only the time test: how far off the clock is (state.error says it) */
  clockOffMinutes?: number;
  relay: boolean;
  /** this device can share its music (desktop or Android app) */
  canServe: boolean;
  /** songs in this device's published catalog (0 when not sharing) */
  sharedSongs: number;
  /** songs being sent to other devices right now */
  activeStreams: number;
  error?: string;
}

/** The `devices` singleton (core/devices/index.ts). Every method throws ApiError / Error with a readable message. */
export interface DevicesApi {
  readonly state: DevicesState;
  on(event: 'change', cb: (s: DevicesState) => void): () => void;
  /** after sign-in (idempotent); stop() at sign-out */
  start(): Promise<void>;
  stop(): void;
  /** GET /api/devices again */
  refresh(): Promise<void>;
  /** first device: makes the account key, approves this device; returns the recovery key text to show once */
  setup(): Promise<{ recoveryKey: string }>;
  /** asks to join (pending; an approving device pairs with it, the code is in state.pairing); also "Connect this
   * device again" after a reset */
  join(): Promise<void>;
  /** opens the key with the recovery key and approves this device */
  recover(recoveryKey: string): Promise<void>;
  /** leaves the pending state (removes this device's request) */
  cancelJoin(): Promise<void>;
  /** starts (or keeps) the pairing with a pending device; state.approvals[deviceId] shows how it goes */
  pair(deviceId: string): Promise<void>;
  /** the person closed the approval: the other device stops showing the code */
  cancelPair(deviceId: string): void;
  /** only once state.approvals[deviceId].stage is 'code' (the person compared the codes) */
  approve(deviceId: string): Promise<void>;
  deny(deviceId: string): Promise<void>;
  rename(deviceId: string, name: string): Promise<void>;
  /** removes a device (this one too: then this device is no longer connected) */
  remove(deviceId: string): Promise<void>;
  setServing(on: boolean): Promise<void>;
  /** replaces the recovery key; returns the new text to show once */
  newRecoveryKey(): Promise<string>;
  /** Start over: a new key; every other device approves again. Returns the new recovery key. */
  resetKey(): Promise<{ recoveryKey: string }>;
  isOnline(deviceId: string): boolean;
  deviceName(deviceId: string): string | undefined;
}

/** One song in a device's catalog (short keys: catalogs can hold 50,000). */
export interface CatalogSong {
  /** the serving track's shareId: 's' + hash53(source + ':' + ref) when it was first published, then kept */
  id: string;
  /** title */
  t: string;
  /** artist */
  a: string;
  /** album */
  al: string;
  aa?: string;
  y?: number;
  g?: string;
  /** track and disc number */
  n?: number;
  d?: number;
  /** duration ms (0 = unknown) */
  ms: number;
  /** file size, mime type, file name */
  s: number;
  m: string;
  f: string;
  /** cover key (the serving device's artworkId), fetched over the link as a thumbnail */
  art?: string;
  /** added to the serving device's library (ms) */
  add: number;
}

export interface Catalog {
  v: 1;
  device: string;
  at: number;
  songs: CatalogSong[];
}

/** Hub events (core/devices/hub.ts). */
export interface DeviceHubEvents {
  open: { me: string; online: string[] };
  close: { code: number; reason: string };
  presence: { online: string[] };
  /** the device list changed on the server */
  devices: void;
  /** another device of the account stored synced data (lists, playlists, songs): pull now (it carries nothing) */
  sync: void;
  /** a sealed signal from another device of the account (open it with openSignal) */
  signal: { from: string; data: string };
  /** the same signal opened by the hub (checked: account key, this pair, 120 s window, nonce not seen), in order */
  opened: OpenedSignal;
  'signal-failed': { to: string; reason: 'offline' | 'not_allowed' };
  'relay-failed': { to: string; reason: 'off' | 'limit' | 'offline' };
  /** a relay frame from another device (first 16 bytes already stripped) */
  binary: { from: string; data: Uint8Array };
  /** this device was removed from the account's devices */
  removed: void;
  /** a pairing message (plaintext JSON, pairing.ts) from a device of the account */
  pair: { from: string; data: string };
  'pair-failed': { to: string; reason: string };
  /** a signal from `from` opened but failed only the time test: its clock and ours differ by skewMs (its ts - now) */
  clock: { from: string; skewMs: number };
}

/** What C2 needs from the hub. */
export interface DeviceHub {
  readonly connected: boolean;
  readonly me: string | undefined;
  /** from the last ticket */
  readonly iceServers: RTCIceServer[];
  readonly relay: boolean;
  online(deviceId: string): boolean;
  /** seals `payload` for `to` and sends it; false when the socket is closed */
  signal(to: string, payload: SignalPayload): Promise<boolean>;
  /** a relay frame to `to` (the hub adds the 16-byte target id) */
  sendBinary(to: string, data: Uint8Array): boolean;
  /** bytes the hub's socket still holds (relay senders count them as buffered) */
  readonly bufferedAmount?: number;
  on<K extends keyof DeviceHubEvents>(event: K, cb: (e: DeviceHubEvents[K]) => void): () => void;
  /** connect now (or check the open socket still answers): a request needs the hub (presence.ts) */
  wake?(): void;
}

/** Inside a sealed signal. `sid` = one link attempt. */
export type SignalPayload =
  | { kind: 'offer'; sid: string; sdp: string }
  | { kind: 'answer'; sid: string; sdp: string }
  | { kind: 'ice'; sid: string; candidate: RTCIceCandidateInit | null }
  | { kind: 'bye'; sid: string; reason: 'not-sharing' | 'closed' | 'busy' | 'failed' }
  /** alongside: the sid of the player's direct try that races this relay try (the serving device keeps it) */
  | { kind: 'relay-hello'; sid: string; epk: string; alongside?: string }
  | { kind: 'relay-ack'; sid: string; epk: string };

/** A sealed signal opened: the payload plus who sent it. */
export interface OpenedSignal {
  from: string;
  payload: SignalPayload;
}

/** One range request of a media element, from any bridge. `end` inclusive; undefined = to the end of the file. */
export interface RangeRequest {
  req: string;
  /** remote track ref: '<deviceId>/<songId>' */
  song: string;
  start: number;
  end?: number;
}

export interface RangeHead {
  total: number;
  start: number;
  end: number;
  mime: string;
}

/** Where handleRangeRequest writes. `chunk` may return a promise to slow the sender down. */
export interface RangeSink {
  head(info: RangeHead): void;
  chunk(bytes: Uint8Array): void | Promise<void>;
  end(): void;
  fail(code: string, message: string): void;
  /** bridges call this as their consumer reads (grants credit) */
  onConsumed?(cb: (bytes: number) => void): void;
}

/** Desktop preload: hostcasterDesktop.remote (see core/native/desktop.ts). */
export interface DesktopRemoteBridge {
  onRequest(cb: (r: RangeRequest) => void): () => void;
  head(req: string, info: RangeHead): void;
  chunk(req: string, bytes: Uint8Array): void;
  end(req: string): void;
  fail(req: string, code: string, message: string): void;
  onConsumed(cb: (e: { req: string; bytes: number }) => void): () => void;
  onCancel(cb: (e: { req: string }) => void): () => void;
}

/** remote track ref helpers live in core/devices/remoteTracks.ts: remoteTrackId(deviceId, songId), parseRemoteRef(ref) */
export const REMOTE_TRACK_PREFIX = 'rmt-';
export const REMOTE_ART_PREFIX = 'rart-';
