// Your devices test helpers: device key pairs, stand-ins for the sealed blobs (the server never opens them), sessions
// of one account (one device per session) and a WebSocket client on Node's global WebSocket.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { createSession } from '../src/auth/session.js';
import { localUser } from './helpers.js';

const b64u = (n) => randomBytes(n).toString('base64url');

/** A P-256 public key as the apps send it: the raw uncompressed point, base64url (87 characters). */
export function publicKey() {
  const { publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = pub.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
}

const subtle = globalThis.crypto.subtle;
const te = (s) => new TextEncoder().encode(s);

/** A device key pair as the app makes it (WebCrypto ECDH P-256): { publicKey (raw, base64url), privateKey }. */
export async function deviceKeys() {
  const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const raw = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
  return { publicKey: Buffer.from(raw).toString('base64url'), privateKey: kp.privateKey };
}

/**
 * The rebind mac as the app computes it with WebCrypto: HMAC-SHA-256(HKDF(ECDH(sk, serverKey), salt te(challenge id),
 * info te('hc-rebind')), te(deviceId)), base64url.
 */
export async function rebindMacWeb(privateKey, serverKey, challengeId, deviceId) {
  const pub = await subtle.importKey('raw', Buffer.from(serverKey, 'base64url'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: pub }, privateKey, 256);
  const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const k = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te(challengeId), info: te('hc-rebind') },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
  return Buffer.from(await subtle.sign('HMAC', k, te(deviceId))).toString('base64url');
}

/** A challenge from session `s` answered for `deviceId` with `keys`: the proof a rebind sends. */
export async function proofFor(s, deviceId, keys) {
  const res = await s.call('POST', '/api/devices/challenge');
  assert.equal(res.statusCode, 201, res.body);
  const { id, serverKey } = res.json();
  return { challenge: id, mac: await rebindMacWeb(keys.privateKey, serverKey, id, deviceId) };
}

/** Rebinds `device` (from register/setUp: it carries its keys) to session `s` with a proof. Returns the device. */
export async function rebind(s, device, body = {}, status = 200) {
  const keys = device.keys;
  assert.ok(keys, 'the device keeps its keys (register made them)');
  return register(s, { id: device.id, publicKey: keys.publicKey, proof: await proofFor(s, device.id, keys), ...body }, status);
}

export const keyId = () => b64u(17).slice(0, 22);
/** the account key sealed with the recovery key: iv 12 + key 32 + tag 16 bytes */
export const recoveryBlob = () => b64u(60);
export const wrapped = () => JSON.stringify({ v: 1, epk: publicKey(), box: b64u(60) });
export const sealed = (bytes = 300) => b64u(bytes);

/** Another session (an app's bearer token) of the same account. */
export function sessionOf(app, userId) {
  const { token } = createSession(app, userId, 'app');
  const call = (method, url, payload, headers = {}) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}`, ...headers } });
  return { token, call };
}

/**
 * POST /api/devices from `s` (a session); asserts the status (201 new, 200 rebind). Returns the device; a new one made
 * here carries its key pair as `keys` (not enumerable: deepEqual ignores it).
 */
export async function register(s, body = {}, status = 201) {
  const keys = body.publicKey ? undefined : await deviceKeys();
  const res = await s.call('POST', '/api/devices', { name: 'Test device', platform: 'desktop', publicKey: keys?.publicKey, ...body });
  assert.equal(res.statusCode, status, res.body);
  const device = res.json().device;
  if (keys) Object.defineProperty(device, 'keys', { value: keys });
  return device;
}

/** A device that set up the account key (approved). */
export async function setUp(s, body = {}) {
  const device = await register(s, body);
  const res = await s.call('POST', '/api/devices/key', { keyId: body.keyId ?? keyId(), recovery: recoveryBlob(), wrappedKey: wrapped() });
  assert.equal(res.statusCode, 201, res.body);
  const out = { ...device, status: 'approved' };
  if (device.keys) Object.defineProperty(out, 'keys', { value: device.keys });
  return out;
}

/** An account with a first device set up: { user, a (session), devA, sessions(n) }. */
export async function account(app, email = 'dj@example.com', devBody = { name: 'Studio PC', serves: true }) {
  const { user } = await localUser(app, email);
  const a = sessionOf(app, user.id);
  const devA = await setUp(a, devBody);
  return { user, a, devA };
}

/** Joins a second device (pending) and approves it from `approver`. */
export async function joinApproved(app, userId, approver, body = { name: 'Phone', platform: 'android', serves: true }) {
  const s = sessionOf(app, userId);
  const dev = await register(s, body);
  const res = await approver.call('POST', `/api/devices/${dev.id}/approve`, { wrappedKey: wrapped() });
  assert.equal(res.statusCode, 200, res.body);
  return { s, dev };
}

export async function listen(app) {
  await app.listen({ port: 0, host: '127.0.0.1' });
  return app.server.address().port;
}

/** WebSocket client: an inbox of parsed messages (binary as { binary: Uint8Array }), next(pred) waits for one. */
export function wsClient(url, Impl = WebSocket, opts) {
  const ws = opts ? new Impl(url, opts) : new Impl(url);
  ws.binaryType = 'arraybuffer';
  const inbox = [];
  const waiters = new Set();
  const deliver = () => {
    for (const w of [...waiters]) {
      const i = inbox.findIndex(w.pred);
      if (i < 0) continue;
      const [m] = inbox.splice(i, 1);
      waiters.delete(w);
      clearTimeout(w.timer);
      w.resolve(m);
    }
  };
  ws.addEventListener('message', (e) => {
    inbox.push(typeof e.data === 'string' ? JSON.parse(e.data) : { binary: new Uint8Array(e.data) });
    deliver();
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('socket did not open')), { once: true });
  });
  opened.catch(() => {});
  const closed = new Promise((resolve) => ws.addEventListener('close', (e) => resolve({ code: e.code, reason: e.reason }), { once: true }));
  return {
    ws,
    inbox,
    opened,
    closed,
    /** the first queued or future message matching `pred` (a type string or a function); removed from the inbox */
    next(pred = () => true, ms = 3000) {
      const match = typeof pred === 'string' ? (m) => m.t === pred : pred;
      return new Promise((resolve, reject) => {
        const w = { pred: match, resolve };
        w.timer = setTimeout(() => {
          waiters.delete(w);
          reject(new Error(`no matching message in ${ms} ms; inbox: ${JSON.stringify(inbox).slice(0, 400)}`));
        }, ms);
        waiters.add(w);
        deliver();
      });
    },
    send: (obj) => ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)),
    close: () => ws.close(),
  };
}

/** Asks for a ticket with session `s` and opens the hub socket; waits for hello. */
export async function connect(port, s, Impl, opts) {
  const res = await s.call('POST', '/api/devices/socket');
  assert.equal(res.statusCode, 200, res.body);
  const { ticket, path } = res.json();
  const c = wsClient(`ws://127.0.0.1:${port}${path}?ticket=${encodeURIComponent(ticket)}`, Impl, opts);
  await c.opened;
  c.hello = await c.next('hello');
  c.ticket = ticket;
  return c;
}

/** An upgrade request answered without upgrading: { status, body } (101 when it did upgrade). */
export function rawUpgrade(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') },
    });
    req.on('response', (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: 101 });
    });
    req.on('error', reject);
    req.end();
  });
}

/** A relay frame: the 16-byte target id + payload. */
export function relayFrame(to, payload) {
  const id = Buffer.from(to.replace(/-/g, ''), 'hex');
  return Buffer.concat([id, Buffer.from(payload)]);
}

export const idOfFrame = (bytes) => {
  const h = Buffer.from(bytes.subarray(0, 16)).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `fn` until it is truthy (or fails after `ms`). */
export async function until(fn, ms = 3000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
