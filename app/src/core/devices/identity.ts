// Your devices: what this device keeps (kv, account data: signing out removes it with the rest of the account).
// - devices:identity { userId, deviceId?, privateJwk, publicKey, keyId? }: this device's P-256 pair (made on Set up /
//   Connect), the server's id for it once registered, and the id of the account key this device took (kept when the
//   key itself goes with a session that ended by itself: the same key may be taken back, never another one).
// - devices:key { userId, keyId, key }: the account music key (base64url), only on approved devices.
// - devices:pairing { userId, records }: pairings that showed their code on this (pending) device, for the MAC check
//   of the approval that follows (pairing.ts).
// Records of another account (a sign-in with another account before the sync round cleared them) count as none.
// Every function takes the database (tests run two devices in one process); the app's is the default.
import { db as appDb } from '../db/db';
import type { HostCasterDB } from '../db/schema';
import type { KvRecord } from '../types';
import { b64u, fromB64u, newDeviceKeyPair, type Bytes } from './crypto';

export const IDENTITY_KEY = 'devices:identity';
export const AMK_KEY = 'devices:key';
export const PAIRING_KEY = 'devices:pairing';

export interface DeviceIdentity {
  userId: string;
  deviceId?: string;
  privateJwk: JsonWebKey;
  publicKey: string;
  /** the account key this device took (setup, recovery key, a checked approval) */
  keyId?: string;
}

export interface StoredKey {
  userId: string;
  keyId: string;
  /** the AMK, base64url */
  key: string;
}

export async function kvRead<T>(database: HostCasterDB, key: string): Promise<T | undefined> {
  return ((await database.kv.get(key)) as KvRecord<T> | undefined)?.value;
}

export async function kvWrite<T>(database: HostCasterDB, key: string, value: T): Promise<void> {
  const prev = await database.kv.get(key);
  const now = Date.now();
  await database.kv.put({ id: key, value, fetchedAt: now, createdAt: prev?.createdAt ?? now, updatedAt: now });
}

export async function loadIdentity(userId: string, database: HostCasterDB = appDb): Promise<DeviceIdentity | undefined> {
  const rec = await kvRead<DeviceIdentity>(database, IDENTITY_KEY);
  return rec && rec.userId === userId && rec.privateJwk && rec.publicKey ? rec : undefined;
}

/** This device's key pair for `userId`, made now when there is none. */
export async function ensureIdentity(userId: string, database: HostCasterDB = appDb): Promise<DeviceIdentity> {
  const have = await loadIdentity(userId, database);
  if (have) return have;
  const pair = await newDeviceKeyPair();
  const identity: DeviceIdentity = { userId, privateJwk: pair.privateJwk, publicKey: pair.publicKey };
  await kvWrite(database, IDENTITY_KEY, identity);
  return identity;
}

/** Remembers (or forgets) the server's id for this device. */
export async function setIdentityDevice(userId: string, deviceId: string | undefined, database: HostCasterDB = appDb): Promise<DeviceIdentity | undefined> {
  const have = await loadIdentity(userId, database);
  if (!have) return undefined;
  const next: DeviceIdentity = { ...have, deviceId };
  if (!deviceId) delete next.deviceId;
  await kvWrite(database, IDENTITY_KEY, next);
  return next;
}

/** Remembers (or forgets) the id of the account key this device took. */
export async function setTrustedKey(userId: string, keyId: string | undefined, database: HostCasterDB = appDb): Promise<DeviceIdentity | undefined> {
  const have = await loadIdentity(userId, database);
  if (!have || have.keyId === keyId) return have;
  const next: DeviceIdentity = { ...have, keyId };
  if (!keyId) delete next.keyId;
  await kvWrite(database, IDENTITY_KEY, next);
  return next;
}

export const clearIdentity = (database: HostCasterDB = appDb): Promise<void> => database.kv.delete(IDENTITY_KEY);

export async function loadPairingRecords<T>(userId: string, database: HostCasterDB = appDb): Promise<T[]> {
  const rec = await kvRead<{ userId: string; records: T[] }>(database, PAIRING_KEY);
  return rec && rec.userId === userId && Array.isArray(rec.records) ? rec.records : [];
}

export async function savePairingRecords<T>(userId: string, records: T[], database: HostCasterDB = appDb): Promise<void> {
  if (!records.length) await database.kv.delete(PAIRING_KEY);
  else await kvWrite(database, PAIRING_KEY, { userId, records });
}

export async function loadKey(userId: string, database: HostCasterDB = appDb): Promise<{ keyId: string; amk: Bytes } | undefined> {
  const rec = await kvRead<StoredKey>(database, AMK_KEY);
  if (!rec || rec.userId !== userId || !rec.keyId || !rec.key) return undefined;
  try {
    return { keyId: rec.keyId, amk: fromB64u(rec.key) };
  } catch {
    return undefined;
  }
}

export async function saveKey(userId: string, keyId: string, amk: Uint8Array, database: HostCasterDB = appDb): Promise<void> {
  await kvWrite<StoredKey>(database, AMK_KEY, { userId, keyId, key: b64u(amk) });
}

export const clearKey = (database: HostCasterDB = appDb): Promise<void> => database.kv.delete(AMK_KEY);
