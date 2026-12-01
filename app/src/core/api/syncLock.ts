// Locked synced lists (Your devices). Once the account has a Your devices key and this device holds it, the synced
// songs, playlist lists and unplayable marks (./syncItems.ts) and the playlist names in the doc (./sync.ts) travel
// sealed with K(sync) = HKDF(AMK, 'hc-sync'): `{ sealed: b64u(AES-GCM(K(sync), JSON, aad 'hc-sync|<kind>|<id>')) }`.
// The server keeps what its merge rules need in clear (ids, updatedAt, base, deletions), never titles, tags or
// names. A device without the key keeps what it has, shows the Locked note and never writes over a sealed record.
// See ARCHITECTURE.md "Sync".
import { aesOpen, aesSeal, b64u, fromB64u } from '../devices/crypto';
import type { Playlist, SyncDoc } from '../types';

export interface SyncKeys {
  /** the account key's id (records this device synced are sealed with it) */
  keyId: string;
  /** K(sync) */
  key: CryptoKey;
  /** this device's id in Your devices: its files travel in playlists as '@<deviceId>/<songId>' */
  deviceId?: string;
}

type KeySource = () => Promise<SyncKeys | undefined>;
const none: KeySource = async () => undefined;
let source: KeySource = none;
const listeners = new Set<() => void>();

/** The devices service tells sync how to get K(sync) (core/devices/index.ts); undefined: plain sync. */
export function setSyncKeySource(fn: KeySource | undefined): void {
  source = fn ?? none;
}

/** K(sync) and this device's id while it holds the account key; undefined otherwise (never throws). */
export async function syncKeys(): Promise<SyncKeys | undefined> {
  try {
    return await source();
  } catch (err) {
    console.warn('[hostcaster] sync: no key for locked lists', err);
    return undefined;
  }
}

/** Whether this device holds the key may have changed (approved, removed, Start over): sync runs a round. */
export function syncKeysChanged(): void {
  for (const cb of listeners) cb();
}

export function onSyncKeysChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export const LOCKED_NOTE = 'Locked: connect this device to Your devices to see these songs and playlists';
/** what a device without the key calls a playlist it never had in plain */
export const LOCKED_PLAYLIST_NAME = 'Locked playlist';

// ---- records ----------------------------------------------------------------------------------------------------------

export interface Sealed {
  sealed: string;
}

const te = new TextEncoder();
const td = new TextDecoder();
const aad = (kind: string, id: string) => `hc-sync|${kind}|${id}`;

export const isSealed = (d: unknown): d is Sealed => typeof d === 'object' && d !== null && typeof (d as Sealed).sealed === 'string';

/** The JSON of `data`, sealed for one record (`kind` + `id` are bound: a sealed record cannot move to another). */
export async function sealData(key: CryptoKey, kind: string, id: string, data: unknown): Promise<Sealed> {
  return { sealed: b64u(await aesSeal(key, te.encode(JSON.stringify(data)), aad(kind, id))) };
}

/** The record's data, or undefined when this key cannot open it (another key, another record, damaged). */
export async function openData<T>(key: CryptoKey, kind: string, id: string, d: Sealed): Promise<T | undefined> {
  try {
    return JSON.parse(td.decode(await aesOpen(key, fromB64u(d.sealed), aad(kind, id)))) as T;
  } catch {
    return undefined;
  }
}

/** Bytes of a record once sealed ({"sealed":"<base64url of iv + ciphertext + tag>"}). */
export const sealedSize = (plainBytes: number): number => 13 + Math.ceil(((12 + 16 + plainBytes) * 4) / 3);

// ---- playlist names in the doc -------------------------------------------------------------------------------------

type Meta = Omit<Playlist, 'trackIds'>;
interface Inner {
  name: string;
  description?: string;
  remoteKey?: string;
}
const PLAYLIST = 'playlist';

/** name, description and the service id it was imported from go inside the seal; the server keeps name ''. */
export async function sealPlaylist(key: CryptoKey, p: Meta): Promise<Meta> {
  const { name, description, remoteKey, nameSealed: _old, ...rest } = p;
  const inner: Inner = { name, ...(description ? { description } : {}), ...(remoteKey ? { remoteKey } : {}) };
  return { ...rest, name: '', nameSealed: (await sealData(key, PLAYLIST, p.id, inner)).sealed };
}

/** A sealed playlist record opened (undefined when this key cannot open it); a plain one as it is. */
export async function openPlaylist(key: CryptoKey, p: Meta): Promise<Meta | undefined> {
  if (!p.nameSealed) return p;
  const inner = await openData<Inner>(key, PLAYLIST, p.id, { sealed: p.nameSealed });
  if (!inner || typeof inner.name !== 'string') return undefined;
  const { nameSealed: _s, description: _d, remoteKey: _r, ...rest } = p;
  return { ...rest, name: inner.name, ...(inner.description ? { description: inner.description } : {}), ...(inner.remoteKey ? { remoteKey: inner.remoteKey } : {}) };
}

/** A sealed record with this device's own copy of the names (or "Locked playlist"); the seal stays for the server. */
function lockedView(p: Meta, mine: Meta | undefined): Meta {
  const { description: _d, remoteKey: _r, ...rest } = p;
  return {
    ...rest,
    name: mine?.name || LOCKED_PLAYLIST_NAME,
    ...(mine?.description ? { description: mine.description } : {}),
    ...(mine?.remoteKey ? { remoteKey: mine.remoteKey } : {}),
  };
}

export interface DocView {
  doc: SyncDoc;
  /** sealed playlists this device cannot open */
  locked: number;
  /** this device holds the key and the server has a playlist in plain (or sealed with another key): push it sealed */
  sealDue: boolean;
}

/**
 * The account's doc as this device keeps it: with the key, sealed playlists opened; without it, they keep the seal and
 * this device's own copy of the names (a playlist it never had in plain is "Locked playlist").
 */
export async function viewDoc(remote: SyncDoc, local: SyncDoc, keys: SyncKeys | undefined): Promise<DocView> {
  const mine = new Map(local.playlists.map((p) => [p.id, p]));
  let locked = 0;
  let sealDue = false;
  const playlists: Meta[] = [];
  for (const p of remote.playlists ?? []) {
    if (!p.nameSealed) {
      if (keys) sealDue = true;
      playlists.push(p);
      continue;
    }
    const opened = keys ? await openPlaylist(keys.key, p) : undefined;
    if (opened) {
      playlists.push(opened);
      continue;
    }
    const own = mine.get(p.id);
    if (keys && own && !own.nameSealed) {
      // sealed with another key (Start over): this device has it in plain and seals it again with the new one
      const { nameSealed: _s, ...plain } = lockedView(p, own);
      playlists.push(plain);
      sealDue = true;
      continue;
    }
    locked++;
    playlists.push(lockedView(p, own));
  }
  return { doc: { ...remote, playlists }, locked, sealDue };
}

/** After the merge: a playlist sealed on the server that this device cannot open keeps the seal, whichever copy won. */
export function keepSeals(target: SyncDoc, view: SyncDoc): SyncDoc {
  const seals = new Map(view.playlists.filter((p) => p.nameSealed).map((p) => [p.id, p.nameSealed!]));
  if (!seals.size) return target;
  return { ...target, playlists: target.playlists.map((p) => (seals.has(p.id) && p.nameSealed !== seals.get(p.id) ? { ...p, nameSealed: seals.get(p.id) } : p)) };
}

/**
 * The doc as it goes to the server: with the key every plain playlist is sealed; a sealed one this device could not
 * open goes back as the server had it (name '', no description), never in plain.
 */
export async function wireDoc(doc: SyncDoc, keys: SyncKeys | undefined): Promise<SyncDoc> {
  const playlists: Meta[] = [];
  for (const p of doc.playlists ?? []) {
    if (p.nameSealed) {
      const { description: _d, remoteKey: _r, ...rest } = p;
      playlists.push({ ...rest, name: '' });
    } else playlists.push(keys ? await sealPlaylist(keys.key, p) : p);
  }
  return { ...doc, playlists };
}

/** Playlist rows this device stored while it had no key and can open now (names in plain, no seal). */
export async function unlockRows(rows: Meta[], keys: SyncKeys): Promise<Meta[]> {
  const out: Meta[] = [];
  for (const p of rows) {
    if (!p.nameSealed) continue;
    const opened = await openPlaylist(keys.key, p);
    if (opened) out.push(opened);
  }
  return out;
}

/** This device keeps a playlist it cannot read (Locked note on its screen). */
export const isLockedPlaylist = (p: Pick<Playlist, 'nameSealed'>): boolean => Boolean(p.nameSealed);
