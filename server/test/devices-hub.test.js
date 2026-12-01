// Your devices, the hub socket: tickets, presence, {t:'devices'} on every list change, sealed signals and the relay
// between approved devices of one account only, the relay switch and daily quota, frame limits, one socket per device,
// and sockets ending with their session (sign-out, expiry, account deletion) or after two missed pongs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocket as WsClient } from 'ws';
import { CLOSE, MAX_BINARY, MAX_TEXT } from '../src/devices/hub.js';
import { localUser, makeApp } from './helpers.js';
import {
  account,
  connect,
  idOfFrame,
  joinApproved,
  listen,
  rawUpgrade,
  rebind,
  register,
  relayFrame,
  sealed,
  sessionOf,
  setUp,
  sleep,
  until,
  wrapped,
} from './devices-helpers.js';

const isPresence = (n) => (m) => m.t === 'presence' && m.online.length === n;

test('hub: tickets are one use, expire, need a device; bad tickets and paths are refused before the upgrade', async (t) => {
  const { app } = await makeApp(t, { DEVICES_TICKET_TTL_MS: '600' });
  const port = await listen(app);
  const { call } = await localUser(app);
  const s = { call };
  const noDevice = await s.call('POST', '/api/devices/socket');
  assert.equal(noDevice.statusCode, 409);
  assert.equal(noDevice.json().error.code, 'no_device');

  const dev = await register(s);
  const res = (await s.call('POST', '/api/devices/socket')).json();
  assert.equal(res.path, '/api/devices/socket');
  assert.equal(res.relay, true);
  assert.deepEqual(res.iceServers, [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }]);
  assert.ok(res.ticket.length >= 40);

  for (const path of ['/api/devices/socket', '/api/devices/socket?ticket=', '/api/devices/socket?ticket=nope']) {
    const r = await rawUpgrade(port, path);
    assert.equal(r.status, 401, path);
    assert.equal(JSON.parse(r.body).error.code, 'ticket_invalid');
  }
  assert.equal((await rawUpgrade(port, '/api/devices/other')).status, 404, 'other paths are not upgraded');

  // a pending device may connect (it receives events)
  const fresh = (await s.call('POST', '/api/devices/socket')).json().ticket;
  const ok = await rawUpgrade(port, `/api/devices/socket?ticket=${fresh}`);
  assert.equal(ok.status, 101);
  assert.equal((await rawUpgrade(port, `/api/devices/socket?ticket=${fresh}`)).status, 401, 'used');

  const late = (await s.call('POST', '/api/devices/socket')).json().ticket;
  await sleep(700);
  assert.equal((await rawUpgrade(port, `/api/devices/socket?ticket=${late}`)).status, 401, 'expired');

  // the device or the session went between the ticket and the connection
  const gone = (await s.call('POST', '/api/devices/socket')).json().ticket;
  await s.call('DELETE', `/api/devices/${dev.id}`, {});
  assert.equal((await rawUpgrade(port, `/api/devices/socket?ticket=${gone}`)).status, 401);
  await register(s);
  const out = (await s.call('POST', '/api/devices/socket')).json().ticket;
  await s.call('POST', '/api/auth/logout', {});
  assert.equal((await rawUpgrade(port, `/api/devices/socket?ticket=${out}`)).status, 401);
});

test('hub: two devices the whole way: setup, join, approve, presence, signals both ways, relay both ways', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a, devA } = await account(app);
  const b = sessionOf(app, user.id);
  const devB = await register(b, { name: 'Phone', platform: 'android', serves: true });

  const sa = await connect(port, a);
  const { now: helloNow, ...hello } = sa.hello;
  assert.deepEqual(hello, { t: 'hello', me: devA.id, online: [devA.id] });
  assert.ok(Math.abs(helloNow - Date.now()) < 5000, 'hello carries the server time');
  const sb = await connect(port, b);
  assert.equal(sb.hello.me, devB.id);
  assert.deepEqual(sb.hello.online, [devA.id, devB.id].sort());
  assert.deepEqual((await sa.next('presence')).online, [devA.id, devB.id].sort());
  assert.equal((await a.call('GET', '/api/devices')).json().devices.find((d) => d.id === devB.id).online, true);

  // pending: may listen, may not signal or relay
  sb.send({ t: 'signal', to: devA.id, data: 'sealed-offer' });
  assert.deepEqual(await sb.next('signal-failed'), { t: 'signal-failed', to: devA.id, reason: 'not_allowed' });
  sb.ws.send(relayFrame(devA.id, [1, 2, 3]));
  assert.deepEqual(await sb.next('relay-failed'), { t: 'relay-failed', to: devA.id, reason: 'not_allowed' });

  // A approves B: both hear the list changed; B reads its wrapped copy of the key
  const wk = wrapped();
  assert.equal((await a.call('POST', `/api/devices/${devB.id}/approve`, { wrappedKey: wk })).statusCode, 200);
  await sa.next('devices');
  await sb.next('devices');
  assert.equal((await b.call('GET', '/api/devices/me/key')).json().wrappedKey, wk);

  // sealed signals both ways (the server forwards them unread, with the sender's id)
  sa.send({ t: 'signal', to: devB.id, data: 'sealed-offer-from-a' });
  assert.deepEqual(await sb.next('signal'), { t: 'signal', from: devA.id, data: 'sealed-offer-from-a' });
  sb.send({ t: 'signal', to: devA.id, data: 'sealed-answer-from-b' });
  assert.deepEqual(await sa.next('signal'), { t: 'signal', from: devB.id, data: 'sealed-answer-from-b' });

  // relay both ways: the first 16 bytes become the sender's id
  const payload = Buffer.from('ciphertext from B');
  sb.ws.send(relayFrame(devA.id, payload));
  const got = (await sa.next((m) => m.binary)).binary;
  assert.equal(idOfFrame(got), devB.id);
  assert.equal(Buffer.from(got.subarray(16)).toString(), 'ciphertext from B');
  sa.ws.send(relayFrame(devB.id, Buffer.alloc(200 * 1024, 7)));
  const back = (await sb.next((m) => m.binary)).binary;
  assert.equal(idOfFrame(back), devA.id);
  assert.equal(back.length, 16 + 200 * 1024);
  assert.ok(back.subarray(16).every((x) => x === 7));

  sa.send({ t: 'ping' });
  const pong = await sa.next('pong');
  assert.deepEqual(Object.keys(pong).sort(), ['now', 't']);
  assert.ok(Math.abs(pong.now - Date.now()) < 5000, 'pong carries the server time');

  // B goes away: A sees it offline, its last seen is stored
  const before = Date.now();
  sb.close();
  assert.deepEqual((await sa.next('presence')).online, [devA.id]);
  const listed = (await a.call('GET', '/api/devices')).json().devices.find((d) => d.id === devB.id);
  assert.equal(listed.online, false);
  assert.ok(listed.lastSeenAt >= before);
  sa.send({ t: 'signal', to: devB.id, data: 'x' });
  assert.deepEqual(await sa.next('signal-failed'), { t: 'signal-failed', to: devB.id, reason: 'offline' });
  sa.ws.send(relayFrame(devB.id, [1]));
  assert.deepEqual(await sa.next('relay-failed'), { t: 'relay-failed', to: devB.id, reason: 'offline' });
});

test('hub: {t:"devices"} on every list change; a removed or denied device gets {t:"removed"} and closes', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a, devA } = await account(app);
  const sa = await connect(port, a);
  const changes = async (what, fn) => {
    await fn();
    await sa.next('devices', 2000).catch(() => assert.fail(`no {t:'devices'} after ${what}`));
  };
  const c = sessionOf(app, user.id);
  let devC;
  await changes('register', async () => (devC = await register(c, { name: 'Tablet', platform: 'android' })));
  const sc = await connect(port, c);
  await sa.next(isPresence(2));
  await changes('rename', () => a.call('PATCH', `/api/devices/${devC.id}`, { name: 'Kitchen tablet' }));
  await changes('serves', () => a.call('PATCH', `/api/devices/${devA.id}`, { serves: false }));
  await changes('serves', () => a.call('PATCH', `/api/devices/${devA.id}`, { serves: true }));
  await changes('catalog rev', () => a.call('PUT', '/api/devices/me/catalog', { rev: 1, count: 1, sealed: sealed() }));
  await changes('catalog delete', () => a.call('DELETE', '/api/devices/me/catalog', {}));
  await changes('deny', () => a.call('POST', `/api/devices/${devC.id}/deny`, {}));
  assert.deepEqual(await sc.next('removed'), { t: 'removed' });
  assert.equal((await sc.closed).code, CLOSE.removed);
  await sa.next(isPresence(1));

  const { s: d, dev: devD } = await joinApproved(app, user.id, a);
  await sa.next('devices');
  await sa.next('devices');
  const sd = await connect(port, d);
  await sa.next(isPresence(2));
  await changes('remove', () => a.call('DELETE', `/api/devices/${devD.id}`, {}));
  await sd.next('removed');
  assert.equal((await sd.closed).code, CLOSE.removed);
  assert.deepEqual((await sa.next('presence')).online, [devA.id]);

  // Start over: every socket hears it, and the now pending devices may not signal
  const { s: e, dev: devE } = await joinApproved(app, user.id, a);
  await sa.next('devices');
  await sa.next('devices');
  const se = await connect(port, e);
  await sa.next(isPresence(2));
  await changes('key reset', () => e.call('DELETE', '/api/devices/key', {}));
  await se.next('devices');
  se.send({ t: 'signal', to: devA.id, data: 'x' });
  assert.equal((await se.next('signal-failed')).reason, 'not_allowed');
  await changes('setup again', () => a.call('POST', '/api/devices/key', { keyId: 'K'.repeat(22), recovery: sealed(60), wrappedKey: wrapped() }));
  await changes('approve', () => a.call('POST', `/api/devices/${devE.id}/approve`, { wrappedKey: wrapped() }));
  await se.next((m) => m.t === 'devices');
  se.send({ t: 'signal', to: devA.id, data: 'hello again' });
  assert.deepEqual(await sa.next('signal'), { t: 'signal', from: devE.id, data: 'hello again' });
});

test('hub: signals only between approved devices of one account; garbage is ignored', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a, devA } = await account(app, 'alice@example.com');
  const { s: b, dev: devB } = await joinApproved(app, user.id, a);
  const p = sessionOf(app, user.id);
  const devP = await register(p, { name: 'Pending' });
  const bob = await account(app, 'bob@example.com');
  const sa = await connect(port, a);
  const sp = await connect(port, p);
  const sbob = await connect(port, bob.a);
  const fails = async (to, data, reason) => {
    sa.send({ t: 'signal', to, data });
    const m = await sa.next('signal-failed');
    assert.equal(m.reason, reason, `${to} ${String(data).slice(0, 20)}`);
  };
  await fails(devB.id, 'x', 'offline');
  await fails(devP.id, 'x', 'not_allowed');
  await fails(bob.devA.id, 'x', 'not_allowed');
  await fails('00000000-0000-4000-8000-000000000000', 'x', 'not_allowed');
  await fails(devA.id, 'x', 'not_allowed');
  await fails('not-a-uuid', 'x', 'not_allowed');
  const sb = await connect(port, b);
  await fails(devB.id, 'x'.repeat(32 * 1024 + 1), 'not_allowed');
  await fails(devB.id, { sdp: 'object' }, 'not_allowed');
  sa.send({ t: 'signal', to: devB.id, data: 'x'.repeat(32 * 1024) });
  assert.equal((await sb.next('signal')).data.length, 32 * 1024, '32 KB is the limit');
  // Bob's socket never heard any of it
  sa.send('{not json');
  sa.send({ t: 'unknown' });
  sa.send({ t: 'ping' });
  await sa.next('pong');
  assert.equal(sbob.inbox.length, 0);
  assert.equal(sp.inbox.filter((m) => m.t === 'signal').length, 0);
  // Bob relaying to Alice's device is refused too
  sbob.ws.send(relayFrame(devA.id, [1, 2]));
  assert.equal((await sbob.next('relay-failed')).reason, 'not_allowed');
  await sleep(50);
  assert.equal(sa.inbox.filter((m) => m.binary).length, 0);
});

test('hub: relay off switch, daily quota (stored per account and day), frame limits', async (t) => {
  await t.test('off', async (tt) => {
    const { app } = await makeApp(tt, { DEVICE_RELAY: 'off' });
    const port = await listen(app);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/config' })).json().devices, { relay: false });
    const { user, a } = await account(app);
    const { s: b, dev: devB } = await joinApproved(app, user.id, a);
    assert.equal((await a.call('GET', '/api/devices')).json().relay, false);
    assert.equal((await a.call('POST', '/api/devices/socket')).json().relay, false);
    const sa = await connect(port, a);
    const sb = await connect(port, b);
    sa.ws.send(relayFrame(devB.id, [1, 2, 3]));
    assert.deepEqual(await sa.next('relay-failed'), { t: 'relay-failed', to: devB.id, reason: 'off' });
    // signals still work (direct connections need them)
    sa.send({ t: 'signal', to: devB.id, data: 'offer' });
    await sb.next('signal');
    assert.equal(sb.inbox.filter((m) => m.binary).length, 0);
  });

  await t.test('quota', async (tt) => {
    const { app } = await makeApp(tt, { DEVICE_RELAY_MB_PER_DAY: '1' });
    const port = await listen(app);
    const { user, a, devA } = await account(app);
    const { s: b, dev: devB } = await joinApproved(app, user.id, a);
    const sa = await connect(port, a);
    const sb = await connect(port, b);
    const frame = () => relayFrame(devB.id, Buffer.alloc(256 * 1024, 1));
    for (let i = 0; i < 3; i++) sa.ws.send(frame());
    for (let i = 0; i < 3; i++) await sb.next((m) => m.binary);
    // 3 x (256 KB + 16) are relayed; a fourth would pass 1 MB
    sa.ws.send(frame());
    assert.deepEqual(await sa.next('relay-failed'), { t: 'relay-failed', to: devB.id, reason: 'limit' });
    sb.ws.send(relayFrame(devA.id, Buffer.alloc(100)));
    assert.equal((await sa.next((m) => m.binary)).binary.length, 116, 'small frames still fit');
    sb.ws.send(relayFrame(devA.id, Buffer.alloc(256 * 1024)));
    assert.equal((await sb.next('relay-failed')).reason, 'limit', 'the quota is per account (both directions)');
    app.deviceHub.flushUsage();
    const row = app.db.prepare('SELECT day, bytes FROM device_relay_usage WHERE user_id = ?').get(user.id);
    assert.equal(row.bytes, 3 * (256 * 1024 + 16) + 116);
    assert.equal(row.day, new Date().toISOString().slice(0, 10));
    assert.equal(app.deviceHub.relayUsedToday(user.id), row.bytes);
  });

  await t.test('frame limits', async (tt) => {
    const { app } = await makeApp(tt);
    const port = await listen(app);
    const { user, a } = await account(app);
    const { s: b, dev: devB } = await joinApproved(app, user.id, a);
    const sb = await connect(port, b);
    // the largest relay frame passes
    const s1 = await connect(port, a);
    s1.ws.send(relayFrame(devB.id, Buffer.alloc(MAX_BINARY - 16)));
    assert.equal((await sb.next((m) => m.binary)).binary.length, MAX_BINARY);
    // one byte more closes the sender (1009)
    s1.ws.send(relayFrame(devB.id, Buffer.alloc(MAX_BINARY - 15)));
    assert.equal((await s1.closed).code, CLOSE.tooBig);
    // a text frame over 64 KB closes it too
    const s2 = await connect(port, a);
    s2.send({ t: 'signal', to: devB.id, data: 'x'.repeat(MAX_TEXT) });
    assert.equal((await s2.closed).code, CLOSE.tooBig);
    // a relay frame without a payload is a protocol error
    const s3 = await connect(port, a);
    s3.ws.send(Buffer.alloc(16));
    assert.equal((await s3.closed).code, CLOSE.protocol);
    assert.equal(sb.inbox.filter((m) => m.binary).length, 0);
  });
});

test('hub: one socket per device: a newer one closes the older (4000), presence stays', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a, devA } = await account(app);
  const { s: b } = await joinApproved(app, user.id, a);
  const sb = await connect(port, b);
  const first = await connect(port, a);
  await sb.next(isPresence(2));
  const second = await connect(port, a);
  assert.equal((await first.closed).code, CLOSE.replaced);
  await sleep(50);
  assert.equal(sb.inbox.filter((m) => m.t === 'presence').length, 0, 'no offline/online flicker');
  sb.send({ t: 'signal', to: devA.id, data: 'to the newest' });
  assert.equal((await second.next('signal')).data, 'to the newest');
  assert.ok(app.deviceHub.isOnline(devA.id));

  // the device moves to another session (rebind): its socket of the old session closes
  const a2 = sessionOf(app, user.id);
  await rebind(a2, devA);
  assert.equal((await second.closed).code, CLOSE.replaced);
  assert.equal((await a.call('POST', '/api/devices/socket')).statusCode, 409, 'the old session has no device now');
  const third = await connect(port, a2);
  assert.equal(third.hello.me, devA.id);
});

test('hub: sign-out, an expired or deleted session and account deletion close the sockets', async (t) => {
  const { app } = await makeApp(t, { DEVICES_PING_MS: '100' });
  const port = await listen(app);
  const { user, call, cookie } = await localUser(app, 'web@example.com');
  const web = { call };
  await setUp(web, { platform: 'web' });
  const sw = await connect(port, web);
  const { s: b } = await joinApproved(app, user.id, web);
  const sb = await connect(port, b);
  await sw.next(isPresence(2));
  // sign-out of the web session: its socket closes at once, the other stays
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, 'x-hostcaster': '1' } })).statusCode, 204);
  assert.equal((await sw.closed).code, CLOSE.signedOut);
  await sb.next(isPresence(1));

  // a session deleted some other way, or expired: the ping re-check closes it
  const c = sessionOf(app, user.id);
  await register(c);
  const sc = await connect(port, c);
  app.db.prepare('DELETE FROM sessions WHERE id = (SELECT session_id FROM devices WHERE id = ?)').run(sc.hello.me);
  assert.equal((await sc.closed).code, CLOSE.signedOut);
  const d = sessionOf(app, user.id);
  await register(d);
  const sd = await connect(port, d);
  app.db.prepare('UPDATE sessions SET expires_at = 1 WHERE id = (SELECT session_id FROM devices WHERE id = ?)').run(sd.hello.me);
  assert.equal((await sd.closed).code, CLOSE.signedOut);

  // account deletion: every socket of the account closes, the rows go
  const e = sessionOf(app, user.id);
  await register(e);
  const se = await connect(port, e);
  assert.equal((await b.call('DELETE', '/api/me', {})).statusCode, 204);
  assert.equal((await sb.closed).code, CLOSE.signedOut);
  assert.equal((await se.closed).code, CLOSE.signedOut);
  assert.equal(app.deviceHub.size, 0);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?').get(user.id).n, 0);
});

test('hub: two missed pongs close a socket and the device goes offline', async (t) => {
  const { app } = await makeApp(t, { DEVICES_PING_MS: '100' });
  const port = await listen(app);
  const { user, a } = await account(app);
  const { s: b, dev: devB } = await joinApproved(app, user.id, a);
  const sa = await connect(port, a);
  // a client that never answers pings (ws with autoPong off)
  const started = Date.now();
  const sb = await connect(port, b, WsClient, { autoPong: false });
  await sa.next(isPresence(2));
  const closed = await sb.closed;
  assert.equal(closed.code, 1006, 'terminated, no close frame');
  assert.ok(Date.now() - started >= 190, 'not before two pings went unanswered');
  assert.deepEqual((await sa.next('presence')).online, [sa.hello.me]);
  assert.equal(app.deviceHub.isOnline(devB.id), false);
  // a client that answers stays
  await sleep(450);
  sa.send({ t: 'ping' });
  await sa.next('pong');
});

test('hub: 20 sockets of one account at once', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a, devA } = await account(app);
  const others = [];
  for (let i = 0; i < 19; i++) others.push(await joinApproved(app, user.id, a, { name: `Device ${i}`, platform: i % 2 ? 'android' : 'web' }));
  const full = await sessionOf(app, user.id).call('POST', '/api/devices', { name: 'One too many', platform: 'web', publicKey: (await a.call('GET', '/api/devices')).json().devices[0].publicKey });
  assert.equal(full.json().error.code, 'devices_limit');
  const sockets = await Promise.all([a, ...others.map((o) => o.s)].map((s) => connect(port, s)));
  const ids = [devA.id, ...others.map((o) => o.dev.id)].sort();
  await until(() => sockets.every((s) => [s.hello, ...s.inbox].some((m) => (m.t === 'presence' || m.t === 'hello') && m.online.length === 20)), 5000, 'everyone sees 20 online');
  assert.deepEqual(app.deviceHub.onlineIds(user.id), ids);
  assert.equal((await a.call('GET', '/api/devices')).json().devices.filter((d) => d.online).length, 20);
  // A signals every device; every device relays a frame back to A
  const [sa, ...rest] = sockets;
  for (const s of rest) sa.send({ t: 'signal', to: s.hello.me, data: `hi ${s.hello.me}` });
  await Promise.all(rest.map(async (s) => assert.equal((await s.next('signal')).data, `hi ${s.hello.me}`)));
  for (const s of rest) s.ws.send(relayFrame(devA.id, Buffer.from(s.hello.me)));
  const froms = [];
  for (let i = 0; i < rest.length; i++) {
    const f = (await sa.next((m) => m.binary)).binary;
    assert.equal(idOfFrame(f), Buffer.from(f.subarray(16)).toString());
    froms.push(idOfFrame(f));
  }
  assert.deepEqual(froms.sort(), rest.map((s) => s.hello.me).sort());
  await Promise.all(rest.slice(0, 10).map((s) => (s.close(), s.closed)));
  await until(() => app.deviceHub.onlineIds(user.id).length === 10, 3000, '10 left');
});

test('hub: at most 10 open tickets per device, 1000 text messages per 10 s, a target that stops reading is not buffered for', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a, devA } = await account(app);
  const { s: b, dev: devB } = await joinApproved(app, user.id, a);

  // the 11th ticket of a device drops its oldest
  const tickets = [];
  for (let i = 0; i < 11; i++) tickets.push((await a.call('POST', '/api/devices/socket')).json().ticket);
  assert.equal((await rawUpgrade(port, `/api/devices/socket?ticket=${tickets[0]}`)).status, 401);
  assert.equal((await rawUpgrade(port, `/api/devices/socket?ticket=${tickets[1]}`)).status, 101);

  // a flood of text messages closes the socket (1008)
  const flood = await connect(port, a);
  for (let i = 0; i < 1001; i++) flood.send({ t: 'ping' });
  assert.equal((await flood.closed).code, CLOSE.protocol);

  // B stops reading: frames to it pile up on the server only up to 16 MB, then A is told B is unreachable
  const sa = await connect(port, a);
  const sb = await connect(port, b, WsClient);
  sb.ws._socket.pause();
  const chunk = relayFrame(devB.id, Buffer.alloc(256 * 1024, 3));
  let refused;
  let sent = 0;
  while (sent < 400 && !refused) {
    sa.ws.send(chunk);
    if (++sent % 8 === 0) refused = await sa.next('relay-failed', 100).catch(() => undefined);
  }
  assert.deepEqual(refused, { t: 'relay-failed', to: devB.id, reason: 'offline' });
  // only forwarded frames count toward the day: at least the 16 MB that piled up, never the refused ones
  const used = app.deviceHub.relayUsedToday(user.id);
  assert.equal(used % chunk.length, 0);
  assert.ok(used >= 16 * 1024 * 1024 && used < sent * chunk.length, `${used} of ${sent * chunk.length}`);
  sb.ws._socket.resume();
  const first = (await sb.next((m) => m.binary, 5000)).binary;
  assert.equal(idOfFrame(first), devA.id);
});

test('hub: stopping the server closes the sockets (1001) and stores last seen', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { a, devA } = await account(app);
  const sa = await connect(port, a);
  app.db.prepare('UPDATE devices SET last_seen_at = 1 WHERE id = ?').run(devA.id);
  const db = app.db;
  const seen = [];
  const origClose = db.close.bind(db);
  db.close = () => {
    seen.push(db.prepare('SELECT last_seen_at FROM devices WHERE id = ?').get(devA.id).last_seen_at);
    db.close = origClose;
    return origClose();
  };
  await app.close();
  assert.equal((await sa.closed).code, CLOSE.stopping);
  assert.ok(seen[0] > 1, 'last seen written before the database closed');
});

test('hub: a stored sync push tells the account\'s other sockets to pull ({t:\'sync\'}), never the pusher, another account or a push that stored nothing', async (t) => {
  const { app } = await makeApp(t);
  const port = await listen(app);
  const { user, a } = await account(app);
  const { s: b } = await joinApproved(app, user.id, a);
  // a third device that has not been approved yet still syncs (by session): it hears too
  const c = sessionOf(app, user.id);
  await register(c, { name: 'Laptop', platform: 'desktop' });
  const other = await account(app, 'someone@example.com');
  const [sa, sb, sc, so] = [await connect(port, a), await connect(port, b), await connect(port, c), await connect(port, other.a)];
  const noSync = async (client, what) => {
    await sleep(150);
    assert.equal(client.inbox.filter((m) => m.t === 'sync').length, 0, what);
  };

  // the doc: A pushes, B and C pull now, A does not hear its own push, the other account hears nothing
  const put = await a.call('PUT', '/api/sync', { rev: 0, doc: { hosts: [{ id: 'h1', name: 'Max', updatedAt: 1 }] } });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(await sb.next('sync'), { t: 'sync' });
  assert.deepEqual(await sc.next('sync'), { t: 'sync' });
  await noSync(sa, 'the pusher');
  await noSync(so, 'another account');

  // a refused push (stale rev) stores nothing: nobody pulls
  assert.equal((await b.call('PUT', '/api/sync', { rev: 0, doc: { hosts: [] } })).statusCode, 409);
  await noSync(sa, 'after a conflict');
  await noSync(sc, 'after a conflict');

  // items: B pushes a song, A and C pull; the same push again stores nothing new and nudges nobody
  const item = { kind: 'track', id: 't1', updatedAt: 1000, data: { title: 'x' } };
  assert.equal((await b.call('POST', '/api/sync/items', { items: [item] })).statusCode, 200);
  await sa.next('sync');
  await sc.next('sync');
  await noSync(sb, 'the pusher (items)');
  assert.equal((await b.call('POST', '/api/sync/items', { items: [item] })).json().accepted, 1);
  await noSync(sa, 'an item push that stored nothing');

  // a session without a hub socket (a browser tab) pushes: every socket of the account pulls
  const web = sessionOf(app, user.id);
  assert.equal((await web.call('PUT', '/api/sync', { rev: 1, doc: { hosts: [] } })).statusCode, 200);
  await Promise.all([sa.next('sync'), sb.next('sync'), sc.next('sync')]);
  await noSync(so, 'another account (web push)');
});
