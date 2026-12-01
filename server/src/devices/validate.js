// Your devices: request body checks. The server cannot open anything sealed with the account music key; it only checks
// shapes and sizes so a broken client fails loudly here instead of on the person's other devices.
import { createPublicKey } from 'node:crypto';
import { HttpError } from '../errors.js';

export const PLATFORMS = Object.freeze(['desktop', 'android', 'web', 'ios']);
/** only the apps share their music (the website and iPhone only play) */
export const SERVING_PLATFORMS = new Set(['desktop', 'android']);
export const MAX_NAME = 60;
export const MAX_CATALOG_CHARS = 12 * 1024 * 1024;
export const MAX_CATALOG_SONGS = 50_000;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;

export const bad = (field, message) => new HttpError(400, 'invalid_request', message, { field });

/** 1..60 characters after trimming; control characters dropped, runs of spaces collapsed. */
export function nameOf(value) {
  if (typeof value !== 'string') throw bad('name', 'Give the device a name');
  const name = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const length = [...name].length;
  if (!length || length > MAX_NAME) throw bad('name', `A device name is 1 to ${MAX_NAME} characters`);
  return name;
}

export function platformOf(value) {
  if (!PLATFORMS.includes(value)) throw bad('platform', `platform must be one of ${PLATFORMS.join(', ')}`);
  return value;
}

export function boolOf(value, field) {
  if (value !== undefined && typeof value !== 'boolean') throw bad(field, `${field} must be true or false`);
  return value;
}

/** A raw uncompressed P-256 point (65 bytes, 0x04 || x || y), base64url: must be a real point on the curve. */
export function publicKeyOf(value) {
  const fail = () => bad('publicKey', 'publicKey must be a raw P-256 public key (65 bytes, base64url)');
  if (typeof value !== 'string' || value.length !== 87 || !B64URL.test(value)) throw fail();
  const raw = Buffer.from(value, 'base64url');
  if (raw.length !== 65 || raw[0] !== 4) throw fail();
  try {
    createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') },
      format: 'jwk',
    });
  } catch {
    throw fail();
  }
  return value;
}

/** The account key's public fingerprint: 22 base64url characters. */
export function keyIdOf(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value)) throw bad('keyId', 'keyId must be 22 base64url characters');
  return value;
}

/** The account key sealed with the recovery key (base64url, small). */
export function recoveryOf(value) {
  if (typeof value !== 'string' || value.length < 16 || value.length > 1024 || !B64URL.test(value)) {
    throw bad('recovery', 'recovery must be the sealed key, base64url');
  }
  return value;
}

/** The account key wrapped for one device: a JSON string { v: 1, epk, box }. */
export function wrappedKeyOf(value) {
  const fail = () => bad('wrappedKey', 'wrappedKey must be the JSON { v, epk, box } the app makes');
  if (typeof value !== 'string' || value.length > 2048) throw fail();
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw fail();
  }
  const ok =
    parsed && typeof parsed === 'object' && Number.isInteger(parsed.v) && typeof parsed.epk === 'string' && B64URL.test(parsed.epk) && typeof parsed.box === 'string' && B64URL.test(parsed.box);
  if (!ok) throw fail();
  return value;
}

/** PUT /api/devices/me/catalog body: rev (positive integer), count (0..50,000), sealed (base64url, <= 12 MB). */
export function catalogOf(body) {
  const { rev, count, sealed } = body ?? {};
  if (!Number.isSafeInteger(rev) || rev <= 0) throw bad('rev', 'rev must be a positive integer');
  if (!Number.isSafeInteger(count) || count < 0) throw bad('count', 'count must be a whole number');
  if (count > MAX_CATALOG_SONGS) {
    throw new HttpError(413, 'catalog_too_large', `A device can share at most ${MAX_CATALOG_SONGS.toLocaleString('en-US')} songs`, { max: MAX_CATALOG_SONGS });
  }
  if (typeof sealed !== 'string' || !sealed) throw bad('sealed', 'sealed must be the sealed song list, base64url');
  if (sealed.length > MAX_CATALOG_CHARS) {
    throw new HttpError(413, 'catalog_too_large', 'The song list is larger than 12 MB', { maxBytes: MAX_CATALOG_CHARS });
  }
  if (!B64URL.test(sealed)) throw bad('sealed', 'sealed must be base64url');
  return { rev, count, sealed };
}
