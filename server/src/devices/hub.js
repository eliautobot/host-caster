// Your devices: the hub. One WebSocket per device (ws, noServer, upgraded on /api/devices/socket?ticket=). It only
// introduces an account's devices to each other: presence, sealed signals between approved devices, and (when the
// relay is on) binary frames of AES-GCM ciphertext it cannot read. Sockets and presence live in memory (one process).
//
// server -> client: {t:'hello', me, online, now} on open, {t:'presence', online}, {t:'devices'} (the list changed),
// {t:'sync'} (another session of the account stored synced data: pull now; it carries nothing), {t:'signal', from, data}, {t:'signal-failed', to, reason}, {t:'pair', from, data}, {t:'pair-failed', to, reason},
// {t:'relay-failed', to, reason}, {t:'removed'} then close, {t:'pong', now} (now = server ms: clients keep a clock
// offset). client -> server: {t:'signal', to, data}, {t:'pair', to, data}, {t:'ping'}, binary = 16-byte target id +
// payload (forwarded with the first 16 bytes replaced by the sender's id).
// Pairing (a new device and an approved one compare a 6-digit code): plaintext messages of <= 4 KB, only between a
// pending and an approved device of one account, both online; 30 per device and minute.
// Close codes: 4000 replaced (a newer socket of the device, or it moved to another session), 4001 signed out (the
// session was deleted or expired), 4002 removed (the device was deleted), 1008 protocol, 1009 frame too big, 1001
// server stopping.
import { STATUS_CODES } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { sha256 } from '../crypto.js';
import { createRelayQuota } from './quota.js';
import { touchDevice } from './store.js';

export const SOCKET_PATH = '/api/devices/socket';
export const MAX_TEXT = 64 * 1024;
/** a relay frame: the 16-byte device id + up to 256 KB */
export const MAX_BINARY = 256 * 1024 + 16;
export const MAX_SIGNAL = 32 * 1024;
export const MAX_PAIR = 4 * 1024;
/** pair messages per device and window (a pairing is three or four each way) */
export const PAIR_PER_WINDOW = 30;
const PAIR_WINDOW = 60_000;
export const CLOSE = Object.freeze({ replaced: 4000, signedOut: 4001, removed: 4002, protocol: 1008, tooBig: 1009, stopping: 1001 });
/** a target that reads slower than this is behind on relayed bytes: frames to it are refused (offline) */
const RELAY_BUFFER_MAX = 16 * 1024 * 1024;
/** text messages per socket and window (signals while links open come in bursts of a few dozen) */
const TEXT_PER_WINDOW = 1000;
const TEXT_WINDOW = 10_000;
const TICKETS_PER_DEVICE = 10;
const FLUSH_EVERY = 5000;
const LOOKUP_TTL = 2000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const noop = () => {};

export const idToBytes = (id) => Buffer.from(id.replace(/-/g, ''), 'hex');

export function bytesToId(buf) {
  const h = buf.toString('hex', 0, 16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Answers an upgrade request without upgrading (plain HTTP, JSON error body) and closes the connection. */
function reject(socket, status, code, message) {
  const body = JSON.stringify({ error: { code, message } });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Type: application/json\r\n` +
      `Cache-Control: no-store\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function createHub(app) {
  const db = app.db;
  const cfg = app.config.devices;
  const log = app.log;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BINARY, perMessageDeflate: false, clientTracking: false });
  /** sha256(ticket) -> { userId, sessionId, deviceId, expires } */
  const tickets = new Map();
  /** deviceId -> the device's current socket */
  const conns = new Map();
  /** userId -> the account's current sockets */
  const byUser = new Map();
  /** deviceId -> { count, start } pair messages in the current minute (kept across reconnects) */
  const pairRate = new Map();
  const quota = createRelayQuota({ db, mbPerDay: cfg.relayMbPerDay, log });
  const flushUsage = () => quota.flush((userId) => byUser.has(userId));
  let closing = false;

  const q = {
    session: db.prepare('SELECT user_id, expires_at FROM sessions WHERE id = ?'),
    device: db.prepare('SELECT session_id, status FROM devices WHERE id = ? AND user_id = ?'),
    approved: db.prepare("SELECT 1 AS ok FROM devices WHERE id = ? AND user_id = ? AND status = 'approved'"),
  };

  // ---- tickets ------------------------------------------------------------------------------------------------------

  function issueTicket({ userId, sessionId, deviceId }) {
    const now = Date.now();
    let mine = 0;
    let oldestMine;
    for (const [k, t] of tickets) {
      if (t.expires <= now) tickets.delete(k);
      else if (t.deviceId === deviceId) {
        mine++;
        oldestMine ??= k;
      }
    }
    if (mine >= TICKETS_PER_DEVICE) tickets.delete(oldestMine);
    const ticket = randomBytes(32).toString('base64url');
    tickets.set(sha256(ticket), { userId, sessionId, deviceId, expires: now + cfg.ticketTtlMs });
    return ticket;
  }

  /** One use: the ticket is gone after this, valid or not. */
  function takeTicket(raw) {
    if (!raw || raw.length > 128) return undefined;
    const key = sha256(raw);
    const t = tickets.get(key);
    tickets.delete(key);
    return t && t.expires > Date.now() ? t : undefined;
  }

  /** The ticket's session still signed in and its device still this session's: the device's status, else undefined. */
  function bindingStatus(t) {
    const s = q.session.get(t.sessionId);
    if (!s || s.user_id !== t.userId || s.expires_at < Date.now()) return undefined;
    const row = q.device.get(t.deviceId, t.userId);
    return row && row.session_id === t.sessionId ? row.status : undefined;
  }

  // ---- sockets ------------------------------------------------------------------------------------------------------

  const sendRaw = (conn, text) => {
    if (conn.ws.readyState === 1) conn.ws.send(text);
  };
  const send = (conn, obj) => sendRaw(conn, JSON.stringify(obj));

  const onlineIds = (userId) => [...new Set([...(byUser.get(userId) ?? [])].map((c) => c.deviceId))].sort();

  function presence(userId, except) {
    const set = byUser.get(userId);
    if (!set?.size) return;
    const text = JSON.stringify({ t: 'presence', online: onlineIds(userId) });
    for (const c of set) if (c !== except) sendRaw(c, text);
  }

  /** Takes a socket out of the maps. True when it was its device's current socket (the device goes offline). */
  function detach(conn) {
    if (conn.detached) return false;
    conn.detached = true;
    const set = byUser.get(conn.userId);
    set?.delete(conn);
    if (set && !set.size) byUser.delete(conn.userId);
    if (conns.get(conn.deviceId) !== conn) return false;
    conns.delete(conn.deviceId);
    if (!closing) touchDevice(db, conn.deviceId);
    return true;
  }

  function drop(conn, code, reason, hard = false) {
    const wasOnline = detach(conn);
    try {
      if (hard) conn.ws.terminate();
      else conn.ws.close(code, reason);
    } catch {
      conn.ws.terminate();
    }
    if (wasOnline && !closing) presence(conn.userId);
  }

  function attach(ws, t, status) {
    const conn = {
      ws,
      userId: t.userId,
      sessionId: t.sessionId,
      deviceId: t.deviceId,
      idBytes: idToBytes(t.deviceId),
      status,
      missed: 0,
      textCount: 0,
      textWindow: Date.now(),
      lookups: new Map(),
      relayFails: new Map(),
      detached: false,
    };
    const old = conns.get(t.deviceId);
    conns.set(t.deviceId, conn);
    if (!byUser.has(t.userId)) byUser.set(t.userId, new Set());
    byUser.get(t.userId).add(conn);
    if (old) drop(old, CLOSE.replaced, 'replaced by a newer connection');
    touchDevice(db, t.deviceId);
    ws.on('pong', () => {
      conn.missed = 0;
    });
    ws.on('message', (data, isBinary) => {
      try {
        onMessage(conn, data, isBinary);
      } catch (err) {
        log.error({ err }, 'devices hub: message failed');
      }
    });
    ws.on('close', () => {
      if (detach(conn) && !closing) presence(conn.userId);
    });
    ws.on('error', noop);
    send(conn, { t: 'hello', me: conn.deviceId, online: onlineIds(conn.userId), now: Date.now() });
    if (!old) presence(conn.userId, conn);
  }

  /** Re-reads the socket's session and device: signed out, removed or moved to another session closes it. */
  function verify(conn, now = Date.now()) {
    const s = q.session.get(conn.sessionId);
    if (!s || s.user_id !== conn.userId || s.expires_at < now) {
      drop(conn, CLOSE.signedOut, 'signed out');
      return false;
    }
    const row = q.device.get(conn.deviceId, conn.userId);
    if (!row) {
      send(conn, { t: 'removed' });
      drop(conn, CLOSE.removed, 'removed');
      return false;
    }
    if (row.session_id !== conn.sessionId) {
      drop(conn, CLOSE.replaced, 'connected from another session');
      return false;
    }
    conn.status = row.status;
    return true;
  }

  // ---- messages -----------------------------------------------------------------------------------------------------

  function onMessage(conn, data, isBinary) {
    if (conn.detached) return;
    if (isBinary) return relay(conn, data);
    if (data.length > MAX_TEXT) return drop(conn, CLOSE.tooBig, 'message too big');
    const now = Date.now();
    if (now - conn.textWindow > TEXT_WINDOW) {
      conn.textWindow = now;
      conn.textCount = 0;
    }
    if (++conn.textCount > TEXT_PER_WINDOW) return drop(conn, CLOSE.protocol, 'too many messages');
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return undefined;
    }
    if (msg?.t === 'ping') return send(conn, { t: 'pong', now: Date.now() });
    if (msg?.t === 'signal') return signal(conn, msg);
    if (msg?.t === 'pair') return pair(conn, msg);
    return undefined;
  }

  /** One more pair message from this device in the current minute; false past PAIR_PER_WINDOW. */
  function pairAllowed(deviceId, now) {
    let r = pairRate.get(deviceId);
    if (!r || now - r.start >= PAIR_WINDOW) {
      if (pairRate.size >= 10_000) {
        for (const [id, x] of pairRate) if (now - x.start >= PAIR_WINDOW) pairRate.delete(id);
      }
      r = { count: 0, start: now };
      pairRate.set(deviceId, r);
    }
    return ++r.count <= PAIR_PER_WINDOW;
  }

  /**
   * Pairing messages: forwarded only between a pending and an approved device of the same account, both online (the
   * statuses are the current ones: an approval re-reads every socket). Else pair-failed: 'offline' (a device of the
   * account that could pair but has no socket), 'not_allowed', 'limit'.
   */
  function pair(conn, msg) {
    const to = msg.to;
    if (typeof to !== 'string' || to.length > 64) return;
    const fail = (reason) => send(conn, { t: 'pair-failed', to, reason });
    if (!pairAllowed(conn.deviceId, Date.now())) return fail('limit');
    if (!UUID.test(to) || to === conn.deviceId || typeof msg.data !== 'string' || Buffer.byteLength(msg.data) > MAX_PAIR) return fail('not_allowed');
    const pairs = (a, b) => (a === 'approved' && b === 'pending') || (a === 'pending' && b === 'approved');
    const target = conns.get(to);
    if (target && target.userId === conn.userId) {
      if (!pairs(conn.status, target.status)) return fail('not_allowed');
      return send(target, { t: 'pair', from: conn.deviceId, data: msg.data });
    }
    const row = q.device.get(to, conn.userId);
    return fail(row && pairs(conn.status, row.status) ? 'offline' : 'not_allowed');
  }

  /**
   * Where `to` stands for a message from `conn`: its socket (online, approved, same account), 'offline' (an approved
   * device of the account without a socket) or 'not_allowed' (pending, another account's, unknown, itself).
   */
  function reach(conn, to) {
    if (to === conn.deviceId || conn.status !== 'approved') return 'not_allowed';
    const target = conns.get(to);
    if (target && target.userId === conn.userId) return target.status === 'approved' ? target : 'not_allowed';
    const now = Date.now();
    const seen = conn.lookups.get(to);
    if (seen && now - seen.at < LOOKUP_TTL) return seen.state;
    const state = q.approved.get(to, conn.userId) ? 'offline' : 'not_allowed';
    if (conn.lookups.size >= 200) conn.lookups.delete(conn.lookups.keys().next().value);
    conn.lookups.set(to, { state, at: now });
    return state;
  }

  function signal(conn, msg) {
    const to = msg.to;
    if (typeof to !== 'string' || to.length > 64) return;
    const fail = (reason) => send(conn, { t: 'signal-failed', to, reason });
    if (!UUID.test(to) || typeof msg.data !== 'string' || Buffer.byteLength(msg.data) > MAX_SIGNAL) return fail('not_allowed');
    const target = reach(conn, to);
    if (typeof target === 'string') return fail(target);
    send(target, { t: 'signal', from: conn.deviceId, data: msg.data });
  }

  /** relay-failed at most once a second per target and reason (a sender may have frames in flight) */
  function relayFail(conn, to, reason) {
    const now = Date.now();
    const prev = conn.relayFails.get(to);
    if (prev && prev.reason === reason && now - prev.at < 1000) return;
    if (conn.relayFails.size >= 200) conn.relayFails.delete(conn.relayFails.keys().next().value);
    conn.relayFails.set(to, { reason, at: now });
    send(conn, { t: 'relay-failed', to, reason });
  }

  function relay(conn, data) {
    if (data.length <= 16) return drop(conn, CLOSE.protocol, 'relay frame without payload');
    const to = bytesToId(data);
    if (!cfg.relay) return relayFail(conn, to, 'off');
    const target = reach(conn, to);
    if (typeof target === 'string') return relayFail(conn, to, target);
    if (target.ws.bufferedAmount > RELAY_BUFFER_MAX) return relayFail(conn, to, 'offline');
    if (!quota.spend(conn.userId, data.length)) return relayFail(conn, to, 'limit');
    conn.idBytes.copy(data, 0);
    target.ws.send(data, { binary: true });
  }

  // ---- timers -------------------------------------------------------------------------------------------------------

  /** Every DEVICES_PING_MS: ping (two missed pongs close the socket) and re-check each socket's session and device. */
  function tick() {
    const now = Date.now();
    for (const [id, r] of pairRate) if (now - r.start >= PAIR_WINDOW) pairRate.delete(id);
    for (const conn of [...conns.values()]) {
      if (conn.missed >= 2) {
        drop(conn, CLOSE.protocol, 'no pong', true);
        continue;
      }
      conn.missed++;
      try {
        conn.ws.ping(undefined, undefined, noop);
      } catch {
        // closing already
      }
      verify(conn, now);
    }
  }

  const timers = [setInterval(tick, cfg.pingMs), setInterval(flushUsage, FLUSH_EVERY)];
  for (const t of timers) t.unref();

  return {
    issueTicket,
    isOnline: (deviceId) => conns.has(deviceId),
    onlineIds,

    /**
     * The account's device list changed: every socket re-reads its device (a removed one gets {t:'removed'} and
     * closes, one moved to another session closes) and the rest get {t:'devices'}.
     */
    changed(userId) {
      const set = byUser.get(userId);
      if (!set?.size) return;
      const text = JSON.stringify({ t: 'devices' });
      for (const conn of [...set]) {
        conn.lookups.clear();
        if (verify(conn)) sendRaw(conn, text);
      }
    },

    /**
     * Another device stored synced data (the doc or items): the account's other sockets get {t:'sync'} and pull now
     * instead of at their next focus or 5-minute round. The sockets of `exceptSessionId` (the one that pushed) get
     * nothing. Pending devices get it too: syncing goes by session, not by approval, and the nudge says nothing.
     */
    synced(userId, exceptSessionId) {
      const set = byUser.get(userId);
      if (!set?.size) return;
      const text = JSON.stringify({ t: 'sync' });
      for (const conn of set) if (conn.sessionId !== exceptSessionId) sendRaw(conn, text);
    },

    /** After a sign-out or account deletion: the account's sockets whose session ended close now. */
    recheckUser(userId) {
      for (const conn of [...(byUser.get(userId) ?? [])]) verify(conn);
    },

    /**
     * node:http 'upgrade' handler. Returns false for other paths. A missing, used or expired ticket (or one whose
     * session or device is gone) is a 401 before any upgrade.
     */
    handleUpgrade(req, socket, head) {
      let url;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return false;
      }
      if (url.pathname !== SOCKET_PATH) return false;
      socket.on('error', noop);
      if (closing) {
        reject(socket, 503, 'stopping', 'The server is restarting. Try again in a moment.');
        return true;
      }
      const t = takeTicket(url.searchParams.get('ticket'));
      const status = t && bindingStatus(t);
      if (!status) {
        reject(socket, 401, 'ticket_invalid', 'That connection ticket is used, expired or unknown. Ask for a new one.');
        return true;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (closing) return ws.terminate();
        // the session or device may have gone while the handshake ran
        const current = bindingStatus(t);
        if (!current) return ws.close(CLOSE.signedOut, 'signed out');
        return attach(ws, t, current);
      });
      return true;
    },

    flushUsage,
    /** relayed today by the account (stored + not yet written) */
    relayUsedToday: (userId) => quota.usedToday(userId),
    get size() {
      return conns.size;
    },

    /** Server stop: last seen stored, every socket closed (1001), unflushed relay usage written. */
    async close() {
      if (closing) return;
      const now = Date.now();
      for (const conn of conns.values()) touchDevice(db, conn.deviceId, now);
      flushUsage();
      closing = true;
      for (const t of timers) clearInterval(t);
      const open = [...conns.values()];
      const done = Promise.all(open.map((c) => new Promise((resolve) => (c.ws.readyState === 3 ? resolve() : c.ws.once('close', resolve)))));
      for (const conn of open) drop(conn, CLOSE.stopping, 'server stopping');
      let timer;
      await Promise.race([done, new Promise((resolve) => (timer = setTimeout(resolve, 1000)))]);
      clearTimeout(timer);
      for (const conn of open) if (conn.ws.readyState !== 3) conn.ws.terminate();
      tickets.clear();
      wss.close();
    },
  };
}
