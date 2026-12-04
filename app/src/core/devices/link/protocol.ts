// Your devices: the link wire protocol (contract: .work/device-share.md, "App core > C2"). One binary message = one
// frame: u8 type, u32 request id (big-endian), payload. The same frames travel over the WebRTC data channel and the
// server relay (sealed there, see relay.ts). Request id 0 = the link itself (HELLO, PING, PONG).
// Version 2 adds FETCH (a request to a model on the serving device, core/devices/gateway.ts): FETCH {provider, method,
// path, headers, size, window}, then the request body as BODY frames (requester -> server, `size` bytes in all), the
// answer as RESP {status, headers} + DATA (within credit, as songs) + END, or ERROR. A peer says it can in HELLO
// (`features: ['fetch']`, `models`: it answers them right now); an older peer (no features) is never sent one (it would
// close the link on an unknown frame), the requester answers not_supported itself.

export const FRAME = {
  HELLO: 1,
  READ: 2,
  HEAD: 3,
  DATA: 4,
  END: 5,
  ERROR: 6,
  CANCEL: 7,
  CREDIT: 8,
  ART: 9,
  PING: 10,
  PONG: 11,
  FETCH: 12,
  BODY: 13,
  RESP: 14,
} as const;

export const PROTOCOL_VERSION = 2;
/** what this side of a link understands (HELLO features) */
export const FEATURES = ['fetch'] as const;
/** a FETCH's request body (audio for speech to text) */
export const MAX_FETCH_BODY = 25 * 1024 * 1024;
export const HEADER_BYTES = 5;
/** largest DATA payload; smaller when the data channel's maxMessageSize says so */
export const MAX_CHUNK = 64 * 1024;
/** credit a request starts with (bytes the sender may send before the receiver grants more) */
export const DEFAULT_WINDOW = 2 * 1024 * 1024;
/**
 * A song request (READ) without a window of its own starts with this much credit; as its consumer reads, the credit it
 * grants grows the window, up to READ_MAX_WINDOW. A song that is let go soon (a seek, a skip) has little on its way.
 */
export const READ_START_WINDOW = 256 * 1024;
export const READ_MAX_WINDOW = 2 * 1024 * 1024;
/**
 * The sender waits while the transport holds more than this, so a new song's HEAD or a seek waits behind at most this
 * much (plus a chunk) of other bytes on the one ordered channel ...
 */
export const BUFFER_HIGH = 256 * 1024;
/** ... until it is down to this (enough left to keep a fast connection busy while the sender adds more) */
export const BUFFER_LOW = 128 * 1024;
/** largest window a reader may ask for (keeps a peer from asking the sender to buffer without end) */
export const MAX_WINDOW = 16 * 1024 * 1024;
const MAX_REQ = 0xffff_ffff;

/** ERROR codes on the wire */
export type LinkErrorCode =
  | 'not_found'
  | 'not_sharing'
  | 'busy'
  | 'read_failed'
  | 'bad_range'
  // FETCH (v2): the other device does not answer them / may not for this device or provider / a request it does not
  // take / over a limit / the model could not be reached from there / no answer in time
  | 'not_supported'
  | 'not_allowed'
  | 'bad_request'
  | 'too_large'
  | 'upstream_failed'
  | 'timeout'
  // the serving device's file did not answer in time (a music folder on a slow or sleeping network drive); an older
  // peer reads it as read_failed
  | 'read_timeout';
export const LINK_ERROR_CODES: readonly LinkErrorCode[] = [
  'not_found',
  'not_sharing',
  'busy',
  'read_failed',
  'bad_range',
  'not_supported',
  'not_allowed',
  'bad_request',
  'too_large',
  'upstream_failed',
  'timeout',
  'read_timeout',
];

export interface HelloBody {
  v: number;
  /** the sender's device id */
  device: string;
  /** the sender shares its music right now */
  serves: boolean;
  /** v2: what the sender understands ('fetch') */
  features?: string[];
  /** v2: the sender answers FETCH for the models that run on it right now */
  models?: boolean;
}

export type FetchProviderKind = 'brain' | 'voice' | 'stt';
export type FetchMethod = 'GET' | 'POST';

/** FETCH: a request to one of the serving device's own model providers (the URL and the key are the serving side's). */
export interface FetchBody {
  provider: { kind: FetchProviderKind; id: string };
  method: FetchMethod;
  /** relative to the provider's base URL ('chat/completions'), or from its origin ('/api/tags'); may carry a query */
  path: string;
  /** content-type and accept only (the serving side drops anything else) */
  headers: Record<string, string>;
  /** bytes of request body that follow as BODY frames */
  size: number;
  /** initial credit for the answer */
  window: number;
}

/** RESP: the model's answer status and headers (then DATA, END) */
export interface RespBody {
  status: number;
  headers: Record<string, string>;
}

export interface ReadBody {
  /** the serving device's catalog song id */
  song: string;
  start: number;
  /** inclusive; undefined = to the end of the file */
  end?: number;
  /** initial credit in bytes */
  window: number;
}

export interface HeadBody {
  total: number;
  start: number;
  end: number;
  mime: string;
}

export interface ErrorBody {
  code: LinkErrorCode;
  message: string;
}

export interface ArtBody {
  /** cover key from the catalog (CatalogSong.art) */
  art: string;
  window?: number;
}

export type Frame =
  | { type: 'hello'; req: number; body: HelloBody }
  | { type: 'read'; req: number; body: ReadBody }
  | { type: 'head'; req: number; body: HeadBody }
  | { type: 'data'; req: number; data: Uint8Array }
  | { type: 'end'; req: number }
  | { type: 'error'; req: number; body: ErrorBody }
  | { type: 'cancel'; req: number }
  | { type: 'credit'; req: number; bytes: number }
  | { type: 'art'; req: number; body: ArtBody }
  | { type: 'ping'; req: number }
  | { type: 'pong'; req: number }
  | { type: 'fetch'; req: number; body: FetchBody }
  | { type: 'body'; req: number; data: Uint8Array }
  | { type: 'resp'; req: number; body: RespBody };

export type FrameType = Frame['type'];

const CODE: Record<FrameType, number> = {
  hello: FRAME.HELLO,
  read: FRAME.READ,
  head: FRAME.HEAD,
  data: FRAME.DATA,
  end: FRAME.END,
  error: FRAME.ERROR,
  cancel: FRAME.CANCEL,
  credit: FRAME.CREDIT,
  art: FRAME.ART,
  ping: FRAME.PING,
  pong: FRAME.PONG,
  fetch: FRAME.FETCH,
  body: FRAME.BODY,
  resp: FRAME.RESP,
};
const NAME = new Map<number, FrameType>(Object.entries(CODE).map(([k, v]) => [v, k as FrameType]));

/** A frame that breaks the protocol: the link closes. */
export class ProtocolError extends Error {
  override name = 'ProtocolError';
}

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });
const EMPTY = new Uint8Array(0);

function payloadOf(f: Frame): Uint8Array {
  switch (f.type) {
    case 'hello':
    case 'read':
    case 'head':
    case 'error':
    case 'art':
    case 'fetch':
    case 'resp':
      return te.encode(JSON.stringify(f.body));
    case 'data':
    case 'body':
      return f.data;
    case 'credit': {
      const out = new Uint8Array(4);
      new DataView(out.buffer).setUint32(0, Math.min(MAX_REQ, Math.max(0, Math.floor(f.bytes))), false);
      return out;
    }
    case 'end':
    case 'cancel':
    case 'ping':
    case 'pong':
      return EMPTY;
  }
}

export function encodeFrame(f: Frame): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(f.req) || f.req < 0 || f.req > MAX_REQ) throw new ProtocolError(`Bad request id ${f.req}`);
  const payload = payloadOf(f);
  const out = new Uint8Array(HEADER_BYTES + payload.length);
  out[0] = CODE[f.type];
  new DataView(out.buffer).setUint32(1, f.req, false);
  out.set(payload, HEADER_BYTES);
  return out;
}

/** DATA without building a Frame object (the hot path): one copy of `bytes`. */
export function encodeData(req: number, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER_BYTES + bytes.length);
  out[0] = FRAME.DATA;
  new DataView(out.buffer).setUint32(1, req, false);
  out.set(bytes, HEADER_BYTES);
  return out;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isText = (s: unknown, max = 512): s is string => typeof s === 'string' && s.length <= max;

function json(bytes: Uint8Array): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(td.decode(bytes));
  } catch {
    throw new ProtocolError('Frame body is not JSON');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ProtocolError('Frame body is not an object');
  return v as Record<string, unknown>;
}

/** a small map of header names to values (FETCH, RESP) */
function headerMap(v: unknown, max: number): Record<string, string> | undefined {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > max) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of entries) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(k) || !isText(x, 2048)) return undefined;
    out[k.toLowerCase()] = x;
  }
  return out;
}

const PROVIDER_KINDS: readonly string[] = ['brain', 'voice', 'stt'];

function bad(what: string): never {
  throw new ProtocolError(`Bad ${what} frame`);
}

/** Parses one frame; throws ProtocolError when it is not one. DATA keeps a view into `bytes` (no copy). */
export function decodeFrame(bytes: Uint8Array): Frame {
  if (bytes.length < HEADER_BYTES) throw new ProtocolError('Frame too short');
  const type = NAME.get(bytes[0]!);
  if (!type) throw new ProtocolError(`Unknown frame type ${bytes[0]}`);
  const req = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1, false);
  const payload = bytes.subarray(HEADER_BYTES);
  switch (type) {
    case 'hello': {
      const b = json(payload);
      if (!isCount(b.v) || !isText(b.device, 128) || typeof b.serves !== 'boolean') bad(type);
      const body: HelloBody = { v: b.v, device: b.device, serves: b.serves };
      if (Array.isArray(b.features)) body.features = b.features.filter((x): x is string => isText(x, 32)).slice(0, 16);
      if (typeof b.models === 'boolean') body.models = b.models;
      return { type, req, body };
    }
    case 'fetch': {
      const b = json(payload);
      const p = b.provider as { kind?: unknown; id?: unknown } | undefined;
      const headers = headerMap(b.headers, 16);
      if (
        !p ||
        typeof p !== 'object' ||
        !PROVIDER_KINDS.includes(p.kind as string) ||
        !isText(p.id, 128) ||
        !p.id ||
        (b.method !== 'GET' && b.method !== 'POST') ||
        !isText(b.path, 1024) ||
        !b.path ||
        !headers ||
        !isCount(b.size) ||
        !isCount(b.window)
      )
        bad(type);
      return {
        type,
        req,
        body: { provider: { kind: p.kind as FetchProviderKind, id: p.id }, method: b.method, path: b.path, headers, size: b.size, window: b.window },
      };
    }
    case 'resp': {
      const b = json(payload);
      const headers = headerMap(b.headers, 32);
      if (!Number.isInteger(b.status) || (b.status as number) < 100 || (b.status as number) > 599 || !headers) bad(type);
      return { type, req, body: { status: b.status as number, headers } };
    }
    case 'read': {
      const b = json(payload);
      if (!isText(b.song, 128) || !isCount(b.start) || (b.end !== undefined && b.end !== null && !isCount(b.end)) || !isCount(b.window)) bad(type);
      const body: ReadBody = { song: b.song, start: b.start, window: b.window };
      if (isCount(b.end)) body.end = b.end;
      return { type, req, body };
    }
    case 'head': {
      const b = json(payload);
      if (!isCount(b.total) || !isCount(b.start) || !isCount(b.end) || !isText(b.mime, 128)) bad(type);
      return { type, req, body: { total: b.total, start: b.start, end: b.end, mime: b.mime } };
    }
    case 'error': {
      const b = json(payload);
      const code = LINK_ERROR_CODES.includes(b.code as LinkErrorCode) ? (b.code as LinkErrorCode) : 'read_failed';
      return { type, req, body: { code, message: isText(b.message, 1000) ? b.message : 'The other device could not answer' } };
    }
    case 'art': {
      const b = json(payload);
      if (!isText(b.art, 256) || (b.window !== undefined && !isCount(b.window))) bad(type);
      return { type, req, body: isCount(b.window) ? { art: b.art, window: b.window } : { art: b.art } };
    }
    case 'credit':
      if (payload.length !== 4) bad(type);
      return { type, req, bytes: new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, false) };
    case 'data':
    case 'body':
      return { type, req, data: payload } as Frame;
    case 'end':
    case 'cancel':
    case 'ping':
    case 'pong':
      return { type, req };
  }
}

/** DATA payload size for a transport that takes messages of at most `maxMessageSize` bytes (0/NaN = unknown). */
export function chunkSizeFor(maxMessageSize: number | null | undefined): number {
  const max = typeof maxMessageSize === 'number' && maxMessageSize > HEADER_BYTES ? maxMessageSize : Infinity;
  return Math.max(1, Math.min(MAX_CHUNK, max - HEADER_BYTES));
}

/** A read's window, kept within reason. */
export function clampWindow(n: number | undefined): number {
  return Math.max(1, Math.min(MAX_WINDOW, Number.isSafeInteger(n) && n! > 0 ? n! : DEFAULT_WINDOW));
}
