// Your devices: REST routes (.work/device-share.md "Server"). A person's own signed-in devices find each other here;
// the server only introduces them, keeps their sealed song lists (catalogs) and hands out hub tickets. "The session's
// device" (me) is the row bound to this session. Every list change tells the account's sockets {t:'devices'}.
import { requireUser } from '../auth/session.js';
import { HttpError } from '../errors.js';
import { SOCKET_PATH } from './hub.js';
import { iceServersFor } from './ice.js';
import * as store from './store.js';
import {
  SERVING_PLATFORMS,
  UUID,
  bad,
  boolOf,
  catalogOf,
  keyIdOf,
  nameOf,
  platformOf,
  publicKeyOf,
  recoveryOf,
  wrappedKeyOf,
} from './validate.js';

const SMALL = { bodyLimit: 64 * 1024 };
/** a 12 MB sealed catalog in JSON, with room to spare (the server default is 8 MB) */
const CATALOG_BODY = { bodyLimit: 16 * 1024 * 1024 };

const notFound = () => new HttpError(404, 'device_not_found', 'That device is not one of your devices');
const noDevice = () => new HttpError(409, 'no_device', 'This device is not connected to Your devices yet');
const notPending = () => new HttpError(409, 'not_pending', 'That device is approved already');
const noKey = (status = 404) => new HttpError(status, 'no_key', 'Your devices are not set up on this account yet');

const notApproved = () => new HttpError(403, 'not_approved', 'Approve this device first, from one of your devices or with your recovery key');

export async function deviceRoutes(app) {
  const db = app.db;
  const hub = app.deviceHub;
  const challenges = app.deviceChallenges;
  const api = (row) => store.toApiDevice(row, hub.isOnline(row.id));

  /** this session's device row, if any */
  const me = (req) => store.sessionDevice(db, req.user.id, req.auth?.sessionId);
  function needMe(req) {
    const mine = me(req);
    if (!mine) throw noDevice();
    return mine;
  }
  function needApproved(req) {
    const mine = needMe(req);
    if (mine.status !== 'approved') throw notApproved();
    return mine;
  }
  /**
   * Managing the account's devices (approve, deny, remove or rename another device, a new recovery key) takes a session
   * whose own device is approved: a session without a device is refused the same way (403 not_approved).
   */
  function needManager(req) {
    const mine = me(req);
    if (mine?.status !== 'approved') throw notApproved();
    return mine;
  }
  const isMine = (req, device) => device.session_id != null && device.session_id === req.auth?.sessionId;
  /** a device of this account by id ('me' = this session's); anything else is 404 */
  function deviceOf(req, id) {
    const row = id === 'me' ? me(req) : UUID.test(String(id)) ? store.getDevice(db, req.user.id, id) : undefined;
    if (!row) throw notFound();
    return row;
  }
  /** pending devices nobody used for 7 days go (never this session's or an online one) */
  function prune(userId, mine) {
    const keep = new Set(hub.onlineIds(userId));
    if (mine) keep.add(mine.id);
    if (store.prunePending(db, userId, keep)) hub.changed(userId);
  }

  app.get('/api/devices', async (req) => {
    const user = requireUser(req);
    const mine = me(req);
    // a device that asks is in use (last seen; a pending one is not pruned while it keeps asking)
    if (mine && Date.now() - (mine.last_seen_at ?? 0) > 60_000) store.touchDevice(db, mine.id);
    prune(user.id, mine);
    return {
      me: mine?.id ?? null,
      key: store.toApiKey(store.getKey(db, user.id)),
      // the newest Start over mark of the account's devices (there while the key is gone too)
      reset: store.lastReset(db, user.id),
      relay: app.config.devices.relay,
      devices: store.listDevices(db, user.id).map(api),
    };
  });

  // A rebind proof challenge (proof.js): an ephemeral server key, 2 minutes, one use, for this session only.
  app.post('/api/devices/challenge', async (req, reply) => {
    const user = requireUser(req);
    const c = challenges.issue({ userId: user.id, sessionId: req.auth.sessionId });
    return reply.status(201).send({ id: c.id, serverKey: c.serverKey, expiresAt: c.expiresAt });
  });

  // Registers this session's device (pending), or with `id` + the same public key rebinds that device to this session.
  app.post('/api/devices', SMALL, async (req, reply) => {
    const user = requireUser(req);
    const sessionId = req.auth.sessionId;
    const b = req.body ?? {};
    const name = nameOf(b.name);
    const platform = platformOf(b.platform);
    const publicKey = publicKeyOf(b.publicKey);
    const serves = SERVING_PLATFORMS.has(platform) && boolOf(b.serves, 'serves') === true;

    if (b.id !== undefined && b.id !== null) {
      const cur = typeof b.id === 'string' && UUID.test(b.id) ? store.getDevice(db, user.id, b.id) : undefined;
      if (!cur) throw notFound();
      if (cur.public_key !== publicKey) {
        throw new HttpError(409, 'device_key_mismatch', 'That device was set up with another key. Connect this device again.');
      }
      // moving a row to this session needs proof of the device's private key (its public key is in every list)
      if (cur.session_id !== sessionId) {
        const reason = challenges.check(b.proof, { userId: user.id, sessionId, deviceId: cur.id, publicKey });
        if (reason) {
          throw new HttpError(409, 'proof_required', 'This device could not prove it is the same device. Try again.', { reason });
        }
      }
      const device = store.inTransaction(db, () => {
        store.releaseSession(db, user.id, sessionId, cur.id);
        return store.rebindDevice(db, user.id, cur.id, sessionId);
      });
      hub.changed(user.id);
      return { device: api(device) };
    }

    const device = store.inTransaction(db, () => {
      store.releaseSession(db, user.id, sessionId);
      const keep = new Set(hub.onlineIds(user.id));
      store.prunePending(db, user.id, keep);
      if (store.countDevices(db, user.id) >= app.config.devices.max) {
        throw new HttpError(409, 'devices_limit', `An account can have up to ${app.config.devices.max} devices. Remove one you no longer use.`, {
          max: app.config.devices.max,
        });
      }
      return store.insertDevice(db, { userId: user.id, sessionId, name, platform, publicKey, serves });
    });
    hub.changed(user.id);
    return reply.status(201).send({ device: api(device) });
  });

  // Rename this device, or another one from an approved device; sharing is switched only on the device itself.
  app.patch('/api/devices/:id', SMALL, async (req) => {
    const user = requireUser(req);
    const device = deviceOf(req, req.params.id);
    const b = req.body ?? {};
    const patch = {};
    if (b.name !== undefined) {
      patch.name = nameOf(b.name);
      if (!isMine(req, device)) needManager(req);
    }
    if (boolOf(b.serves, 'serves') !== undefined) {
      if (!isMine(req, device)) {
        throw new HttpError(403, 'not_this_device', 'Sharing is switched on and off on the device itself');
      }
      patch.serves = b.serves && SERVING_PLATFORMS.has(device.platform);
    }
    if (!Object.keys(patch).length) throw bad('name', 'Nothing to change: send name or serves');
    const next = store.updateDevice(db, user.id, device.id, patch);
    hub.changed(user.id);
    return { device: api(next) };
  });

  // Remove a device (its catalog goes with it; its socket gets {t:'removed'} and closes, the others get {t:'devices'}).
  // This session's own device always; another one only from an approved device.
  app.delete('/api/devices/:id', async (req, reply) => {
    const user = requireUser(req);
    const device = deviceOf(req, req.params.id);
    if (!isMine(req, device)) needManager(req);
    store.deleteDevice(db, user.id, device.id);
    hub.changed(user.id);
    return reply.status(204).send();
  });

  // ---- the account key ----------------------------------------------------------------------------------------------

  // First device: the account key's fingerprint and recovery blob; this session's device is approved with its copy.
  app.post('/api/devices/key', SMALL, async (req, reply) => {
    const user = requireUser(req);
    const b = req.body ?? {};
    const keyId = keyIdOf(b.keyId);
    const recovery = recoveryOf(b.recovery);
    const wrappedKey = wrappedKeyOf(b.wrappedKey);
    const mine = needMe(req);
    if (!store.createKey(db, user.id, { keyId, recovery, wrappedKey, deviceId: mine.id })) {
      throw new HttpError(409, 'key_exists', 'Your devices are set up on this account already. Connect this device instead.');
    }
    hub.changed(user.id);
    const key = store.getKey(db, user.id);
    return reply.status(201).send({ key: { id: key.key_id, createdAt: key.created_at }, device: api(store.getDevice(db, user.id, mine.id)) });
  });

  app.get('/api/devices/key', async (req) => {
    const user = requireUser(req);
    const key = store.getKey(db, user.id);
    if (!key) throw noKey();
    return { keyId: key.key_id, recovery: key.recovery, createdAt: key.created_at };
  });

  // New recovery key: replaces the recovery blob (an approved device that holds the same key).
  app.put('/api/devices/key/recovery', SMALL, async (req) => {
    const user = requireUser(req);
    const b = req.body ?? {};
    const keyId = keyIdOf(b.keyId);
    const recovery = recoveryOf(b.recovery);
    needManager(req);
    const key = store.getKey(db, user.id);
    if (!key) throw noKey(409);
    if (key.key_id !== keyId) throw new HttpError(409, 'key_mismatch', 'The key changed on another device. Refresh and try again.');
    store.setRecovery(db, user.id, recovery);
    return { ok: true };
  });

  // Start over: no key, no catalogs, every device pending again (they approve again) and the ones that held the key
  // marked with who started over and when. Any session of the account may (the only way back when every device and
  // the recovery key are lost). The app asks first.
  app.delete('/api/devices/key', async (req, reply) => {
    const user = requireUser(req);
    store.resetKey(db, user.id, { by: me(req)?.id ?? null });
    hub.changed(user.id);
    return reply.status(204).send();
  });

  // ---- approving ----------------------------------------------------------------------------------------------------

  app.post('/api/devices/:id/approve', SMALL, async (req) => {
    const user = requireUser(req);
    const wrappedKey = wrappedKeyOf(req.body?.wrappedKey);
    const mine = needManager(req);
    // a v2 wrap (pairing MAC) names its approver: it must be this session's device (the MAC itself is the devices' to check)
    const wrap = JSON.parse(wrappedKey);
    if (wrap.v === 2 && wrap.by !== mine.id) throw bad('wrappedKey', 'wrappedKey.by must be the approving device');
    const device = deviceOf(req, req.params.id);
    if (device.status !== 'pending') throw notPending();
    if (!store.approveDevice(db, user.id, device.id, { wrappedKey, approvedBy: mine.id })) throw notPending();
    hub.changed(user.id);
    return { device: api(store.getDevice(db, user.id, device.id)) };
  });

  app.post('/api/devices/:id/deny', SMALL, async (req, reply) => {
    const user = requireUser(req);
    needManager(req);
    const device = deviceOf(req, req.params.id);
    if (device.status !== 'pending') throw notPending();
    store.deleteDevice(db, user.id, device.id);
    hub.changed(user.id);
    return reply.status(204).send();
  });

  // This session's pending device opened the recovery blob with the recovery key and approves itself.
  app.post('/api/devices/me/recover', SMALL, async (req) => {
    const user = requireUser(req);
    const wrappedKey = wrappedKeyOf(req.body?.wrappedKey);
    const mine = needMe(req);
    if (!store.getKey(db, user.id)) throw noKey(409);
    if (mine.status !== 'pending') throw notPending();
    if (!store.approveDevice(db, user.id, mine.id, { wrappedKey, approvedBy: 'recovery' })) throw notPending();
    hub.changed(user.id);
    return { device: api(store.getDevice(db, user.id, mine.id)) };
  });

  // This device's copy of the account key (wrapped for its own public key).
  app.get('/api/devices/me/key', async (req) => {
    const user = requireUser(req);
    const mine = needMe(req);
    const key = store.getKey(db, user.id);
    const wrappedKey = mine.status === 'approved' && store.wrappedKeyOf(db, user.id, mine.id);
    if (!key || !wrappedKey) throw new HttpError(404, 'no_key', 'This device is not approved yet');
    return { wrappedKey, keyId: key.key_id };
  });

  // ---- catalogs -----------------------------------------------------------------------------------------------------

  app.put('/api/devices/me/catalog', CATALOG_BODY, async (req) => {
    const user = requireUser(req);
    const catalog = catalogOf(req.body);
    const mine = needApproved(req);
    if (!mine.serves) throw new HttpError(409, 'not_sharing', 'Turn on Share music from this device first');
    const now = Date.now();
    const res = store.putCatalog(db, user.id, mine.id, catalog, now);
    if (!res.ok) throw new HttpError(409, 'stale_rev', 'A newer song list of this device is stored already', { rev: res.rev });
    hub.changed(user.id);
    return { rev: catalog.rev, count: catalog.count, size: catalog.sealed.length, updatedAt: now };
  });

  app.delete('/api/devices/me/catalog', async (req, reply) => {
    const user = requireUser(req);
    const mine = needMe(req);
    if (store.clearCatalog(db, user.id, mine.id)) hub.changed(user.id);
    return reply.status(204).send();
  });

  app.get('/api/devices/:id/catalog', async (req) => {
    const user = requireUser(req);
    needApproved(req);
    const device = deviceOf(req, req.params.id);
    const row = store.getCatalog(db, user.id, device.id);
    if (!row) throw new HttpError(404, 'no_catalog', 'That device shares no songs');
    return { rev: row.catalog_rev, count: row.catalog_count, sealed: row.catalog, updatedAt: row.catalog_at };
  });

  // ---- the hub --------------------------------------------------------------------------------------------------------

  // A one-time ticket (60 s) for the socket, bound to this account, session and device, with the ICE servers to use.
  app.post('/api/devices/socket', async (req) => {
    const user = requireUser(req);
    const mine = needMe(req);
    const ticket = hub.issueTicket({ userId: user.id, sessionId: req.auth.sessionId, deviceId: mine.id });
    return { ticket, path: SOCKET_PATH, iceServers: iceServersFor(app.config.devices), relay: app.config.devices.relay };
  });
}
