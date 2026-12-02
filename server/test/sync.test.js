import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getSecret } from '../src/routes/secrets.js';
import { localUser, makeApp } from './helpers.js';

const doc = (extra = {}) => ({
  hosts: [{ id: 'seed-host-maya', name: 'Maya', updatedAt: 1 }],
  stations: [],
  brains: [{ id: 'b1', name: 'OpenAI', kind: 'openai', apiKey: 'sk-plain', model: 'gpt-4o-mini', transport: 'server' }],
  voices: [],
  playlists: [],
  ...extra,
});

test('sync: empty doc, first push, stale rev conflict, keys moved to secrets', async (t) => {
  const { app } = await makeApp(t);
  const { call, user } = await localUser(app);
  assert.equal((await app.inject({ method: 'GET', url: '/api/sync' })).statusCode, 401);

  const empty = (await call('GET', '/api/sync')).json();
  assert.equal(empty.rev, 0);
  assert.equal(empty.doc, null);

  const put = await call('PUT', '/api/sync', { rev: 0, doc: doc() });
  assert.equal(put.statusCode, 200);
  assert.equal(put.json().rev, 1);

  const got = (await call('GET', '/api/sync')).json();
  assert.equal(got.rev, 1);
  assert.equal(got.doc.hosts[0].name, 'Maya');
  assert.equal(got.doc.brains[0].apiKey, undefined, 'plain keys never stored in the doc');
  assert.equal(got.doc.brains[0].secretRef, 'brain:b1');
  assert.equal(getSecret(app, user.id, 'brain:b1'), 'sk-plain');
  assert.doesNotMatch(app.db.prepare('SELECT json FROM sync_docs').get().json, /sk-plain/);

  // a second device still at rev 0 gets 409 with the current rev
  const stale = await call('PUT', '/api/sync', { rev: 0, doc: doc({ hosts: [] }) });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.code, 'conflict');
  assert.equal(stale.json().rev, 1);

  const next = await call('PUT', '/api/sync', { rev: 1, doc: doc({ deleted: { 'hosts:old': 5 } }) });
  assert.equal(next.json().rev, 2);
  assert.deepEqual((await call('GET', '/api/sync')).json().doc.deleted, { 'hosts:old': 5 });
});

test('sync validates the doc', async (t) => {
  const { app } = await makeApp(t);
  const { call } = await localUser(app);
  const bad = await call('PUT', '/api/sync', { rev: 0, doc: { hosts: 'nope' } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().error.code, 'invalid_doc');
  const noId = await call('PUT', '/api/sync', { rev: 0, doc: { hosts: [{ name: 'x' }] } });
  assert.equal(noId.statusCode, 400);
});

test('sync docs are per user', async (t) => {
  const { app } = await makeApp(t);
  const a = await localUser(app, 'a@example.com');
  const b = await localUser(app, 'b@example.com');
  await a.call('PUT', '/api/sync', { rev: 0, doc: doc() });
  assert.equal((await b.call('GET', '/api/sync')).json().rev, 0);
  assert.equal((await b.call('GET', '/api/secrets/brain:b1')).statusCode, 404);
});

test('secrets: put, list with hint, never revealed in full, delete; bound to the user', async (t) => {
  const { app } = await makeApp(t);
  const { call, user } = await localUser(app);
  assert.equal((await call('PUT', '/api/secrets/voice:el', { value: 'el-abcdefghijk' })).statusCode, 200);
  assert.equal((await call('PUT', '/api/secrets/bad ref', { value: 'x' })).statusCode, 400);
  assert.equal((await call('PUT', '/api/secrets/x', { value: '' })).statusCode, 400);
  const list = (await call('GET', '/api/secrets')).json().secrets;
  assert.deepEqual(list.map((s) => [s.ref, s.hint]), [['voice:el', 'el-…hijk']]);
  const one = (await call('GET', '/api/secrets/voice:el')).json();
  assert.equal(one.hint, 'el-…hijk');
  assert.equal(one.value, undefined, 'the full key never goes back to a client');
  assert.doesNotMatch(JSON.stringify(one), /abcdefg/);
  // sealed with the user id as AAD: moving the row to another user makes it unreadable
  const row = app.db.prepare('SELECT value_enc FROM secrets').get();
  assert.throws(() => app.sealer.open(row.value_enc, `someone-else:voice:el`));
  assert.equal(app.sealer.open(row.value_enc, `${user.id}:voice:el`), 'el-abcdefghijk');
  assert.equal((await call('DELETE', '/api/secrets/voice:el')).statusCode, 204);
  assert.equal((await call('GET', '/api/secrets/voice:el')).statusCode, 404);
});

test('sync: hosts on the built-in brain get none (scripted fallback), on push and once for stored docs', async (t) => {
  const { app } = await makeApp(t);
  const { call, user } = await localUser(app);
  const legacy = doc({
    hosts: [
      { id: 'h1', name: 'Maya', brainId: 'builtin', updatedAt: 1 },
      { id: 'h2', name: 'Theo', brainId: 'old', updatedAt: 1 },
      { id: 'h3', name: 'Ava', brainId: 'b1', updatedAt: 1 },
    ],
    brains: [
      { id: 'b1', name: 'OpenAI', kind: 'openai', model: 'gpt-4o-mini', transport: 'server' },
      { id: 'old', name: 'Built-in host', kind: 'builtin', model: 'builtin', transport: 'device' },
    ],
  });
  // an older app pushes it: stored without the built-in brain
  assert.equal((await call('PUT', '/api/sync', { rev: 0, doc: legacy })).statusCode, 200);
  const got = (await call('GET', '/api/sync')).json().doc;
  assert.deepEqual(got.hosts.map((h) => h.brainId), [null, null, 'b1']);
  assert.deepEqual(got.brains.map((b) => b.id), ['b1']);

  // a doc stored before this version: migration 5 rewrites it once with a new rev
  const { migrateBuiltinBrains, withoutBuiltinBrain } = await import('../src/routes/syncDoc.js');
  app.db.prepare('UPDATE sync_docs SET json = ?, rev = 7 WHERE user_id = ?').run(JSON.stringify(legacy), user.id);
  assert.equal(migrateBuiltinBrains(app.db, 5), 1);
  const after = (await call('GET', '/api/sync')).json();
  assert.equal(after.rev, 8, 'devices pull the clean doc');
  assert.deepEqual(after.doc.hosts.map((h) => h.brainId), [null, null, 'b1']);
  assert.equal(migrateBuiltinBrains(app.db, 6), 0, 'nothing left to move');
  const clean = (await call('GET', '/api/sync')).json().doc;
  assert.equal(withoutBuiltinBrain(clean), clean, 'a clean doc is returned as is');
  assert.ok(app.db.prepare('SELECT 1 FROM migrations WHERE id = 5').get(), 'migration 5 recorded');
});

test('sync: memory cards are sealed at rest, opened for the owner, kept when an older app pushes without them', async (t) => {
  const { app } = await makeApp(t);
  const { call, user } = await localUser(app);
  const card = { id: 'm_1', text: 'Your sister Ana visits the weekend of November 7', kind: 'plans', source: 'callin', learnedAt: 1, createdAt: 1, updatedAt: 1 };
  assert.equal((await call('PUT', '/api/sync', { rev: 0, doc: doc({ memories: [card] }) })).statusCode, 200);
  const raw = app.db.prepare('SELECT json FROM sync_docs WHERE user_id = ?').get(user.id).json;
  assert.ok(!raw.includes('Ana'), 'no card text in the stored row');
  assert.match(JSON.parse(raw).memoriesSealed, /^v1\./);
  const got = (await call('GET', '/api/sync')).json();
  assert.deepEqual(got.doc.memories, [card]);
  assert.equal(got.doc.memoriesSealed, undefined);
  // an older app knows nothing of memories: its push keeps them
  assert.equal((await call('PUT', '/api/sync', { rev: 1, doc: doc() })).statusCode, 200);
  assert.equal((await call('GET', '/api/sync')).json().doc.memories[0].id, 'm_1');
  // forgetting everything: an empty list is stored as nothing
  assert.equal((await call('PUT', '/api/sync', { rev: 2, doc: doc({ memories: [] }) })).statusCode, 200);
  assert.equal(JSON.parse(app.db.prepare('SELECT json FROM sync_docs WHERE user_id = ?').get(user.id).json).memoriesSealed, undefined);
  assert.deepEqual((await call('GET', '/api/sync')).json().doc.memories, []);
  // another user cannot open them (bound to the user) and a client cannot plant a sealed blob
  const bad = await call('PUT', '/api/sync', { rev: 3, doc: doc({ memories: [{ id: 'x', text: 'y'.repeat(500) }] }) });
  assert.equal(bad.statusCode, 400);
  assert.equal((await call('PUT', '/api/sync', { rev: 3, doc: { ...doc(), memoriesSealed: 'v1.a.b.c' } })).statusCode, 200);
  assert.deepEqual((await call('GET', '/api/sync')).json().doc.memories, []);
});

test('sync: where a local model runs (runsOn, a device or null for any device) travels with brains and voices', async (t) => {
  const { app } = await makeApp(t);
  const { call } = await localUser(app);
  const brains = [
    { id: 'b-ollama', name: 'Ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2', transport: 'device', runsOn: { deviceId: 'dev-pc' } },
    { id: 'b-lan', name: 'LAN', kind: 'openai', baseUrl: 'http://192.168.1.20:11434/v1', model: 'x', transport: 'device', runsOn: null },
  ];
  const voices = [{ id: 'v-kokoro', name: 'Kokoro', kind: 'openai-compatible', baseUrl: 'http://localhost:8880/v1', transport: 'device', runsOn: { deviceId: 'dev-pc' } }];
  assert.equal((await call('PUT', '/api/sync', { rev: 0, doc: doc({ brains, voices }) })).statusCode, 200);
  const got = (await call('GET', '/api/sync')).json().doc;
  assert.deepEqual(got.brains.find((b) => b.id === 'b-ollama').runsOn, { deviceId: 'dev-pc' });
  assert.equal(got.brains.find((b) => b.id === 'b-lan').runsOn, null);
  assert.deepEqual(got.voices[0].runsOn, { deviceId: 'dev-pc' });
});

test('sync: speech-to-text providers travel with the doc (runsOn, keys to secrets) and an older app keeps them', async (t) => {
  const { app } = await makeApp(t);
  const { call, user } = await localUser(app);
  const sttProviders = [
    { id: 's-speaches', name: 'Speaches', kind: 'openai-compatible', baseUrl: 'http://localhost:8000/v1', model: 'Systran/faster-whisper-small', transport: 'device', runsOn: { deviceId: 'dev-pc' }, fallbackId: 's-openai' },
    { id: 's-openai', name: 'OpenAI', kind: 'openai', apiKey: 'sk-stt-plain', model: 'gpt-transcribe', transport: 'device' },
  ];
  assert.equal((await call('PUT', '/api/sync', { rev: 0, doc: doc({ sttProviders }) })).statusCode, 200);
  const got = (await call('GET', '/api/sync')).json().doc;
  assert.deepEqual(got.sttProviders[0].runsOn, { deviceId: 'dev-pc' });
  assert.equal(got.sttProviders[0].fallbackId, 's-openai');
  assert.equal(got.sttProviders[1].apiKey, undefined, 'plain keys never stored in the doc');
  assert.equal(got.sttProviders[1].secretRef, 'stt:s-openai');
  assert.equal(getSecret(app, user.id, 'stt:s-openai'), 'sk-stt-plain');
  assert.doesNotMatch(app.db.prepare('SELECT json FROM sync_docs').get().json, /sk-stt-plain/);
  // an app from before speech to text pushes without the list: the stored providers stay
  assert.equal((await call('PUT', '/api/sync', { rev: 1, doc: doc() })).statusCode, 200);
  assert.deepEqual((await call('GET', '/api/sync')).json().doc.sttProviders.map((p) => p.id), ['s-speaches', 's-openai']);
  // a new app deleting them all sends an empty list
  assert.equal((await call('PUT', '/api/sync', { rev: 2, doc: doc({ sttProviders: [] }) })).statusCode, 200);
  assert.deepEqual((await call('GET', '/api/sync')).json().doc.sttProviders, []);
  assert.equal((await call('PUT', '/api/sync', { rev: 3, doc: doc({ sttProviders: [{ name: 'no id' }] }) })).statusCode, 400);
});
