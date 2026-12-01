// Your devices: the account music key (AMK) and everything sealed with it. Exact formats: .work/device-share.md,
// "Crypto" (tests pin them). WebCrypto only. All base64 is base64url without padding.
//
// - AMK: 32 random bytes; keyId = b64(HMAC-SHA-256(AMK, 'hc-key-id'))[0..22].
// - K(purpose) = HKDF-SHA-256(AMK, salt 32 zero bytes, info 'hc-' + purpose) for catalog, signal, art, sync (locked
//   synced lists: core/api/syncLock.ts).
// - AES-GCM: 256-bit key, 12-byte IV, 128-bit tag; sealed = iv || ciphertext+tag.
// - wrap (approve, recover, setup): ephemeral ECDH P-256 to the device's public key, HKDF(shared, salt deviceId,
//   info 'hc-wrap'), aad 'hc-wrap|<deviceId>|<keyId>', JSON { v: 1, epk, box }. An approval adds a MAC from the pairing
//   (pairing.ts): { v: 2, epk, box, by, pid, mac }, mac = HMAC(K(pair-mac), epk + '.' + box).
// - pairing (pairing.ts): commit SHA-256('hc-pair-c' || pid || P_A || P_N || r_A), code SHA-256('hc-pair-code' || pid
//   || P_A || P_N || r_A || r_N) -> 6 digits, MAC key HKDF(ECDH(A, N), salt pid, info 'hc-pair-mac' || SHA-256(r_A || r_N)).
// - rebind proof: HMAC(HKDF(ECDH(device, serverKey), salt te(challenge id), info 'hc-rebind'), te(deviceId)).
// - recovery: HKDF(15 bytes, salt 'hc-recovery-salt', info 'hc-recovery'), aad 'hc-recovery|<keyId>'.
// - catalog: AES-GCM(K(catalog), gzip(JSON) | JSON, aad 'hc-catalog|<deviceId>|<rev>').
// - signal: AES-GCM(K(signal), JSON + ts + nonce, aad 'hc-signal|<from>|<to>'), 120 s window, nonces once.
// - relay: HKDF(ECDH(epk...), salt sid, info 'hc-relay'); IV = u32 direction || u64 counter.
import type { Catalog, SignalPayload } from './types';

/** Bytes WebCrypto accepts (an ArrayBuffer-backed view). */
export type Bytes = Uint8Array<ArrayBuffer>;

const te = (s: string): Bytes => new TextEncoder().encode(s) as Bytes;
const td = new TextDecoder();
const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('This browser cannot encrypt here (it needs https)');
  return s;
};

export const randomBytes = (n: number): Bytes => globalThis.crypto.getRandomValues(new Uint8Array(n));

/** WebCrypto is here (not on plain http pages of a LAN server). */
export const cryptoSupported = (): boolean => Boolean(globalThis.crypto?.subtle && globalThis.crypto.getRandomValues);

// ---- base64url ------------------------------------------------------------------------------------------------------

const CHUNK = 3 * 8190; // a multiple of 3: no padding inside the stream

export function b64u(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    // a typed array works as apply()'s argument list (CHUNK stays far below every engine's argument limit)
    parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[])));
  }
  return parts.join('').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64u(text: string): Bytes {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new Error('Not base64url');
  const std = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---- primitives -----------------------------------------------------------------------------------------------------

const ZERO_SALT = new Uint8Array(32);

/** HKDF-SHA-256 -> an AES-GCM 256 key. */
export async function hkdfAesKey(ikm: Uint8Array, salt: Uint8Array, info: string): Promise<CryptoKey> {
  const base = await subtle().importKey('raw', copy(ikm), 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: copy(salt), info: te(info) }, base, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/** HKDF-SHA-256 (32 bytes out) -> an HMAC-SHA-256 key. */
export async function hkdfHmacKey(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<CryptoKey> {
  const base = await subtle().importKey('raw', copy(ikm), 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: copy(salt), info: copy(info) }, base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, [
    'sign',
    'verify',
  ]);
}

export async function sha256(...parts: Uint8Array[]): Promise<Bytes> {
  return new Uint8Array(await subtle().digest('SHA-256', concat(...parts)));
}

export async function hmacSign(key: CryptoKey, data: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle().sign('HMAC', key, copy(data)));
}

/** constant-time compare of two base64url texts (MACs, commitments) */
export function sameText(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export { concat as concatBytes, te as textBytes };

/** A copy as an ArrayBuffer-backed view (WebCrypto refuses SharedArrayBuffer views). */
const copy = (u: Uint8Array): Bytes => new Uint8Array(u) as Bytes;

/** iv || ciphertext+tag */
export async function aesSeal(key: CryptoKey, plain: Uint8Array, aad: string, iv: Bytes = randomBytes(12)): Promise<Bytes> {
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: te(aad), tagLength: 128 }, key, copy(plain));
  return concat(iv, new Uint8Array(ct));
}

export async function aesOpen(key: CryptoKey, sealed: Uint8Array, aad: string): Promise<Bytes> {
  if (sealed.length < 12 + 16) throw new Error('Sealed data is too short');
  const plain = await subtle().decrypt(
    { name: 'AES-GCM', iv: copy(sealed.subarray(0, 12)), additionalData: te(aad), tagLength: 128 },
    key,
    copy(sealed.subarray(12)),
  );
  return new Uint8Array(plain);
}

// ---- the account music key ------------------------------------------------------------------------------------------

export type KeyPurpose = 'catalog' | 'signal' | 'art' | 'sync';

export const newAmk = (): Bytes => randomBytes(32);

export async function keyIdOf(amk: Uint8Array): Promise<string> {
  const k = await subtle().importKey('raw', copy(amk), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await subtle().sign('HMAC', k, te('hc-key-id')))).slice(0, 22);
}

export const purposeKey = (amk: Uint8Array, purpose: KeyPurpose): Promise<CryptoKey> => hkdfAesKey(amk, ZERO_SALT, `hc-${purpose}`);

/** The AMK opened for use: its id and the purpose keys. */
export interface KeyRing {
  keyId: string;
  amk: Bytes;
  catalog: CryptoKey;
  signal: CryptoKey;
  art: CryptoKey;
}

export async function keyRing(amk: Uint8Array, keyId?: string): Promise<KeyRing> {
  if (amk.length !== 32) throw new Error('The account music key must be 32 bytes');
  const id = await keyIdOf(amk);
  if (keyId !== undefined && keyId !== id) throw new Error('This key is not your account key');
  const [catalog, signal, art] = await Promise.all([purposeKey(amk, 'catalog'), purposeKey(amk, 'signal'), purposeKey(amk, 'art')]);
  return { keyId: id, amk: copy(amk), catalog, signal, art };
}

// ---- device key pairs and wrapping ----------------------------------------------------------------------------------

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;

export interface DeviceKeyPair {
  privateJwk: JsonWebKey;
  /** raw uncompressed point (65 bytes), base64url */
  publicKey: string;
}

export async function newDeviceKeyPair(): Promise<DeviceKeyPair> {
  const pair = (await subtle().generateKey(P256, true, ['deriveBits'])) as CryptoKeyPair;
  const [privateJwk, raw] = await Promise.all([subtle().exportKey('jwk', pair.privateKey), subtle().exportKey('raw', pair.publicKey)]);
  return { privateJwk, publicKey: b64u(new Uint8Array(raw)) };
}

export const importPrivateKey = (jwk: JsonWebKey): Promise<CryptoKey> => subtle().importKey('jwk', jwk, P256, false, ['deriveBits']);

export function importPublicKey(publicKey: string): Promise<CryptoKey> {
  const raw = fromB64u(publicKey);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('Not a P-256 public key');
  return subtle().importKey('raw', raw, P256, true, []);
}

async function ecdh(privateKey: CryptoKey, publicKey: CryptoKey): Promise<Bytes> {
  return new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
}

/** ECDH (the 32-byte x) of a device's private key and another public key (raw base64url). */
export async function ecdhWith(privateKey: CryptoKey | JsonWebKey, publicKey: string): Promise<Bytes> {
  const priv = privateKey instanceof CryptoKey ? privateKey : await importPrivateKey(privateKey);
  return ecdh(priv, await importPublicKey(publicKey));
}

/** a raw P-256 public key (65 bytes, 0x04 ...) in base64url */
export function isPublicKeyText(publicKey: unknown): publicKey is string {
  if (typeof publicKey !== 'string' || publicKey.length !== 87) return false;
  try {
    const raw = fromB64u(publicKey);
    return raw.length === 65 && raw[0] === 4;
  } catch {
    return false;
  }
}

/** An ephemeral P-256 pair (wrapping, relay sessions); `epk` = its raw public key, base64url. */
export async function ephemeralPair(): Promise<{ privateKey: CryptoKey; epk: string }> {
  const pair = (await subtle().generateKey(P256, true, ['deriveBits'])) as CryptoKeyPair;
  return { privateKey: pair.privateKey, epk: b64u(new Uint8Array(await subtle().exportKey('raw', pair.publicKey))) };
}

const wrapAad = (deviceId: string, keyId: string) => `hc-wrap|${deviceId}|${keyId}`;

/** The AMK sealed for one device (its public key): the `wrappedKey` JSON string the server stores. */
export async function wrapAmk(amk: Uint8Array, keyId: string, deviceId: string, devicePublicKey: string): Promise<string> {
  return JSON.stringify({ v: 1, ...(await wrapBox(amk, keyId, deviceId, devicePublicKey)) });
}

async function wrapBox(amk: Uint8Array, keyId: string, deviceId: string, devicePublicKey: string): Promise<{ epk: string; box: string }> {
  const e = await ephemeralPair();
  const shared = await ecdh(e.privateKey, await importPublicKey(devicePublicKey));
  const k = await hkdfAesKey(shared, te(deviceId), 'hc-wrap');
  const box = await aesSeal(k, amk, wrapAad(deviceId, keyId));
  return { epk: e.epk, box: b64u(box) };
}

/** what the MAC of an approval covers: epk + '.' + box */
export const wrapMacInput = (epk: string, box: string): Bytes => te(`${epk}.${box}`);

/**
 * The AMK wrapped for a device approved through a pairing (pairing.ts): v1's box plus `by` (the approving device),
 * `pid` and `mac` = b64(HMAC-SHA-256(macKey, epk + '.' + box)), so the new device can tell the device it compared codes
 * with made it (the server cannot).
 */
export async function wrapAmkPaired(
  amk: Uint8Array,
  keyId: string,
  deviceId: string,
  devicePublicKey: string,
  pairing: { by: string; pid: string; macKey: CryptoKey },
): Promise<string> {
  const { epk, box } = await wrapBox(amk, keyId, deviceId, devicePublicKey);
  const mac = b64u(await hmacSign(pairing.macKey, wrapMacInput(epk, box)));
  return JSON.stringify({ v: 2, epk, box, by: pairing.by, pid: pairing.pid, mac });
}

export interface WrappedKey {
  v: 1 | 2;
  epk: string;
  box: string;
  /** v2: the approving device, the pairing and its MAC */
  by?: string;
  pid?: string;
  mac?: string;
}

/** Reads a wrappedKey JSON string (throws on anything else). */
export function parseWrappedKey(wrapped: string): WrappedKey {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(wrapped) as Record<string, unknown>;
  } catch {
    throw new Error('The wrapped key is not readable');
  }
  if (!parsed || (parsed.v !== 1 && parsed.v !== 2) || typeof parsed.epk !== 'string' || typeof parsed.box !== 'string') throw new Error('Unknown wrapped key format');
  if (parsed.v === 2 && (typeof parsed.by !== 'string' || typeof parsed.pid !== 'string' || typeof parsed.mac !== 'string')) throw new Error('Unknown wrapped key format');
  const out: WrappedKey = { v: parsed.v, epk: parsed.epk, box: parsed.box };
  if (parsed.v === 2) Object.assign(out, { by: parsed.by, pid: parsed.pid, mac: parsed.mac });
  return out;
}

/** Opens a wrappedKey (v1 or v2; the MAC of a v2 is checked by the caller, pairing.ts) with this device's private key; checks the result is the key `keyId` names. */
export async function unwrapAmk(wrapped: string, deviceId: string, privateKey: CryptoKey | JsonWebKey, keyId: string): Promise<Bytes> {
  const parsed = parseWrappedKey(wrapped);
  const priv = privateKey instanceof CryptoKey ? privateKey : await importPrivateKey(privateKey);
  const shared = await ecdh(priv, await importPublicKey(parsed.epk));
  const k = await hkdfAesKey(shared, te(deviceId), 'hc-wrap');
  let amk: Bytes;
  try {
    amk = await aesOpen(k, fromB64u(parsed.box), wrapAad(deviceId, keyId));
  } catch {
    throw new Error('This device cannot open the key it was given');
  }
  if ((await keyIdOf(amk)) !== keyId) throw new Error('The key this device was given is not the account key');
  return amk;
}

// ---- recovery key ---------------------------------------------------------------------------------------------------

/** 15 random bytes = 120 bits (shown as Crockford base32, codes.ts). */
export const newRecoverySecret = (): Bytes => randomBytes(15);

const recoveryKey = (secret: Uint8Array) => {
  if (secret.length !== 15) throw new Error('A recovery key has 120 bits');
  return hkdfAesKey(secret, te('hc-recovery-salt'), 'hc-recovery');
};

export async function sealRecovery(amk: Uint8Array, keyId: string, secret: Uint8Array): Promise<string> {
  return b64u(await aesSeal(await recoveryKey(secret), amk, `hc-recovery|${keyId}`));
}

/** Opens the account's recovery blob; a wrong recovery key fails (the GCM tag), so does a key that is not `keyId`. */
export async function openRecovery(recovery: string, keyId: string, secret: Uint8Array): Promise<Bytes> {
  let amk: Bytes;
  try {
    amk = await aesOpen(await recoveryKey(secret), fromB64u(recovery), `hc-recovery|${keyId}`);
  } catch {
    throw new Error('That recovery key does not open your account key');
  }
  if ((await keyIdOf(amk)) !== keyId) throw new Error('That recovery key does not open your account key');
  return amk;
}

// ---- catalogs -------------------------------------------------------------------------------------------------------

async function pipeBytes(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Bytes> {
  const out = new Blob([copy(data)]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

const canGzip = () => typeof CompressionStream === 'function';

export const catalogAad = (deviceId: string, rev: number) => `hc-catalog|${deviceId}|${rev}`;

/**
 * The sealed catalog (base64url). Plaintext = gzip(JSON); without CompressionStream the JSON itself (it starts with
 * '{', gzip with 1f 8b: the reader tells them apart).
 */
export async function sealCatalog(catalogKey: CryptoKey, deviceId: string, rev: number, catalog: Catalog, opts: { gzip?: boolean } = {}): Promise<string> {
  const json = te(JSON.stringify(catalog));
  const plain = (opts.gzip ?? canGzip()) ? await pipeBytes(json, new CompressionStream('gzip')) : json;
  return b64u(await aesSeal(catalogKey, plain, catalogAad(deviceId, rev)));
}

export async function openCatalog(catalogKey: CryptoKey, deviceId: string, rev: number, sealed: string): Promise<Catalog> {
  let plain: Bytes;
  try {
    plain = await aesOpen(catalogKey, fromB64u(sealed), catalogAad(deviceId, rev));
  } catch {
    throw new Error('This song list was not made with your account key');
  }
  if (plain[0] === 0x1f && plain[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') throw new Error('This browser cannot read the song list');
    plain = await pipeBytes(plain, new DecompressionStream('gzip'));
  }
  const catalog = JSON.parse(td.decode(plain)) as Catalog;
  if (!catalog || catalog.v !== 1 || !Array.isArray(catalog.songs)) throw new Error('Unknown song list format');
  if (catalog.device !== deviceId) throw new Error('This song list belongs to another device');
  return catalog;
}

// ---- signals --------------------------------------------------------------------------------------------------------

export const SIGNAL_WINDOW_MS = 120_000;
const SIGNAL_KINDS = new Set(['offer', 'answer', 'ice', 'bye', 'relay-hello', 'relay-ack']);
const signalAad = (from: string, to: string) => `hc-signal|${from}|${to}`;

// ---- rebind proof ---------------------------------------------------------------------------------------------------

/**
 * Proves to the server that this device holds the private key of its row (rebinding it to a new session):
 * b64(HMAC-SHA-256(HKDF(ECDH(sk_device, serverKey), salt te(challengeId), info 'hc-rebind'), te(deviceId))).
 */
export async function rebindProof(privateKey: CryptoKey | JsonWebKey, serverKey: string, challengeId: string, deviceId: string): Promise<string> {
  const shared = await ecdhWith(privateKey, serverKey);
  const k = await hkdfHmacKey(shared, te(challengeId), te('hc-rebind'));
  return b64u(await hmacSign(k, te(deviceId)));
}

export async function sealSignal(signalKey: CryptoKey, from: string, to: string, payload: SignalPayload, now = Date.now()): Promise<string> {
  const body = { ...payload, ts: now, nonce: b64u(randomBytes(12)) };
  return b64u(await aesSeal(signalKey, te(JSON.stringify(body)), signalAad(from, to)));
}

/** Nonces seen in the last two windows (a replayed signal is dropped). */
export class NonceCache {
  private seen = new Map<string, number>();
  constructor(private ttlMs = 2 * SIGNAL_WINDOW_MS, private max = 20_000) {}

  /** true when new (and remembers it) */
  add(nonce: string, now = Date.now()): boolean {
    if (this.seen.has(nonce)) return false;
    if (this.seen.size >= this.max) this.prune(now, true);
    this.seen.set(nonce, now + this.ttlMs);
    return true;
  }

  prune(now = Date.now(), force = false): void {
    for (const [n, until] of this.seen) if (until <= now) this.seen.delete(n);
    if (force && this.seen.size >= this.max) {
      // still full of fresh ones: forget the oldest half (they are older than the newest anyway)
      let drop = Math.ceil(this.seen.size / 2);
      for (const n of this.seen.keys()) {
        if (drop-- <= 0) break;
        this.seen.delete(n);
      }
    }
  }

  get size(): number {
    return this.seen.size;
  }
}

/**
 * Opens a sealed signal from `from` to `to`. Undefined (dropped): not sealed with this key, not for this pair,
 * older than 120 s or more than 120 s ahead, a nonce seen before, or not a signal.
 */
export async function openSignalWith(
  signalKey: CryptoKey,
  from: string,
  to: string,
  data: string,
  nonces: NonceCache,
  now = Date.now(),
): Promise<SignalPayload | undefined> {
  const r = await openSignalChecked(signalKey, from, to, data, nonces, now);
  return 'payload' in r ? r.payload : undefined;
}

/** Why a signal did not open: not sealed for this pair, outside the time window (skewMs = its ts - now), replayed, not a signal. */
export type SignalFailure = { fail: 'seal' } | { fail: 'time'; skewMs: number } | { fail: 'replay' } | { fail: 'format' };

/** openSignalWith, saying why a signal was dropped (a signal that fails only the time test means a clock is off). */
export async function openSignalChecked(
  signalKey: CryptoKey,
  from: string,
  to: string,
  data: string,
  nonces: NonceCache,
  now = Date.now(),
): Promise<{ payload: SignalPayload } | SignalFailure> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(td.decode(await aesOpen(signalKey, fromB64u(data), signalAad(from, to)))) as Record<string, unknown>;
  } catch {
    return { fail: 'seal' };
  }
  const { ts, nonce, ...payload } = body;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return { fail: 'format' };
  if (typeof nonce !== 'string' || nonce.length < 8) return { fail: 'format' };
  if (typeof payload.kind !== 'string' || !SIGNAL_KINDS.has(payload.kind) || typeof payload.sid !== 'string') return { fail: 'format' };
  if (Math.abs(now - ts) > SIGNAL_WINDOW_MS) return { fail: 'time', skewMs: ts - now };
  nonces.prune(now);
  if (!nonces.add(nonce, now)) return { fail: 'replay' };
  return { payload: payload as unknown as SignalPayload };
}

// ---- relay sessions (C2's link/relay.ts uses these) -----------------------------------------------------------------

/** 1 = initiator -> responder, 2 = back */
export type RelayDirection = 1 | 2;

/** sk = HKDF(ECDH(mine, theirs), salt sid, info 'hc-relay') */
export async function relaySessionKey(myPrivateKey: CryptoKey, theirEpk: string, sid: string): Promise<CryptoKey> {
  const shared = await ecdh(myPrivateKey, await importPublicKey(theirEpk));
  return hkdfAesKey(shared, te(sid), 'hc-relay');
}

/** IV = 4 bytes direction || 8-byte big-endian counter */
export function relayIv(direction: RelayDirection, counter: number): Bytes {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error('Bad relay counter');
  const iv = new Uint8Array(12);
  const v = new DataView(iv.buffer);
  v.setUint32(0, direction);
  v.setUint32(4, Math.floor(counter / 2 ** 32));
  v.setUint32(8, counter >>> 0);
  return iv;
}

/** One relay frame: ciphertext+tag (the IV is implicit: direction and the frame's counter). */
export async function sealRelayFrame(key: CryptoKey, direction: RelayDirection, counter: number, data: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: relayIv(direction, counter), tagLength: 128 }, key, copy(data)));
}

export async function openRelayFrame(key: CryptoKey, direction: RelayDirection, counter: number, data: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: relayIv(direction, counter), tagLength: 128 }, key, copy(data)));
}
