// Your devices: the rows (devices, device_keys, device_relay_usage). Every read and write is scoped by user_id, so
// another account's device id behaves like one that does not exist. The sealed catalog (up to 12 MB) is only read by
// getCatalog; lists select the small columns.
import { randomUUID } from 'node:crypto';

export const PENDING_TTL = 7 * 24 * 3600_000;

const COLUMNS = `id, user_id, session_id, name, platform, public_key, status, wrapped_key, approved_by, approved_at, serves,
  requested_at, created_at, last_seen_at, catalog_rev, catalog_count, catalog_size, catalog_at, reset_by, reset_at`;

/** A row as GET /api/devices lists it (AccountDevice in app/src/core/devices/types.ts). */
export function toApiDevice(row, online) {
  const d = {
    id: row.id,
    name: row.name,
    platform: row.platform,
    status: row.status,
    serves: Boolean(row.serves),
    online: Boolean(online),
    createdAt: row.created_at,
    publicKey: row.public_key,
  };
  if (row.last_seen_at) d.lastSeenAt = row.last_seen_at;
  if (row.approved_at && row.status === 'approved') d.approvedAt = row.approved_at;
  if (row.requested_at && row.status === 'pending') d.requestedAt = row.requested_at;
  if (row.catalog_rev != null) {
    d.catalog = { rev: row.catalog_rev, count: row.catalog_count ?? 0, size: row.catalog_size ?? 0, updatedAt: row.catalog_at ?? 0 };
  }
  // Start over marked this device (until it is approved again): who started over (a device id, null: no device) and when
  if (row.reset_at != null) {
    d.resetBy = row.reset_by ?? null;
    d.resetAt = row.reset_at;
  }
  return d;
}

/** The account key as GET /api/devices shows it; a key made after a Start over carries that Start over's mark. */
export function toApiKey(key) {
  if (!key) return null;
  const k = { id: key.key_id, createdAt: key.created_at };
  if (key.reset_at != null) {
    k.resetBy = key.reset_by ?? null;
    k.resetAt = key.reset_at;
  }
  return k;
}

/** The newest Start over mark among the account's devices: { by, at } or null. */
export function lastReset(db, userId) {
  const row = db.prepare('SELECT reset_by, reset_at FROM devices WHERE user_id = ? AND reset_at IS NOT NULL ORDER BY reset_at DESC LIMIT 1').get(userId);
  return row ? { by: row.reset_by ?? null, at: row.reset_at } : null;
}

export function listDevices(db, userId) {
  return db.prepare(`SELECT ${COLUMNS} FROM devices WHERE user_id = ? ORDER BY created_at DESC, id`).all(userId);
}

export function getDevice(db, userId, id) {
  return db.prepare(`SELECT ${COLUMNS} FROM devices WHERE id = ? AND user_id = ?`).get(id, userId);
}

/** The device of this session (at most one: unique session_id). */
export function sessionDevice(db, userId, sessionId) {
  if (!sessionId) return undefined;
  return db.prepare(`SELECT ${COLUMNS} FROM devices WHERE session_id = ? AND user_id = ?`).get(sessionId, userId);
}

export const countDevices = (db, userId) => db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?').get(userId).n;

/**
 * Deletes the account's pending devices nobody used for PENDING_TTL (asked, connected or registered last before then).
 * `keep`: ids never deleted (this session's device, the ones online now). Returns how many went.
 */
export function prunePending(db, userId, keep, now = Date.now()) {
  const cutoff = now - PENDING_TTL;
  const rows = db
    .prepare(
      `SELECT id FROM devices WHERE user_id = ? AND status = 'pending'
         AND MAX(created_at, COALESCE(requested_at, 0), COALESCE(last_seen_at, 0)) < ?`,
    )
    .all(userId, cutoff)
    .filter((r) => !keep.has(r.id));
  const del = db.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?');
  for (const r of rows) del.run(r.id, userId);
  return rows.length;
}

/**
 * Frees this session for another device row: its old pending row is deleted, an approved one only loses the session
 * (it stays in the list until removed: an approved device is never dropped silently).
 */
export function releaseSession(db, userId, sessionId, exceptId) {
  const cur = sessionDevice(db, userId, sessionId);
  if (!cur || cur.id === exceptId) return undefined;
  if (cur.status === 'pending') db.prepare('DELETE FROM devices WHERE id = ?').run(cur.id);
  else db.prepare('UPDATE devices SET session_id = NULL WHERE id = ?').run(cur.id);
  return cur;
}

export function insertDevice(db, { userId, sessionId, name, platform, publicKey, serves }, now = Date.now()) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO devices (id, user_id, session_id, name, platform, public_key, status, serves, requested_at, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
  ).run(id, userId, sessionId, name, platform, publicKey, serves ? 1 : 0, now, now, now);
  return getDevice(db, userId, id);
}

/**
 * Moves an existing device to this session. Status, name (it may have been renamed on another device), platform and
 * sharing are kept; a pending one asks again (requested_at = now).
 */
export function rebindDevice(db, userId, id, sessionId, now = Date.now()) {
  db.prepare(
    `UPDATE devices SET session_id = ?, last_seen_at = ?, requested_at = CASE WHEN status = 'pending' THEN ? ELSE requested_at END
     WHERE id = ? AND user_id = ?`,
  ).run(sessionId, now, now, id, userId);
  return getDevice(db, userId, id);
}

/** Runs `fn` in one write transaction (BEGIN IMMEDIATE), rolled back when it throws. */
export function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function updateDevice(db, userId, id, { name, serves }) {
  if (name !== undefined) db.prepare('UPDATE devices SET name = ? WHERE id = ? AND user_id = ?').run(name, id, userId);
  if (serves !== undefined) db.prepare('UPDATE devices SET serves = ? WHERE id = ? AND user_id = ?').run(serves ? 1 : 0, id, userId);
  return getDevice(db, userId, id);
}

export const deleteDevice = (db, userId, id) => db.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').run(id, userId).changes;

export function touchDevice(db, id, now = Date.now()) {
  db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now, id);
}

/**
 * pending -> approved with the account key wrapped for this device (its Start over mark goes). False when it was not
 * pending (a race).
 */
export function approveDevice(db, userId, id, { wrappedKey, approvedBy }, now = Date.now()) {
  const res = db
    .prepare(
      `UPDATE devices SET status = 'approved', wrapped_key = ?, approved_by = ?, approved_at = ?, reset_by = NULL, reset_at = NULL
       WHERE id = ? AND user_id = ? AND status = 'pending'`,
    )
    .run(wrappedKey, approvedBy ?? null, now, id, userId);
  return res.changes === 1;
}

export const wrappedKeyOf = (db, userId, id) =>
  db.prepare("SELECT wrapped_key FROM devices WHERE id = ? AND user_id = ? AND status = 'approved'").get(id, userId)?.wrapped_key;

// ---- the account key ------------------------------------------------------------------------------------------------

export const getKey = (db, userId) =>
  db.prepare('SELECT key_id, recovery, created_at, created_by, reset_by, reset_at FROM device_keys WHERE user_id = ?').get(userId);

/**
 * Creates the account key and approves the creating device, in one transaction. False when a key exists already. A key
 * made after a Start over keeps that Start over's mark (the newest of the account's devices).
 */
export function createKey(db, userId, { keyId, recovery, wrappedKey, deviceId }, now = Date.now()) {
  return inTransaction(db, () => {
    if (getKey(db, userId)) return false;
    const reset = lastReset(db, userId);
    db.prepare('INSERT INTO device_keys (user_id, key_id, recovery, created_at, created_by, reset_by, reset_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      userId,
      keyId,
      recovery,
      now,
      deviceId,
      reset?.by ?? null,
      reset?.at ?? null,
    );
    db.prepare(
      `UPDATE devices SET status = 'approved', wrapped_key = ?, approved_by = NULL, approved_at = ?, reset_by = NULL, reset_at = NULL
       WHERE id = ? AND user_id = ?`,
    ).run(wrappedKey, now, deviceId, userId);
    return true;
  });
}

export function setRecovery(db, userId, recovery) {
  db.prepare('UPDATE device_keys SET recovery = ? WHERE user_id = ?').run(recovery, userId);
}

/**
 * Start over: no key, no catalogs, every device pending again without a wrapped key. Every device that held the key
 * (approved) or carries an older mark is marked: reset_by = the device that started over (NULL: a session without
 * one), reset_at = now. A device that held the old key never follows by itself: it shows the mark and connects again
 * like a new device. A pending device that never had the key is not marked (nothing to warn about).
 */
export function resetKey(db, userId, { by = null } = {}, now = Date.now()) {
  return inTransaction(db, () => {
    const had = db.prepare('DELETE FROM device_keys WHERE user_id = ?').run(userId).changes;
    db.prepare("UPDATE devices SET reset_by = ?, reset_at = ? WHERE user_id = ? AND (status = 'approved' OR reset_at IS NOT NULL)").run(by, now, userId);
    db.prepare(
      `UPDATE devices SET status = 'pending', wrapped_key = NULL, approved_by = NULL, approved_at = NULL, requested_at = NULL,
         catalog = NULL, catalog_rev = NULL, catalog_count = NULL, catalog_size = NULL, catalog_at = NULL
       WHERE user_id = ?`,
    ).run(userId);
    return had > 0;
  });
}

// ---- catalogs -------------------------------------------------------------------------------------------------------

/** Stores a newer catalog (compare-and-set on rev). Returns the stored rev when `rev` is not newer. */
export function putCatalog(db, userId, id, { rev, count, sealed }, now = Date.now()) {
  const res = db
    .prepare(
      `UPDATE devices SET catalog = ?, catalog_rev = ?, catalog_count = ?, catalog_size = ?, catalog_at = ?
       WHERE id = ? AND user_id = ? AND (catalog_rev IS NULL OR catalog_rev < ?)`,
    )
    .run(sealed, rev, count, sealed.length, now, id, userId, rev);
  if (res.changes === 1) return { ok: true };
  return { ok: false, rev: db.prepare('SELECT catalog_rev FROM devices WHERE id = ?').get(id)?.catalog_rev ?? 0 };
}

export function clearCatalog(db, userId, id) {
  return db
    .prepare(
      `UPDATE devices SET catalog = NULL, catalog_rev = NULL, catalog_count = NULL, catalog_size = NULL, catalog_at = NULL
       WHERE id = ? AND user_id = ? AND catalog_rev IS NOT NULL`,
    )
    .run(id, userId).changes;
}

export function getCatalog(db, userId, id) {
  return db.prepare('SELECT catalog_rev, catalog_count, catalog, catalog_at FROM devices WHERE id = ? AND user_id = ? AND catalog IS NOT NULL').get(id, userId);
}

// ---- relay usage ----------------------------------------------------------------------------------------------------

export const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export const relayUsed = (db, userId, day) => db.prepare('SELECT bytes FROM device_relay_usage WHERE user_id = ? AND day = ?').get(userId, day)?.bytes ?? 0;

export function addRelayUsage(db, userId, day, bytes) {
  db.prepare(
    `INSERT INTO device_relay_usage (user_id, day, bytes) VALUES (?, ?, ?)
     ON CONFLICT (user_id, day) DO UPDATE SET bytes = bytes + excluded.bytes`,
  ).run(userId, day, bytes);
}

/** Drops days older than `keepDays` (the quota only reads today). */
export function pruneRelayUsage(db, keepDays = 31, now = Date.now()) {
  db.prepare('DELETE FROM device_relay_usage WHERE day < ?').run(utcDay(now - keepDays * 24 * 3600_000));
}
