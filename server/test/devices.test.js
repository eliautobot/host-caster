// Your devices, REST routes: registration and rebind, the account key (setup, approve, deny, recover, new recovery
// key, Start over), catalogs (revs and limits), every 4xx, and user isolation on every route.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PENDING_TTL } from '../src/devices/store.js';
import { localUser, makeApp } from './helpers.js';
import { account, deviceKeys, joinApproved, keyId, proofFor, publicKey, rebind, rebindMacWeb, recoveryBlob, register, sealed, sessionOf, setUp, wrapped } from './devices-helpers.js';

const code = (res) => res.json().error?.code;

test('devices: signed out 401 on every route', async (t) => {
  const { app } = await makeApp(t);
  const id = '00000000-0000-4000-8000-000000000000';
  const routes = [
    ['GET', '/api/devices'],
    ['POST', '/api/devices'],
    ['PATCH', `/api/devices/${id}`],
    ['DELETE', `/api/devices/${id}`],
    ['POST', '/api/devices/key'],
    ['GET', '/api/devices/key'],
    ['PUT', '/api/devices/key/recovery'],
    ['DELETE', '/api/devices/key'],
    ['POST', `/api/devices/${id}/approve`],
    ['POST', `/api/devices/${id}/deny`],
    ['POST', '/api/devices/me/recover'],
    ['GET', '/api/devices/me/key'],
    ['PUT', '/api/devices/me/catalog'],
    ['DELETE', '/api/devices/me/catalog'],
    ['GET', `/api/devices/${id}/catalog`],
    ['POST', '/api/devices/socket'],
    ['POST', '/api/devices/challenge'],
  ];
  for (const [method, url] of routes) {
    const res = await app.inject({ method, url, headers: { 'x-hostcaster': '1' }, payload: method === 'GET' ? undefined : {} });
    assert.equal(res.statusCode, 401, `${method} ${url}`);
    assert.equal(code(res), 'not_signed_in');
  }
});

test('devices: register (pending), list newest first, validation, web never serves, one device per session', async (t) => {
  const { app } = await makeApp(t);
  const { user, call } = await localUser(app);
  const empty = (await call('GET', '/api/devices')).json();
  assert.deepEqual(empty, { me: null, key: null, reset: null, relay: true, devices: [] });

  const pk = publicKey();
  const before = Date.now();
  const dev = await register({ call }, { name: '  My   PC\n ', platform: 'desktop', publicKey: pk, serves: true });
  assert.match(dev.id, /^[0-9a-f-]{36}$/);
  assert.equal(dev.name, 'My PC', 'trimmed, control characters and runs of spaces collapsed');
  assert.equal(dev.status, 'pending');
  assert.equal(dev.serves, true);
  assert.equal(dev.online, false);
  assert.equal(dev.publicKey, pk);
  assert.ok(dev.requestedAt >= before && dev.createdAt >= before);
  assert.equal(dev.approvedAt, undefined);
  assert.equal(dev.catalog, undefined);

  const list = (await call('GET', '/api/devices')).json();
  assert.equal(list.me, dev.id);
  assert.equal(list.key, null);
  assert.deepEqual(list.devices.map((d) => d.id), [dev.id]);

  // registering again from the same session replaces its pending row (one device per session)
  const again = await register({ call }, { name: 'My PC 2' });
  assert.notEqual(again.id, dev.id);
  const after = (await call('GET', '/api/devices')).json();
  assert.equal(after.me, again.id);
  assert.deepEqual(after.devices.map((d) => d.id), [again.id]);

  // a browser and an iPhone never serve
  const web = sessionOf(app, user.id);
  assert.equal((await register(web, { platform: 'web', serves: true })).serves, false);
  const ios = sessionOf(app, user.id);
  assert.equal((await register(ios, { platform: 'ios', serves: true })).serves, false);
  const order = (await call('GET', '/api/devices')).json().devices.map((d) => d.platform);
  assert.deepEqual(order.slice(0, 2).sort(), ['ios', 'web'], 'newest first');

  // validation
  const bad = async (body, field) => {
    const res = await call('POST', '/api/devices', { name: 'x', platform: 'desktop', publicKey: publicKey(), ...body });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.equal(code(res), 'invalid_request');
    assert.equal(res.json().error.field, field);
  };
  await bad({ name: '' }, 'name');
  await bad({ name: '   ' }, 'name');
  await bad({ name: 'x'.repeat(61) }, 'name');
  await bad({ name: 42 }, 'name');
  await bad({ platform: 'tv' }, 'platform');
  await bad({ publicKey: 'abc' }, 'publicKey');
  await bad({ publicKey: Buffer.alloc(65, 4).toString('base64url') }, 'publicKey');
  // a point off the curve: one bit of x flipped
  const offCurve = Buffer.from(publicKey(), 'base64url');
  offCurve[10] ^= 1;
  await bad({ publicKey: offCurve.toString('base64url') }, 'publicKey');
  await bad({ serves: 'yes' }, 'serves');
  assert.equal((await register({ call }, { name: 'é'.repeat(60) })).name.length, 60, '60 characters is fine');
});

test('devices: DEVICES_MAX, pending rows unused for 7 days go', async (t) => {
  const { app } = await makeApp(t, { DEVICES_MAX: '3' });
  const { user, a, devA } = await account(app);
  const b = sessionOf(app, user.id);
  const devB = await register(b);
  await register(sessionOf(app, user.id));
  const res = await sessionOf(app, user.id).call('POST', '/api/devices', { name: 'Fourth', platform: 'web', publicKey: publicKey() });
  assert.equal(res.statusCode, 409);
  assert.equal(code(res), 'devices_limit');
  assert.equal(res.json().error.max, 3);
  // the session that already has a device may register again (its pending row is replaced, not added)
  await register(b, { name: 'B again' });

  // a pending device nobody used for 7 days is deleted on the next list (the approved one and this session's stay)
  const old = Date.now() - PENDING_TTL - 60_000;
  app.db.prepare("UPDATE devices SET created_at = ?, requested_at = ?, last_seen_at = ? WHERE user_id = ? AND status = 'pending'").run(old, old, old, user.id);
  app.db.prepare('UPDATE devices SET created_at = ?, last_seen_at = ? WHERE id = ?').run(old, old, devA.id);
  const listB = (await b.call('GET', '/api/devices')).json();
  assert.equal(listB.devices.length, 2, 'the third (pending, unused) went');
  assert.ok(listB.devices.some((d) => d.id === devA.id));
  assert.ok(listB.devices.some((d) => d.id === listB.me));
  // B asked just now: it counts as seen, so A's list keeps it
  assert.ok(listB.devices.find((d) => d.id === listB.me).lastSeenAt > old);
  assert.equal((await a.call('GET', '/api/devices')).json().devices.length, 2);
  assert.ok(!listB.devices.some((d) => d.id === devB.id), 'B was replaced earlier');
  // now there is room again
  await register(sessionOf(app, user.id), { name: 'Fresh' });
});

test('devices: rebind keeps status, name and sharing; another key 409; an approved row of the session is kept unbound', async (t) => {
  const { app } = await makeApp(t);
  const { user, a, devA } = await account(app);
  await a.call('PATCH', `/api/devices/${devA.id}`, { name: 'Renamed PC' });
  const pk = (await a.call('GET', '/api/devices')).json().devices[0].publicKey;

  // the same app signs in again (new session) and rebinds its device: still approved, keeps the rename
  const a2 = sessionOf(app, user.id);
  const back = await rebind(a2, devA, { name: 'Linux PC' });
  assert.equal(back.id, devA.id);
  assert.equal(back.status, 'approved');
  assert.equal(back.name, 'Renamed PC');
  assert.equal(back.serves, true);
  assert.equal((await a2.call('GET', '/api/devices')).json().me, devA.id);
  assert.equal((await a.call('GET', '/api/devices')).json().me, null, 'the old session has no device now');
  assert.equal((await a2.call('GET', '/api/devices/me/key')).statusCode, 200);

  // another public key, an unknown id, another account's device
  const mismatch = await a2.call('POST', '/api/devices', { id: devA.id, name: 'x', platform: 'desktop', publicKey: publicKey() });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(code(mismatch), 'device_key_mismatch');
  const unknown = await a2.call('POST', '/api/devices', { id: '00000000-0000-4000-8000-000000000000', name: 'x', platform: 'desktop', publicKey: pk });
  assert.equal(unknown.statusCode, 404);
  assert.equal(code(unknown), 'device_not_found');
  const other = await localUser(app, 'other@example.com');
  const stolen = await other.call('POST', '/api/devices', { id: devA.id, name: 'x', platform: 'desktop', publicKey: pk });
  assert.equal(stolen.statusCode, 404, "another account's device is not found");

  // a pending device that rebinds asks again (requestedAt now)
  const p = sessionOf(app, user.id);
  const pending = await register(p, { name: 'Tablet', platform: 'android' });
  app.db.prepare('UPDATE devices SET requested_at = 1 WHERE id = ?').run(pending.id);
  const p2 = sessionOf(app, user.id);
  const asked = await rebind(p2, pending, { name: 'Tablet', platform: 'android' });
  assert.ok(asked.requestedAt > 1);
  assert.equal(asked.status, 'pending');

  // a session whose approved device registers a NEW device (its identity was lost): the approved row stays, unbound
  const fresh = await register(a2, { name: 'Same app, new key' });
  const all = (await a2.call('GET', '/api/devices')).json();
  assert.equal(all.me, fresh.id);
  const kept = all.devices.find((d) => d.id === devA.id);
  assert.equal(kept.status, 'approved', 'never dropped silently');
});

test('devices: setup, approve, deny, recover, my key, new recovery key, Start over (and their 4xx)', async (t) => {
  const { app } = await makeApp(t);
  const { user, call } = await localUser(app);
  const a = { call };
  const kid = keyId();
  // no device yet
  const noDev = await a.call('POST', '/api/devices/key', { keyId: kid, recovery: recoveryBlob(), wrappedKey: wrapped() });
  assert.equal(noDev.statusCode, 409);
  assert.equal(code(noDev), 'no_device');
  assert.equal(code(await a.call('POST', '/api/devices/socket')), 'no_device');
  assert.equal(code(await a.call('GET', '/api/devices/me/key')), 'no_device');
  assert.equal(code(await a.call('GET', '/api/devices/key')), 'no_key');

  const devA = await register(a, { name: 'Studio PC', serves: true });
  // bad bodies
  for (const body of [
    { keyId: 'short', recovery: recoveryBlob(), wrappedKey: wrapped() },
    { keyId: kid, recovery: 'not base64!', wrappedKey: wrapped() },
    { keyId: kid, recovery: recoveryBlob(), wrappedKey: 'not json' },
    { keyId: kid, recovery: recoveryBlob(), wrappedKey: JSON.stringify({ v: 1, epk: 'x!' }) },
  ]) {
    const res = await a.call('POST', '/api/devices/key', body);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  const recovery = recoveryBlob();
  const wk = wrapped();
  const made = await a.call('POST', '/api/devices/key', { keyId: kid, recovery, wrappedKey: wk });
  assert.equal(made.statusCode, 201, made.body);
  assert.equal(made.json().key.id, kid);
  assert.equal(made.json().device.status, 'approved');
  assert.ok(made.json().device.approvedAt);
  assert.equal(code(await a.call('POST', '/api/devices/key', { keyId: keyId(), recovery, wrappedKey: wk })), 'key_exists');
  const key = (await a.call('GET', '/api/devices/key')).json();
  assert.deepEqual(Object.keys(key).sort(), ['createdAt', 'keyId', 'recovery']);
  assert.equal(key.keyId, kid);
  assert.equal(key.recovery, recovery);
  assert.deepEqual((await a.call('GET', '/api/devices/me/key')).json(), { wrappedKey: wk, keyId: kid });
  assert.deepEqual((await a.call('GET', '/api/devices')).json().key, { id: kid, createdAt: key.createdAt });

  // B asks to join: pending, no key; B may not approve, deny or read catalogs
  const b = sessionOf(app, user.id);
  const devB = await register(b, { name: 'Phone', platform: 'android' });
  assert.equal(code(await b.call('GET', '/api/devices/me/key')), 'no_key');
  assert.equal((await b.call('GET', '/api/devices/me/key')).statusCode, 404);
  for (const [method, url, body] of [
    ['POST', `/api/devices/${devA.id}/approve`, { wrappedKey: wrapped() }],
    ['POST', `/api/devices/${devB.id}/approve`, { wrappedKey: wrapped() }],
    ['POST', `/api/devices/${devA.id}/deny`, {}],
    ['GET', `/api/devices/${devA.id}/catalog`],
    ['PUT', '/api/devices/key/recovery', { keyId: kid, recovery: recoveryBlob() }],
    ['PUT', '/api/devices/me/catalog', { rev: 1, count: 1, sealed: sealed() }],
  ]) {
    const res = await b.call(method, url, body);
    assert.equal(res.statusCode, 403, `${method} ${url}`);
    assert.equal(code(res), 'not_approved');
  }
  // A approves B with B's wrapped copy
  assert.equal((await a.call('POST', `/api/devices/${devB.id}/approve`, {})).statusCode, 400, 'wrappedKey needed');
  const wkB = wrapped();
  const approved = await a.call('POST', `/api/devices/${devB.id}/approve`, { wrappedKey: wkB });
  assert.equal(approved.statusCode, 200, approved.body);
  assert.equal(approved.json().device.status, 'approved');
  assert.equal(approved.json().device.requestedAt, undefined);
  assert.equal(app.db.prepare('SELECT approved_by FROM devices WHERE id = ?').get(devB.id).approved_by, devA.id);
  assert.deepEqual((await b.call('GET', '/api/devices/me/key')).json(), { wrappedKey: wkB, keyId: kid });
  assert.equal(code(await a.call('POST', `/api/devices/${devB.id}/approve`, { wrappedKey: wrapped() })), 'not_pending');
  assert.equal(code(await a.call('POST', `/api/devices/${devB.id}/deny`, {})), 'not_pending');

  // C asks, B (now approved) denies: C is gone
  const c = sessionOf(app, user.id);
  const devC = await register(c, { name: 'Laptop', platform: 'web' });
  assert.equal((await b.call('POST', `/api/devices/${devC.id}/deny`, {})).statusCode, 204);
  assert.equal(code(await c.call('GET', '/api/devices/me/key')), 'no_device');
  assert.equal((await a.call('GET', '/api/devices')).json().devices.length, 2);

  // D recovers with the recovery key (opened on the device; the server only stores the new wrapped copy)
  const d = sessionOf(app, user.id);
  assert.equal(code(await d.call('POST', '/api/devices/me/recover', { wrappedKey: wrapped() })), 'no_device');
  const devD = await register(d, { name: 'Old laptop', platform: 'desktop' });
  const wkD = wrapped();
  const rec = await d.call('POST', '/api/devices/me/recover', { wrappedKey: wkD });
  assert.equal(rec.statusCode, 200, rec.body);
  assert.equal(rec.json().device.id, devD.id);
  assert.equal(rec.json().device.status, 'approved');
  assert.equal(code(await d.call('POST', '/api/devices/me/recover', { wrappedKey: wkD })), 'not_pending');
  assert.equal(app.db.prepare('SELECT approved_by FROM devices WHERE id = ?').get(devD.id).approved_by, 'recovery');

  // new recovery key: only with the current keyId
  const mismatch = await a.call('PUT', '/api/devices/key/recovery', { keyId: keyId(), recovery: recoveryBlob() });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(code(mismatch), 'key_mismatch');
  const newRecovery = recoveryBlob();
  assert.equal((await d.call('PUT', '/api/devices/key/recovery', { keyId: kid, recovery: newRecovery })).statusCode, 200);
  assert.equal((await b.call('GET', '/api/devices/key')).json().recovery, newRecovery);

  // catalogs, then Start over: key, catalogs and wrapped keys go, every device pending again
  assert.equal((await a.call('PUT', '/api/devices/me/catalog', { rev: 5, count: 2, sealed: sealed() })).statusCode, 200);
  const reset = await d.call('DELETE', '/api/devices/key', {});
  assert.equal(reset.statusCode, 204);
  const list = (await a.call('GET', '/api/devices')).json();
  assert.equal(list.key, null);
  assert.ok(list.devices.every((x) => x.status === 'pending' && !x.catalog && !x.approvedAt && !x.requestedAt));
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM devices WHERE wrapped_key IS NOT NULL OR catalog IS NOT NULL').get().n, 0);
  assert.equal(code(await a.call('GET', '/api/devices/key')), 'no_key');
  assert.equal(code(await a.call('GET', '/api/devices/me/key')), 'no_key');
  assert.equal(code(await d.call('POST', '/api/devices/me/recover', { wrappedKey: wrapped() })), 'no_key');
  // any session may set up again (a new key); the others approve again
  const kid2 = keyId();
  assert.equal((await d.call('POST', '/api/devices/key', { keyId: kid2, recovery: recoveryBlob(), wrappedKey: wrapped() })).statusCode, 201);
  assert.equal((await d.call('POST', `/api/devices/${devA.id}/approve`, { wrappedKey: wrapped() })).statusCode, 200);
  assert.equal((await a.call('GET', '/api/devices/me/key')).json().keyId, kid2);
  // Start over on an account without a key is fine too
  const empty = await localUser(app, 'new@example.com');
  assert.equal((await empty.call('DELETE', '/api/devices/key', {})).statusCode, 204);
});

test('devices: rename any device, sharing only on the device itself, remove (me too)', async (t) => {
  const { app } = await makeApp(t);
  const { user, a, devA } = await account(app);
  const { s: b, dev: devB } = await joinApproved(app, user.id, a);
  const renamed = await b.call('PATCH', `/api/devices/${devA.id}`, { name: 'Living room PC' });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().device.name, 'Living room PC');
  assert.equal(code(await b.call('PATCH', `/api/devices/${devA.id}`, { name: '' })), 'invalid_request');
  assert.equal(code(await b.call('PATCH', `/api/devices/${devA.id}`, {})), 'invalid_request');
  const notMine = await b.call('PATCH', `/api/devices/${devA.id}`, { serves: false });
  assert.equal(notMine.statusCode, 403);
  assert.equal(code(notMine), 'not_this_device');
  assert.equal((await b.call('PATCH', '/api/devices/me', { serves: false })).json().device.serves, false);
  assert.equal((await b.call('PATCH', `/api/devices/${devB.id}`, { serves: true })).json().device.serves, true);
  const web = sessionOf(app, user.id);
  const devW = await register(web, { platform: 'web' });
  assert.equal((await web.call('PATCH', `/api/devices/${devW.id}`, { serves: true })).json().device.serves, false, 'a browser never serves');

  // remove another device, then this one ('me')
  assert.equal((await a.call('DELETE', `/api/devices/${devW.id}`, {})).statusCode, 204);
  assert.equal(code(await a.call('DELETE', `/api/devices/${devW.id}`, {})), 'device_not_found');
  assert.equal((await b.call('DELETE', '/api/devices/me', {})).statusCode, 204);
  assert.equal(code(await b.call('DELETE', '/api/devices/me', {})), 'device_not_found');
  assert.equal((await b.call('GET', '/api/devices')).json().me, null);
  assert.deepEqual((await a.call('GET', '/api/devices')).json().devices.map((d) => d.id), [devA.id]);
  assert.equal(code(await a.call('PATCH', '/api/devices/not-a-uuid', { name: 'x' })), 'device_not_found');
});

test('devices: catalogs need approved + sharing, revs only go up, limits (count, 12 MB, 16 MB body)', async (t) => {
  const { app } = await makeApp(t);
  const { user, a, devA } = await account(app);
  const { s: b, dev: devB } = await joinApproved(app, user.id, a, { name: 'Phone', platform: 'android', serves: false });

  assert.equal(code(await a.call('GET', `/api/devices/${devA.id}/catalog`)), 'no_catalog');
  const blob = sealed(1000);
  const put = await a.call('PUT', '/api/devices/me/catalog', { rev: 10, count: 2, sealed: blob });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(Object.keys(put.json()).sort(), ['count', 'rev', 'size', 'updatedAt']);
  assert.equal(put.json().size, blob.length);
  const got = (await b.call('GET', `/api/devices/${devA.id}/catalog`)).json();
  assert.deepEqual({ rev: got.rev, count: got.count, sealed: got.sealed }, { rev: 10, count: 2, sealed: blob });
  assert.equal(got.updatedAt, put.json().updatedAt);
  const listed = (await b.call('GET', '/api/devices')).json().devices.find((d) => d.id === devA.id);
  assert.deepEqual(listed.catalog, { rev: 10, count: 2, size: blob.length, updatedAt: got.updatedAt });

  // revs only go up
  for (const rev of [10, 9]) {
    const stale = await a.call('PUT', '/api/devices/me/catalog', { rev, count: 1, sealed: sealed() });
    assert.equal(stale.statusCode, 409);
    assert.equal(code(stale), 'stale_rev');
    assert.equal(stale.json().error.rev, 10);
  }
  assert.equal((await a.call('PUT', '/api/devices/me/catalog', { rev: 11, count: 3, sealed: sealed() })).json().rev, 11);

  // not sharing, bad bodies, limits
  assert.equal(code(await b.call('PUT', '/api/devices/me/catalog', { rev: 1, count: 1, sealed: sealed() })), 'not_sharing');
  for (const body of [{ rev: 0, count: 1, sealed: sealed() }, { rev: 1.5, count: 1, sealed: sealed() }, { rev: 12, count: -1, sealed: sealed() }, { rev: 12, count: 1, sealed: '' }, { rev: 12, count: 1, sealed: 'a+b/' }]) {
    assert.equal((await a.call('PUT', '/api/devices/me/catalog', body)).statusCode, 400, JSON.stringify(body));
  }
  const many = await a.call('PUT', '/api/devices/me/catalog', { rev: 12, count: 50_001, sealed: sealed() });
  assert.equal(many.statusCode, 413);
  assert.equal(code(many), 'catalog_too_large');
  assert.equal((await a.call('PUT', '/api/devices/me/catalog', { rev: 12, count: 50_000, sealed: sealed() })).statusCode, 200);
  // 11 MB is more than the server's usual 8 MB body limit but fits this route's 16 MB
  const big = 'A'.repeat(11 * 1024 * 1024);
  const bigPut = await a.call('PUT', '/api/devices/me/catalog', { rev: 13, count: 40_000, sealed: big });
  assert.equal(bigPut.statusCode, 200, bigPut.body.slice(0, 200));
  assert.equal((await b.call('GET', `/api/devices/${devA.id}/catalog`)).json().sealed.length, big.length);
  const tooBig = await a.call('PUT', '/api/devices/me/catalog', { rev: 14, count: 1, sealed: 'A'.repeat(12 * 1024 * 1024 + 1) });
  assert.equal(tooBig.statusCode, 413);
  assert.equal(code(tooBig), 'catalog_too_large');
  const body = JSON.stringify({ rev: 15, count: 1, sealed: 'A'.repeat(16 * 1024 * 1024) });
  const huge = await a.call('PUT', '/api/devices/me/catalog', body, { 'content-type': 'application/json' });
  assert.equal(huge.statusCode, 413, 'past the route body limit');

  // the list never carries the sealed catalog itself
  assert.ok(!JSON.stringify((await b.call('GET', '/api/devices')).json()).includes('AAAAAAAA'));

  // delete this device's catalog; others see none
  assert.equal((await a.call('DELETE', '/api/devices/me/catalog', {})).statusCode, 204);
  assert.equal(code(await b.call('GET', `/api/devices/${devA.id}/catalog`)), 'no_catalog');
  assert.equal((await b.call('GET', '/api/devices')).json().devices.find((d) => d.id === devA.id).catalog, undefined);
  // a removed device's catalog goes with it
  await a.call('PUT', '/api/devices/me/catalog', { rev: 20, count: 1, sealed: sealed() });
  assert.equal((await b.call('DELETE', `/api/devices/${devA.id}`, {})).statusCode, 204);
  assert.equal(code(await b.call('GET', `/api/devices/${devA.id}/catalog`)), 'device_not_found');
  assert.equal(devB.status, 'pending', 'joined pending, approved after');
});

test('devices: another account sees none of it, and every route with its device ids is 404', async (t) => {
  const { app } = await makeApp(t);
  const { a, devA } = await account(app, 'alice@example.com');
  await a.call('PUT', '/api/devices/me/catalog', { rev: 1, count: 1, sealed: sealed() });
  const kidA = (await a.call('GET', '/api/devices/key')).json().keyId;
  const bob = await account(app, 'bob@example.com');
  const b = bob.a;

  const listB = (await b.call('GET', '/api/devices')).json();
  assert.deepEqual(listB.devices.map((d) => d.id), [bob.devA.id]);
  assert.notEqual(listB.key.id, kidA);
  for (const [method, url, body] of [
    ['PATCH', `/api/devices/${devA.id}`, { name: 'Mine now' }],
    ['DELETE', `/api/devices/${devA.id}`, {}],
    ['POST', `/api/devices/${devA.id}/approve`, { wrappedKey: wrapped() }],
    ['POST', `/api/devices/${devA.id}/deny`, {}],
    ['GET', `/api/devices/${devA.id}/catalog`],
  ]) {
    const res = await b.call(method, url, body);
    assert.equal(res.statusCode, 404, `${method} ${url}`);
    assert.equal(code(res), 'device_not_found');
  }
  // Bob's key routes and Start over never touch Alice's
  await b.call('PUT', '/api/devices/key/recovery', { keyId: kidA, recovery: recoveryBlob() });
  await b.call('DELETE', '/api/devices/key', {});
  const listA = (await a.call('GET', '/api/devices')).json();
  assert.equal(listA.key.id, kidA);
  assert.equal(listA.devices[0].name, 'Studio PC');
  assert.equal(listA.devices[0].status, 'approved');
  assert.equal(listA.devices[0].catalog.rev, 1);
});

test('devices: DELETE /api/me takes the devices, the key and the relay usage with it', async (t) => {
  const { app } = await makeApp(t);
  const { call, user } = await localUser(app, 'gone@example.com');
  const s = { call };
  await setUp(s);
  await joinApproved(app, user.id, s);
  app.db.prepare("INSERT INTO device_relay_usage (user_id, day, bytes) VALUES (?, '2026-11-30', 1234)").run(user.id);
  assert.equal((await call('DELETE', '/api/me', {})).statusCode, 204);
  for (const table of ['devices', 'device_keys', 'device_relay_usage']) {
    assert.equal(app.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(user.id).n, 0, table);
  }
});
