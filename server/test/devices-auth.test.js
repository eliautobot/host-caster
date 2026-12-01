// Your devices: who may manage the account's devices (403 not_approved), Start over marks (resetBy/resetAt), and a
// rebind that moves a device row to a new session only with proof of the device's private key (409 proof_required).
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { test } from 'node:test';
import { CHALLENGE_TTL_MS, createChallenges, rebindMac } from '../src/devices/proof.js';
import { localUser, makeApp } from './helpers.js';
import {
  account,
  deviceKeys,
  joinApproved,
  keyId,
  proofFor,
  rebind,
  rebindMacWeb,
  recoveryBlob,
  register,
  sessionOf,
  wrapped,
} from './devices-helpers.js';

const code = (res) => res.json().error?.code;
const list = async (s) => (await s.call('GET', '/api/devices')).json();
const row = (l, id) => l.devices.find((d) => d.id === id);

test('devices auth: approving, denying, removing or renaming another device and a new recovery key need an approved device', async (t) => {
  const { app } = await makeApp(t);
  const { user, a, devA } = await account(app);
  const { s: b, dev: devB } = await joinApproved(app, user.id, a);
  const p = sessionOf(app, user.id);
  const devP = await register(p, { name: 'New phone', platform: 'android' });
  const q = sessionOf(app, user.id);
  const devQ = await register(q, { name: 'Tablet', platform: 'android' });
  const none = sessionOf(app, user.id); // signed in, no device
  const kid = (await a.call('GET', '/api/devices/key')).json().keyId;

  const managing = () => [
    ['POST', `/api/devices/${devQ.id}/approve`, { wrappedKey: wrapped() }],
    ['POST', `/api/devices/${devQ.id}/deny`, {}],
    ['DELETE', `/api/devices/${devA.id}`, {}],
    ['PATCH', `/api/devices/${devA.id}`, { name: 'Taken over' }],
    ['PUT', '/api/devices/key/recovery', { keyId: kid, recovery: recoveryBlob() }],
  ];
  for (const [who, s] of [
    ['pending', p],
    ['no device', none],
  ]) {
    for (const [method, url, body] of managing()) {
      const res = await s.call(method, url, body);
      assert.equal(res.statusCode, 403, `${who}: ${method} ${url} ${res.body}`);
      assert.equal(code(res), 'not_approved', `${who}: ${method} ${url}`);
    }
  }
  const after = await list(a);
  assert.equal(row(after, devA.id).name, 'Studio PC', 'nothing changed');
  assert.equal(row(after, devQ.id).status, 'pending');

  // a pending device may rename and remove ITSELF (by 'me' or by its id)
  assert.equal((await p.call('PATCH', '/api/devices/me', { name: 'My phone' })).json().device.name, 'My phone');
  assert.equal((await p.call('PATCH', `/api/devices/${devP.id}`, { name: 'Phone 2' })).json().device.name, 'Phone 2');
  assert.equal((await q.call('DELETE', `/api/devices/${devQ.id}`, {})).statusCode, 204);
  assert.equal((await p.call('DELETE', '/api/devices/me', {})).statusCode, 204);

  // an approved device manages the others
  const r = sessionOf(app, user.id);
  const devR = await register(r, { name: 'Laptop' });
  assert.equal((await b.call('PATCH', `/api/devices/${devR.id}`, { name: 'Old laptop' })).statusCode, 200);
  assert.equal((await b.call('PATCH', `/api/devices/${devA.id}`, { name: 'Living room PC' })).statusCode, 200);
  // a v2 wrap names its approver: only the approving device itself
  const v2 = (by) => JSON.stringify({ v: 2, epk: devR.publicKey, box: 'AAAA', by, pid: 'cGlk', mac: 'bWFj' });
  const wrongBy = await b.call('POST', `/api/devices/${devR.id}/approve`, { wrappedKey: v2(devA.id) });
  assert.equal(wrongBy.statusCode, 400, wrongBy.body);
  assert.equal(wrongBy.json().error.field, 'wrappedKey');
  const ok = await b.call('POST', `/api/devices/${devR.id}/approve`, { wrappedKey: v2(devB.id) });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await r.call('GET', '/api/devices/me/key')).json().wrappedKey, v2(devB.id));
  assert.equal((await b.call('DELETE', `/api/devices/${devR.id}`, {})).statusCode, 204);
  assert.equal((await b.call('PUT', '/api/devices/key/recovery', { keyId: kid, recovery: recoveryBlob() })).statusCode, 200);

  // Start over stays open to any session of the account, also one without a device
  assert.equal((await none.call('DELETE', '/api/devices/key', {})).statusCode, 204);
  assert.equal((await list(a)).key, null);
});

test('devices auth: Start over marks the devices that held the key (resetBy, resetAt) until they are approved again', async (t) => {
  const { app } = await makeApp(t);
  const { user, a, devA } = await account(app);
  const { s: b, dev: devB } = await joinApproved(app, user.id, a);
  const p = sessionOf(app, user.id);
  const devP = await register(p, { name: 'New phone', platform: 'android' });
  const before = await list(a);
  assert.equal(before.reset, null);
  assert.equal(row(before, devA.id).resetAt, undefined);

  const t0 = Date.now();
  assert.equal((await b.call('DELETE', '/api/devices/key', {})).statusCode, 204);
  const l = await list(a);
  assert.equal(l.key, null);
  assert.ok(l.reset && l.reset.by === devB.id && l.reset.at >= t0, JSON.stringify(l.reset));
  for (const id of [devA.id, devB.id]) {
    const d = row(l, id);
    assert.equal(d.status, 'pending');
    assert.equal(d.resetBy, devB.id, 'marked with the device that started over');
    assert.equal(d.resetAt, l.reset.at);
  }
  assert.equal(row(l, devP.id).resetAt, undefined, 'a device that never had the key is not marked');
  // pending sockets of A: nothing to read, no key to fetch
  assert.equal(code(await a.call('GET', '/api/devices/me/key')), 'no_key');

  // B sets up again: its mark goes, the new key carries the Start over it came after; A stays marked
  const kid2 = keyId();
  const made = await b.call('POST', '/api/devices/key', { keyId: kid2, recovery: recoveryBlob(), wrappedKey: wrapped() });
  assert.equal(made.statusCode, 201, made.body);
  const l2 = await list(a);
  assert.deepEqual(l2.key, { id: kid2, createdAt: l2.key.createdAt, resetBy: devB.id, resetAt: l.reset.at });
  assert.equal(row(l2, devB.id).resetAt, undefined);
  assert.equal(row(l2, devA.id).resetBy, devB.id);
  assert.deepEqual(l2.reset, { by: devB.id, at: l.reset.at }, 'still there while a device is marked');

  // A rebinds to a new session (with its proof): still pending and marked
  const a2 = sessionOf(app, user.id);
  const back = await rebind(a2, devA);
  assert.equal(back.status, 'pending');
  assert.equal(back.resetBy, devB.id);

  // A connects again (approved by B): the mark goes
  assert.equal((await b.call('POST', `/api/devices/${devA.id}/approve`, { wrappedKey: wrapped() })).statusCode, 200);
  const l3 = await list(a2);
  assert.equal(row(l3, devA.id).resetAt, undefined);
  assert.equal(l3.reset, null);
  assert.equal(l3.key.resetBy, devB.id, 'the key keeps the Start over it came after');

  // a Start over from a session without a device: resetBy null; a second one moves the marks to the newest
  const none = sessionOf(app, user.id);
  assert.equal((await none.call('DELETE', '/api/devices/key', {})).statusCode, 204);
  const l4 = await list(a2);
  assert.equal(row(l4, devA.id).resetBy, null);
  assert.equal(row(l4, devB.id).resetBy, null);
  assert.ok(row(l4, devA.id).resetAt >= l.reset.at);
  assert.deepEqual(l4.reset, { by: null, at: row(l4, devA.id).resetAt });
  assert.equal((await a2.call('DELETE', '/api/devices/key', {})).statusCode, 204);
  const l5 = await list(a2);
  assert.equal(row(l5, devB.id).resetBy, devA.id, 'a device marked before gets the newest mark');
  // recovery approves too: the mark goes
  assert.equal((await b.call('POST', '/api/devices/key', { keyId: keyId(), recovery: recoveryBlob(), wrappedKey: wrapped() })).statusCode, 201);
  assert.equal((await a2.call('POST', '/api/devices/me/recover', { wrappedKey: wrapped() })).statusCode, 200);
  assert.equal(row(await list(a2), devA.id).resetAt, undefined);
});

test('devices auth: a rebind needs a proof (good, missing, wrong key, other device, reused, other session); a new device needs none', async (t) => {
  const { app } = await makeApp(t);
  const { user, a, devA } = await account(app);
  const a2 = sessionOf(app, user.id);
  const body = (proof) => ({ id: devA.id, name: 'x', platform: 'desktop', publicKey: devA.keys.publicKey, ...(proof ? { proof } : {}) });
  const refused = async (s, proof, reason) => {
    const res = await s.call('POST', '/api/devices', body(proof));
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(code(res), 'proof_required');
    assert.equal(res.json().error.reason, reason);
  };

  // the challenge: an ephemeral P-256 key for 2 minutes
  const ch = await a2.call('POST', '/api/devices/challenge');
  assert.equal(ch.statusCode, 201, ch.body);
  const c = ch.json();
  assert.match(c.id, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(Buffer.from(c.serverKey, 'base64url').length, 65);
  assert.ok(Math.abs(c.expiresAt - (Date.now() + CHALLENGE_TTL_MS)) < 5000);

  await refused(a2, undefined, 'missing');
  await refused(a2, { challenge: c.id }, 'missing');
  await refused(a2, { challenge: 'never-issued-challenge', mac: 'AAAA' }, 'unknown');
  // another key pair (someone who copied the public key from the list)
  const thief = await deviceKeys();
  await refused(a2, await proofFor(a2, devA.id, thief), 'bad_mac');
  // a proof made for another device id
  await refused(a2, await proofFor(a2, '00000000-0000-4000-8000-000000000000', devA.keys), 'bad_mac');
  await refused(a2, { challenge: (await a2.call('POST', '/api/devices/challenge')).json().id, mac: 'not base64 at all!' }, 'bad_mac');
  // a challenge of another session (also another account)
  const other = sessionOf(app, user.id);
  await refused(a2, await proofFor(other, devA.id, devA.keys), 'unknown');
  const stranger = await localUser(app, 'stranger@example.com');
  await refused(a2, await proofFor(stranger, devA.id, devA.keys), 'unknown');
  assert.equal((await list(a)).me, devA.id, 'nothing moved');

  // the right proof moves the row; the same proof again is used up
  const proof = await proofFor(a2, devA.id, devA.keys);
  const moved = await a2.call('POST', '/api/devices', body(proof));
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().device.status, 'approved');
  assert.equal((await list(a2)).me, devA.id);
  const a3 = sessionOf(app, user.id);
  // standard base64 is fine too
  const p3 = await proofFor(a3, devA.id, devA.keys);
  const std = Buffer.from(p3.mac, 'base64url').toString('base64');
  assert.equal((await a3.call('POST', '/api/devices', body({ challenge: p3.challenge, mac: std }))).statusCode, 200);
  // a2 no longer holds the row: its used proof does not take it back
  await refused(a2, proof, 'unknown');
  // the session that holds the row already: nothing moves, no proof needed
  assert.equal((await a3.call('POST', '/api/devices', body())).statusCode, 200);
  // the order: unknown id 404, another key 409 device_key_mismatch, before any proof
  assert.equal(code(await a2.call('POST', '/api/devices', { ...body(), id: '00000000-0000-4000-8000-000000000000' })), 'device_not_found');
  assert.equal(code(await a2.call('POST', '/api/devices', { ...body(), publicKey: thief.publicKey })), 'device_key_mismatch');
  // a new registration needs none
  assert.equal((await register(sessionOf(app, user.id), { name: 'New laptop' })).status, 'pending');
});

test('devices auth: challenges expire after 2 minutes, are one use, and the mac matches what WebCrypto computes', async () => {
  let now = 1_000_000;
  const challenges = createChallenges({ now: () => now });
  const keys = await deviceKeys();
  const deviceId = '11111111-2222-4333-8444-555555555555';
  const ctx = { userId: 'u1', sessionId: 's1', deviceId, publicKey: keys.publicKey };
  const answer = async (c) => ({ challenge: c.id, mac: await rebindMacWeb(keys.privateKey, c.serverKey, c.id, deviceId) });

  const c1 = challenges.issue({ userId: 'u1', sessionId: 's1' });
  assert.equal(c1.expiresAt, now + CHALLENGE_TTL_MS);
  const p1 = await answer(c1);
  now += CHALLENGE_TTL_MS;
  assert.equal(challenges.check(p1, ctx), 'expired');
  const c2 = challenges.issue({ userId: 'u1', sessionId: 's1' });
  now += CHALLENGE_TTL_MS - 1;
  const p2 = await answer(c2);
  assert.equal(challenges.check(p2, ctx), undefined, 'good just before it expires');
  assert.equal(challenges.check(p2, ctx), 'unknown', 'one use');
  const c3 = challenges.issue({ userId: 'u1', sessionId: 's1' });
  assert.equal(challenges.check(await answer(c3), { ...ctx, sessionId: 's2' }), 'unknown');
  assert.equal(challenges.check(await answer(c3), ctx), 'unknown', 'a wrong session used it up');
  // at most 5 open per session: the oldest goes
  const many = Array.from({ length: 6 }, () => challenges.issue({ userId: 'u1', sessionId: 's9' }));
  assert.equal(challenges.check(await answer(many[0]), { ...ctx, sessionId: 's9' }), 'unknown');
  assert.equal(challenges.check(await answer(many[5]), { ...ctx, sessionId: 's9' }), undefined);

  // test vector: node's ECDH + HKDF + HMAC (the server) equals WebCrypto (the app)
  const dev = createECDH('prime256v1');
  dev.setPrivateKey(Buffer.alloc(32, 7));
  const srv = createECDH('prime256v1');
  srv.setPrivateKey(Buffer.alloc(32, 9));
  const shared = dev.computeSecret(srv.getPublicKey());
  const mac = rebindMac({ sharedSecret: shared, challengeId: 'AAAAAAAAAAAAAAAAAAAAAA', deviceId });
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: Buffer.alloc(32, 7).toString('base64url'),
    x: dev.getPublicKey().subarray(1, 33).toString('base64url'),
    y: dev.getPublicKey().subarray(33).toString('base64url'),
  };
  const sk = await globalThis.crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  assert.equal(await rebindMacWeb(sk, srv.getPublicKey().toString('base64url'), 'AAAAAAAAAAAAAAAAAAAAAA', deviceId), mac);
  assert.equal(mac, VECTOR_MAC);
});

/** sk_device = 32 x 0x07, sk_server = 32 x 0x09, challenge 'AAAAAAAAAAAAAAAAAAAAAA', device 11111111-2222-4333-8444-555555555555 */
const VECTOR_MAC = 'b3P7cbQjw644AAQPLZigae2wl676OKZFe2ZQ-kPEyV4';
