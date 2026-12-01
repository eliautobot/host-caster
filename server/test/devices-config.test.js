// Your devices settings: ICE_SERVERS forms, TURN credentials (coturn use-auth-secret), the relay and limits per edition.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { devicesFrom, loadConfig } from '../src/config.js';
import { iceServersFor, parseIceServers, parseTurnUrls, turnCredentials } from '../src/devices/ice.js';

test('ICE_SERVERS: default STUN, none, comma lists, the JSON form; turn: without credentials is refused', () => {
  assert.deepEqual(parseIceServers(undefined), [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }]);
  assert.deepEqual(parseIceServers(''), parseIceServers(undefined));
  assert.deepEqual(parseIceServers('none'), []);
  assert.deepEqual(parseIceServers(' NONE '), []);
  assert.deepEqual(parseIceServers('stun:stun.example.org:3478, stuns:stun.example.org:5349'), [
    { urls: 'stun:stun.example.org:3478' },
    { urls: 'stuns:stun.example.org:5349' },
  ]);
  const json = '[{"urls":"stun:a.example:3478"},{"urls":["turn:t.example:3478","turns:t.example:5349"],"username":"u","credential":"c"}]';
  assert.deepEqual(parseIceServers(json), [
    { urls: 'stun:a.example:3478' },
    { urls: ['turn:t.example:3478', 'turns:t.example:5349'], username: 'u', credential: 'c' },
  ]);
  for (const bad of [
    'turn:t.example:3478',
    'http://stun.example.org',
    'stun:',
    '[{"urls":"turn:t.example:3478"}]',
    '[{"urls":"turn:t.example:3478","username":"u"}]',
    '[{"urls":[]}]',
    '[{"urls":"ftp:x"}]',
    '[not json',
    '{"urls":"stun:x"}',
    '[42]',
  ]) {
    assert.throws(() => parseIceServers(bad), /ICE_SERVERS/, bad);
  }
});

test('TURN_URLS + TURN_SECRET: time-limited credentials the way coturn checks them', () => {
  assert.deepEqual(parseTurnUrls('', ''), []);
  assert.deepEqual(parseTurnUrls('turn:t.example:3478?transport=udp turns:t.example:5349', 's'), ['turn:t.example:3478?transport=udp', 'turns:t.example:5349']);
  assert.throws(() => parseTurnUrls('turn:t.example:3478', ''), /TURN_SECRET/);
  assert.throws(() => parseTurnUrls('stun:t.example:3478', 's'), /TURN_URLS/);

  const now = 1_800_000_000_000;
  const { username, credential } = turnCredentials('topsecret', 3600, now);
  const [expiry, random] = username.split(':');
  assert.equal(Number(expiry), now / 1000 + 3600);
  assert.match(random, /^[0-9a-f]{16}$/);
  assert.equal(credential, createHmac('sha1', 'topsecret').update(username).digest('base64'));
  assert.notEqual(turnCredentials('topsecret', 3600, now).username, username, 'a fresh random part each time');

  const cfg = devicesFrom({ TURN_URLS: 'turn:t.example:3478', TURN_SECRET: 'topsecret', TURN_TTL: '600', ICE_SERVERS: 'none' }, false);
  const list = iceServersFor(cfg, now);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].urls, ['turn:t.example:3478']);
  assert.equal(Number(list[0].username.split(':')[0]), now / 1000 + 600);
  assert.equal(iceServersFor(devicesFrom({}, false)).length, 2, 'no TURN without TURN_URLS');
});

test('devices settings: defaults per edition and overrides', () => {
  const self = devicesFrom({}, false);
  assert.equal(self.relay, true);
  assert.equal(self.relayMbPerDay, 0);
  assert.equal(self.max, 20);
  assert.equal(self.turnTtl, 86400);
  assert.equal(self.pingMs, 25_000);
  assert.equal(self.ticketTtlMs, 60_000);
  const online = devicesFrom({}, true);
  assert.equal(online.relay, false);
  assert.equal(online.relayMbPerDay, 1024);
  assert.equal(devicesFrom({ DEVICE_RELAY: 'off' }, false).relay, false);
  assert.equal(devicesFrom({ DEVICE_RELAY: 'on' }, true).relay, true);
  assert.equal(devicesFrom({ DEVICE_RELAY_MB_PER_DAY: '0' }, true).relayMbPerDay, 0, 'online can lift the limit too');
  assert.equal(devicesFrom({ DEVICE_RELAY_MB_PER_DAY: '-5' }, false).relayMbPerDay, 0);
  assert.equal(devicesFrom({ DEVICES_MAX: '5' }, false).max, 5);
  assert.equal(devicesFrom({ DEVICES_MAX: '0' }, false).max, 1);
  assert.equal(devicesFrom({ TURN_TTL: '5' }, false).turnTtl, 60, 'at least a minute');

  // a broken ICE setting stops the server at start (instead of breaking every device's connections)
  const dataDir = mkdtempSync(join(tmpdir(), 'hostcaster-test-'));
  try {
    assert.throws(() => loadConfig({ DATA_DIR: dataDir, ICE_SERVERS: 'turn:t.example:3478' }), /ICE_SERVERS/);
    assert.throws(() => loadConfig({ DATA_DIR: dataDir, TURN_URLS: 'turn:t.example:3478' }), /TURN_SECRET/);
    assert.equal(loadConfig({ DATA_DIR: dataDir }).devices.relay, true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
