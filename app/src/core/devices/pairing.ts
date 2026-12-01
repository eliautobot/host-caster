// Your devices: pairing a new device (N, pending, no key) with one that has the account key (A), so the person can
// tell that the two screens talk to each other and not to a server in the middle. Commit/reveal short authentication
// string, plaintext through the hub (N has no key; the protocol needs none). Contract: .work/fix-round.md, section 1.
//
//   A -> N {k:'commit', pid, pa, pn, c}   c = b64(SHA-256('hc-pair-c' || pid || P_A || P_N || r_A))
//   N -> A {k:'nonce', pid, rn}           N checks pn is its own key first (else abort key_mismatch)
//   A -> N {k:'reveal', pid, ra}          N checks c (else abort bad_commit)
//   both: code = u32be(SHA-256('hc-pair-code' || pid || P_A || P_N || r_A || r_N)[0..4]) mod 10^6, shown 'xxx xxx'
//   A approves with a v2 wrap: mac = HMAC(HKDF(ECDH(A, N), salt pid, info 'hc-pair-mac' || SHA-256(r_A || r_N)),
//   epk + '.' + box); N accepts it only when the MAC checks with the pairing it ran (same pid, same A).
//   {k:'abort', pid, reason} either way.
// pid: 16 random bytes; r_A, r_N: 32; keys: raw P-256 (65 bytes); all base64url in the messages, raw bytes in the hashes.
// A server that swaps keys gets one blind guess at a 6-digit code: the codes on the two screens differ.
import { formatPairCode } from './codes';
import {
  b64u,
  concatBytes,
  ecdhWith,
  fromB64u,
  hkdfHmacKey,
  hmacSign,
  isPublicKeyText,
  randomBytes,
  sameText,
  sha256,
  textBytes,
  wrapMacInput,
  type WrappedKey,
} from './crypto';
import type { DeviceApproval, DevicePairing, DevicePairProblem } from './types';

/** N gives up on a pairing (and A on its side) after this long */
export const PAIR_TIMEOUT_MS = 3 * 60_000;
/** a pairing whose code showed is kept this long on N for the approval that follows (its MAC check) */
export const PAIR_RECORD_TTL_MS = 15 * 60_000;
/** the hub forwards pair data up to 4 KB */
export const MAX_PAIR_DATA = 4096;

export type PairAbortReason = 'busy' | 'key_mismatch' | 'bad_commit' | 'timeout' | 'cancelled' | 'not_pending' | 'failed';
const ABORT_REASONS: readonly PairAbortReason[] = ['busy', 'key_mismatch', 'bad_commit', 'timeout', 'cancelled', 'not_pending', 'failed'];

export type PairMessage =
  | { k: 'commit'; pid: string; pa: string; pn: string; c: string }
  | { k: 'nonce'; pid: string; rn: string }
  | { k: 'reveal'; pid: string; ra: string }
  | { k: 'abort'; pid: string; reason: PairAbortReason };

const isB64 = (v: unknown, chars: number): v is string => typeof v === 'string' && v.length === chars && /^[A-Za-z0-9_-]+$/.test(v);
/** 16 bytes */
const isPid = (v: unknown): v is string => isB64(v, 22);
/** 32 bytes */
const is32 = (v: unknown): v is string => isB64(v, 43);

/** A pair message from the hub, checked field by field (undefined: not one). */
export function parsePairMessage(data: unknown): PairMessage | undefined {
  if (typeof data !== 'string' || data.length > MAX_PAIR_DATA) return undefined;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!m || typeof m !== 'object' || !isPid(m.pid)) return undefined;
  switch (m.k) {
    case 'commit':
      return isPublicKeyText(m.pa) && isPublicKeyText(m.pn) && is32(m.c) ? { k: 'commit', pid: m.pid, pa: m.pa, pn: m.pn, c: m.c } : undefined;
    case 'nonce':
      return is32(m.rn) ? { k: 'nonce', pid: m.pid, rn: m.rn } : undefined;
    case 'reveal':
      return is32(m.ra) ? { k: 'reveal', pid: m.pid, ra: m.ra } : undefined;
    case 'abort':
      return { k: 'abort', pid: m.pid, reason: ABORT_REASONS.includes(m.reason as PairAbortReason) ? (m.reason as PairAbortReason) : 'failed' };
    default:
      return undefined;
  }
}

// ---- the crypto (tests pin these) -------------------------------------------------------------------------------------

/** c = b64(SHA-256(te('hc-pair-c') || pid || P_A || P_N || r_A)) */
export async function pairCommit(pid: string, pa: string, pn: string, ra: string): Promise<string> {
  return b64u(await sha256(textBytes('hc-pair-c'), fromB64u(pid), fromB64u(pa), fromB64u(pn), fromB64u(ra)));
}

/** the 6 digits both screens show: u32be(SHA-256(te('hc-pair-code') || pid || P_A || P_N || r_A || r_N)[0..4]) mod 10^6 */
export async function pairCode(pid: string, pa: string, pn: string, ra: string, rn: string): Promise<string> {
  const h = await sha256(textBytes('hc-pair-code'), fromB64u(pid), fromB64u(pa), fromB64u(pn), fromB64u(ra), fromB64u(rn));
  return formatPairCode(new DataView(h.buffer, h.byteOffset, 4).getUint32(0) % 1e6);
}

/** HKDF(ECDH(mine, theirs), salt = pid bytes, info = te('hc-pair-mac') || SHA-256(r_A || r_N)) as an HMAC-SHA-256 key */
export async function pairMacKey(myPrivateKey: CryptoKey | JsonWebKey, theirPublicKey: string, pid: string, ra: string, rn: string): Promise<CryptoKey> {
  const shared = await ecdhWith(myPrivateKey, theirPublicKey);
  const info = concatBytes(textBytes('hc-pair-mac'), await sha256(fromB64u(ra), fromB64u(rn)));
  return hkdfHmacKey(shared, fromB64u(pid), info);
}

/** A pairing N ran to the code: what it needs to check the approval that follows. */
export interface PairRecord {
  pid: string;
  /** the approving device (A) */
  from: string;
  /** A's public key as the commit gave it */
  pa: string;
  ra: string;
  rn: string;
  /** when the code showed (ms) */
  at: number;
}

/** True when a v2 wrap was made by the device N paired with: same pid, `by` = that device, MAC good. */
export async function pairedWrapChecks(wrap: WrappedKey, record: PairRecord, myPrivateKey: CryptoKey | JsonWebKey): Promise<boolean> {
  if (wrap.v !== 2 || !wrap.mac || wrap.pid !== record.pid || wrap.by !== record.from) return false;
  try {
    const key = await pairMacKey(myPrivateKey, record.pa, record.pid, record.ra, record.rn);
    return sameText(b64u(await hmacSign(key, wrapMacInput(wrap.epk, wrap.box))), wrap.mac);
  } catch {
    return false;
  }
}

// ---- the two sides ----------------------------------------------------------------------------------------------------

export interface PairingDeps {
  /** {t:'pair', to, data} through the hub; false when the hub is not open */
  send(to: string, data: string): boolean;
  /** this device's key pair */
  identity(): { publicKey: string; privateJwk: JsonWebKey } | undefined;
  /** this device asks to join right now (N side: commits are answered only then) */
  accepting(): boolean;
  /** anything shown changed */
  onChange(): void;
  /** N's records changed (to keep them over a restart) */
  onRecords?(records: PairRecord[]): void;
  now?(): number;
  timeoutMs?: number;
}

export type { DeviceApproval as OutgoingPairing, DevicePairing as IncomingPairing, DevicePairProblem as PairProblem };

interface Out extends DeviceApproval {
  pid: string;
  pn: string;
  ra: string;
  rn?: string;
  timer?: ReturnType<typeof setTimeout>;
}

interface In extends DevicePairing {
  pid: string;
  pa: string;
  c: string;
  rn: string;
  ra?: string;
  timer?: ReturnType<typeof setTimeout>;
}

const json = (m: PairMessage) => JSON.stringify(m);

/**
 * Both sides of pairing for one device. A: start(deviceId, its public key as listed) -> commit; nonce -> reveal + code;
 * approval(deviceId) gives what the v2 wrap needs. N: commit -> nonce (one pairing at a time, 3 minutes); reveal -> code
 * and a record for the MAC check (`records`).
 */
export class Pairings {
  private out = new Map<string, Out>();
  private inc?: In;
  private _records: PairRecord[] = [];
  /** N side: the last pairing that ended badly (shown until the next one) */
  private _problem?: { from: string; reason: PairAbortReason };
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private deps: PairingDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get timeout(): number {
    return this.deps.timeoutMs ?? PAIR_TIMEOUT_MS;
  }

  // ---- A side -------------------------------------------------------------------------------------------------------

  /** the pairings this device runs as the approver, by pending device id */
  get outgoing(): Record<string, DeviceApproval> {
    const o: Record<string, DeviceApproval> = {};
    for (const [id, p] of this.out) o[id] = { deviceId: id, stage: p.stage, ...(p.code ? { code: p.code } : {}), ...(p.problem ? { problem: p.problem } : {}) };
    return o;
  }

  /**
   * Starts pairing with a pending device (its public key as the account's list gives it). A pairing that runs (or shows
   * its code) goes on; an ended one (offline, failed) starts again.
   */
  async start(deviceId: string, devicePublicKey: string): Promise<void> {
    const have = this.out.get(deviceId);
    if (have && (have.stage === 'connecting' || have.stage === 'code') && have.pn === devicePublicKey) return;
    const me = this.deps.identity();
    if (!me) throw new Error('Set up this device first');
    if (!isPublicKeyText(devicePublicKey)) throw new Error('That device cannot be approved (its key is not readable)');
    if (have) this.endOut(have, false);
    const pid = b64u(randomBytes(16));
    const ra = b64u(randomBytes(32));
    const c = await pairCommit(pid, me.publicKey, devicePublicKey, ra);
    const p: Out = { deviceId, stage: 'connecting', pid, pn: devicePublicKey, ra };
    this.out.set(deviceId, p);
    p.timer = setTimeout(() => this.failOut(p, 'timeout'), this.timeout);
    if (!this.deps.send(deviceId, json({ k: 'commit', pid, pa: me.publicKey, pn: devicePublicKey, c }))) this.failOut(p, 'not_connected');
    this.deps.onChange();
  }

  /** the person closed the approval: tell the other device, forget it */
  cancel(deviceId: string): void {
    const p = this.out.get(deviceId);
    if (!p) return;
    if (p.stage === 'connecting' || p.stage === 'code') this.deps.send(deviceId, json({ k: 'abort', pid: p.pid, reason: 'cancelled' }));
    this.endOut(p);
  }

  /** what the approval of `deviceId` needs (only once the code shows) */
  approval(deviceId: string): { pid: string; pn: string; ra: string; rn: string } | undefined {
    const p = this.out.get(deviceId);
    return p && p.stage === 'code' && p.rn ? { pid: p.pid, pn: p.pn, ra: p.ra, rn: p.rn } : undefined;
  }

  /** the approval went through (or the device is gone): forget it without telling the other side */
  done(deviceId: string): void {
    const p = this.out.get(deviceId);
    if (p) this.endOut(p);
  }

  private endOut(p: Out, notify = true): void {
    clearTimeout(p.timer);
    if (this.out.get(p.deviceId) === p) this.out.delete(p.deviceId);
    if (notify) this.deps.onChange();
  }

  private failOut(p: Out, problem: DevicePairProblem): void {
    if (this.out.get(p.deviceId) !== p || p.stage === 'failed' || p.stage === 'offline') return;
    clearTimeout(p.timer);
    p.stage = problem === 'offline' ? 'offline' : 'failed';
    p.problem = problem;
    delete p.code;
    this.deps.onChange();
  }

  /** the hub could not deliver a pair message to `to` */
  onFailed(to: string, reason: string): void {
    const p = this.out.get(to);
    if (p) this.failOut(p, reason === 'offline' ? 'offline' : reason === 'limit' ? 'limit' : 'not_allowed');
    if (this.inc && this.inc.from === to) this.endIn('failed');
  }

  // ---- N side -------------------------------------------------------------------------------------------------------

  get incoming(): DevicePairing | undefined {
    const p = this.inc;
    return p ? { from: p.from, stage: p.stage, ...(p.code ? { code: p.code } : {}) } : undefined;
  }

  /** the last pairing that ended badly on this device (N side) */
  get problem(): { from: string; reason: PairAbortReason } | undefined {
    return this._problem;
  }

  clearProblem(): void {
    if (!this._problem) return;
    this._problem = undefined;
    this.deps.onChange();
  }

  get records(): PairRecord[] {
    const now = this.now();
    return this._records.filter((r) => now - r.at < PAIR_RECORD_TTL_MS);
  }

  /** records kept from before a restart */
  restoreRecords(records: PairRecord[]): void {
    const known = new Set(this._records.map((r) => r.pid));
    const now = this.now();
    for (const r of records) if (r && isPid(r.pid) && !known.has(r.pid) && now - r.at < PAIR_RECORD_TTL_MS) this._records.push(r);
  }

  record(pid: string): PairRecord | undefined {
    return this.records.find((r) => r.pid === pid);
  }

  /** forget the records (the key was taken, or this device left) */
  forgetRecords(): void {
    if (!this._records.length) return;
    this._records = [];
    this.deps.onRecords?.([]);
  }

  private endIn(problem?: PairAbortReason): void {
    const p = this.inc;
    if (!p) return;
    clearTimeout(p.timer);
    this.inc = undefined;
    if (problem && problem !== 'cancelled') this._problem = { from: p.from, reason: problem };
    this.deps.onChange();
  }

  private abort(to: string, pid: string, reason: PairAbortReason): void {
    this.deps.send(to, json({ k: 'abort', pid, reason }));
  }

  // ---- messages -----------------------------------------------------------------------------------------------------

  /** a {t:'pair', from, data} from the hub (handled one at a time, in order) */
  onMessage(from: string, data: string): Promise<void> {
    const run = this.chain.then(() => this.handle(from, data));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async handle(from: string, data: string): Promise<void> {
    const m = parsePairMessage(data);
    if (!m || typeof from !== 'string' || !from) return;
    switch (m.k) {
      case 'commit':
        return this.onCommit(from, m);
      case 'reveal':
        return this.onReveal(from, m);
      case 'nonce':
        return this.onNonce(from, m);
      case 'abort':
        return this.onAbort(from, m);
    }
  }

  private async onCommit(from: string, m: Extract<PairMessage, { k: 'commit' }>): Promise<void> {
    const me = this.deps.identity();
    if (!me || !this.deps.accepting()) return this.abort(from, m.pid, 'not_pending');
    const busy = this.inc;
    // one pairing at a time; the same approver starting again replaces its own
    if (busy && busy.from !== from) return this.abort(from, m.pid, 'busy');
    if (m.pn !== me.publicKey) {
      // the approver was given another key for this device: someone in the middle, or an old request
      if (busy) this.endIn();
      this._problem = { from, reason: 'key_mismatch' };
      this.abort(from, m.pid, 'key_mismatch');
      this.deps.onChange();
      return;
    }
    if (busy) {
      clearTimeout(busy.timer);
      this.inc = undefined;
    }
    const rn = b64u(randomBytes(32));
    const p: In = { from, stage: 'checking', pid: m.pid, pa: m.pa, c: m.c, rn };
    this.inc = p;
    this._problem = undefined;
    p.timer = setTimeout(() => {
      if (this.inc !== p) return;
      this.abort(from, p.pid, 'timeout');
      this.endIn('timeout');
    }, this.timeout);
    if (!this.deps.send(from, json({ k: 'nonce', pid: m.pid, rn }))) {
      this.endIn('failed');
      return;
    }
    this.deps.onChange();
  }

  private async onReveal(from: string, m: Extract<PairMessage, { k: 'reveal' }>): Promise<void> {
    const p = this.inc;
    const me = this.deps.identity();
    // not the pairing that runs (another pid, another device, or a reveal seen already): nothing happens
    if (!p || !me || p.pid !== m.pid || p.from !== from || p.ra) return;
    const c = await pairCommit(p.pid, p.pa, me.publicKey, m.ra);
    if (this.inc !== p) return;
    if (!sameText(c, p.c)) {
      this.abort(from, p.pid, 'bad_commit');
      this.endIn('bad_commit');
      return;
    }
    p.ra = m.ra;
    p.code = await pairCode(p.pid, p.pa, me.publicKey, m.ra, p.rn);
    if (this.inc !== p) return;
    p.stage = 'code';
    this._records = [...this.records.filter((r) => r.pid !== p.pid), { pid: p.pid, from, pa: p.pa, ra: m.ra, rn: p.rn, at: this.now() }].slice(-5);
    this.deps.onRecords?.(this._records);
    this.deps.onChange();
  }

  private async onNonce(from: string, m: Extract<PairMessage, { k: 'nonce' }>): Promise<void> {
    const p = this.out.get(from);
    const me = this.deps.identity();
    if (!p || !me || p.pid !== m.pid || p.stage !== 'connecting' || p.rn) return;
    p.rn = m.rn;
    if (!this.deps.send(from, json({ k: 'reveal', pid: p.pid, ra: p.ra }))) return this.failOut(p, 'not_connected');
    const code = await pairCode(p.pid, me.publicKey, p.pn, p.ra, m.rn);
    if (this.out.get(from) !== p || p.stage !== 'connecting') return;
    p.code = code;
    p.stage = 'code';
    this.deps.onChange();
  }

  private async onAbort(from: string, m: Extract<PairMessage, { k: 'abort' }>): Promise<void> {
    const o = this.out.get(from);
    if (o && o.pid === m.pid) this.failOut(o, m.reason);
    const p = this.inc;
    if (p && p.pid === m.pid && p.from === from) this.endIn(m.reason);
  }

  /** everything stops (sign-out, the device got its key, Start over) */
  stop(): void {
    for (const p of this.out.values()) clearTimeout(p.timer);
    this.out.clear();
    if (this.inc) clearTimeout(this.inc.timer);
    this.inc = undefined;
    this._problem = undefined;
  }
}
