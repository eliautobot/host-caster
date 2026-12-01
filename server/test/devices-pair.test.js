// Your devices, the hub's pairing relay: {t:'pair', to, data} is forwarded as {t:'pair', from, data} only between a
// pending and an approved device of one account, both online, data <= 4 KB, 30 messages per device and minute; every
// refusal is {t:'pair-failed', to, reason} ('offline' | 'not_allowed' | 'limit'). The server only carries the messages:
// the code both screens show comes from a commit/reveal between the two devices.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_PAIR, PAIR_PER_WINDOW } from '../src/devices/hub.js';
import { makeApp } from './helpers.js';
import { account, connect, joinApproved, listen, register, sessionOf, sleep, wrapped } from './devices-helpers.js';

const isPresence = (n) => (m) => m.t === 'presence' && m.online.length === n;
const failed = (to) => (m) => m.t === 'pair-failed' && m.to === to;

test('pair: forwarded between a pending and an approved device of one account, both ways; refused otherwise', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a, devA } = await account(app);
  const { s: b, dev: devB } = await joinApproved(app, user.id, a);
  const n = sessionOf(app, user.id);
  const devN = await register(n, { name: 'New phone', platform: 'android' });
  const q = sessionOf(app, user.id);
  const devQ = await register(q, { name: 'Tablet', platform: 'android' });
  const off = sessionOf(app, user.id);
  const devOff = await register(off, { name: 'Laptop', platform: 'web' }); // pending, never online
  const other = await account(app, 'other@example.com');

  const sa = await connect(port, a);
  const sb = await connect(port, b);
  const sn = await connect(port, n);
  const sq = await connect(port, q);
  const sx = await connect(port, other.a);
  await sa.next(isPresence(4));

  // N (pending) <-> A (approved): forwarded with the sender's id, data untouched
  const commit = JSON.stringify({ k: 'commit', pid: 'cGlkcGlkcGlkcGlkcGlkcA', pa: devA.publicKey, pn: devN.publicKey, c: 'Yw' });
  sa.send({ t: 'pair', to: devN.id, data: commit });
  assert.deepEqual(await sn.next('pair'), { t: 'pair', from: devA.id, data: commit });
  sn.send({ t: 'pair', to: devA.id, data: '{"k":"nonce"}' });
  assert.deepEqual(await sa.next('pair'), { t: 'pair', from: devN.id, data: '{"k":"nonce"}' });
  // the largest message passes
  const big = 'x'.repeat(MAX_PAIR);
  sa.send({ t: 'pair', to: devN.id, data: big });
  assert.equal((await sn.next('pair')).data.length, MAX_PAIR);

  const refusedFor = async (from, to, reason, data = '{}') => {
    from.send({ t: 'pair', to, data });
    assert.deepEqual(await from.next(failed(to)), { t: 'pair-failed', to, reason });
  };
  await refusedFor(sa, devB.id, 'not_allowed'); // two approved devices
  await refusedFor(sn, devQ.id, 'not_allowed'); // two pending devices
  await refusedFor(sn, devN.id, 'not_allowed'); // itself
  await refusedFor(sn, other.devA.id, 'not_allowed'); // another account's approved device (online)
  await refusedFor(sx, devN.id, 'not_allowed'); // ... and from there
  await refusedFor(sa, '00000000-0000-4000-8000-000000000000', 'not_allowed'); // unknown
  await refusedFor(sa, 'not-a-uuid', 'not_allowed');
  await refusedFor(sa, devN.id, 'not_allowed', 'x'.repeat(MAX_PAIR + 1)); // too big
  sa.send({ t: 'pair', to: devN.id, data: { not: 'a string' } });
  assert.equal((await sa.next(failed(devN.id))).reason, 'not_allowed');
  await refusedFor(sa, devOff.id, 'offline'); // a pending device of the account without a socket
  sb.close();
  await sa.next((m) => m.t === 'presence' && !m.online.includes(devB.id));
  await refusedFor(sn, devB.id, 'offline'); // an approved device without a socket
  await sleep(50);
  assert.equal(sb.inbox.filter((m) => m.t === 'pair').length, 0);
  assert.equal(sq.inbox.filter((m) => m.t === 'pair').length, 0, 'nothing reached the devices it was refused for');
  assert.equal(sx.inbox.filter((m) => m.t === 'pair').length, 0);

  // A approves N: both approved now, the relay stops at once (statuses are the current ones)
  assert.equal((await a.call('POST', `/api/devices/${devN.id}/approve`, { wrappedKey: wrapped() })).statusCode, 200);
  await sn.next('devices');
  await refusedFor(sn, devA.id, 'not_allowed');
  await refusedFor(sa, devN.id, 'not_allowed');
  // ... and N (approved now) may pair Q (pending)
  sn.send({ t: 'pair', to: devQ.id, data: 'hi' });
  assert.deepEqual(await sq.next('pair'), { t: 'pair', from: devN.id, data: 'hi' });

  // Start over: everyone pending, nobody pairs until a device holds the new key
  assert.equal((await a.call('DELETE', '/api/devices/key', {})).statusCode, 204);
  await sq.next('devices');
  await refusedFor(sq, devN.id, 'not_allowed');
});

test('pair: 30 messages per device and minute (kept across a reconnect); the socket stays open', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a, devA } = await account(app);
  const n = sessionOf(app, user.id);
  const devN = await register(n, { name: 'New phone', platform: 'android' });
  const sa = await connect(port, a);
  const sn = await connect(port, n);
  await sa.next(isPresence(2));
  for (let i = 0; i < PAIR_PER_WINDOW; i++) sn.send({ t: 'pair', to: devA.id, data: String(i) });
  for (let i = 0; i < PAIR_PER_WINDOW; i++) assert.equal((await sa.next('pair')).data, String(i));
  sn.send({ t: 'pair', to: devA.id, data: 'one too many' });
  assert.deepEqual(await sn.next(failed(devA.id)), { t: 'pair-failed', to: devA.id, reason: 'limit' });
  // a new socket of the same device does not start the count again
  sn.close();
  await sa.next(isPresence(1));
  const sn2 = await connect(port, n);
  sn2.send({ t: 'pair', to: devA.id, data: 'again' });
  assert.equal((await sn2.next(failed(devA.id))).reason, 'limit');
  await sleep(50);
  assert.equal(sa.inbox.filter((m) => m.t === 'pair').length, 0, 'nothing past the limit was forwarded');
  // the approved side has its own count
  sa.send({ t: 'pair', to: devN.id, data: 'from A' });
  assert.equal((await sn2.next('pair')).data, 'from A');
  // ping still answers (with the server time)
  sn2.send({ t: 'ping' });
  assert.equal(typeof (await sn2.next('pong')).now, 'number');
});
