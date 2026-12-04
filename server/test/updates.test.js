// Self-hosted update notice: GitHub's latest release (a fake on 127.0.0.1), what is offered, the owner-only API.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { DEFAULT_UPDATE_REPO, loadConfig } from '../src/config.js';
import { createServer } from '../src/index.js';
import { compareVersions, NOTES_MAX, parseVersion, releaseFrom } from '../src/updates/check.js';
import { fakeGitHub, release } from './fake-github.js';
import { localUser, makeApp } from './helpers.js';

const REPO = 'example/host-caster';

/** An app that checks the fake GitHub; the first local account is the server owner. */
async function updatesApp(t, env = {}) {
  const gh = await fakeGitHub(t);
  const made = await makeApp(t, { UPDATE_CHECK: 'on', UPDATE_REPO: REPO, UPDATE_API: gh.base, ALLOW_LOCAL_ACCOUNTS: 'true', ...env });
  return { ...made, gh };
}

const bump = (version, by) => version.split('.').map((n, i) => (i === 2 ? Number(n) + by : n)).join('.');

test('versions: x.y.z with an optional v, compared part by part', () => {
  assert.deepEqual(parseVersion('v0.1.13'), [0, 1, 13]);
  assert.equal(parseVersion('0.1.13-beta.1'), undefined);
  assert.equal(parseVersion('latest'), undefined);
  assert.ok(compareVersions('0.1.10', '0.1.9') > 0);
  assert.ok(compareVersions('0.2.0', '0.10.0') < 0);
  assert.equal(compareVersions('v1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0', '1.0.0'), undefined);
});

test('a release: drafts, prereleases and odd tags are never offered; notes trimmed; only https links', () => {
  assert.equal(releaseFrom(release('0.2.0', { draft: true }), REPO), undefined);
  assert.equal(releaseFrom(release('0.2.0', { prerelease: true }), REPO), undefined);
  assert.equal(releaseFrom(release('0.2.0', { tag_name: 'nightly' }), REPO), undefined);
  const r = releaseFrom(release('0.2.0', { body: `  ${'x'.repeat(NOTES_MAX + 500)}`, html_url: 'javascript:alert(1)' }), REPO);
  assert.equal(r.version, '0.2.0');
  assert.equal(r.notes.length, NOTES_MAX);
  assert.equal(r.url, `https://github.com/${REPO}/releases`);
  assert.equal(r.publishedAt, Date.parse('2026-12-01T12:00:00Z'));
});

test('a newer release: offered to the owner, with name, link, date and notes; the request carries no account data', async (t) => {
  const { app, config, gh } = await updatesApp(t);
  const owner = await localUser(app, 'owner@example.com');
  gh.set({ release: release('0.1.99') });
  const res = await owner.call('POST', '/api/server/update/check');
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.current, config.version);
  assert.equal(body.enabled, true);
  assert.equal(body.available, true);
  assert.equal(body.latest.version, '0.1.99');
  assert.equal(body.latest.name, 'Host-Caster 0.1.99');
  assert.match(body.latest.url, /^https:\/\//);
  assert.match(body.latest.notes, /\*\*Faster\*\*/);
  assert.ok(body.checkedAt > 0);
  assert.equal(body.error, undefined);
  assert.equal(gh.requests.length, 1);
  const sent = gh.requests[0];
  assert.equal(sent.url, `/repos/${REPO}/releases/latest`);
  assert.match(sent.headers['user-agent'], /^Host-Caster-server\//);
  assert.equal(sent.headers.cookie, undefined);
  assert.equal(sent.headers.authorization, undefined);
  assert.doesNotMatch(JSON.stringify(sent.headers), /owner@example\.com/);
  // GET says the same without asking GitHub again
  const got = await owner.call('GET', '/api/server/update');
  assert.equal(got.json().latest.version, '0.1.99');
  assert.equal(gh.requests.length, 1);
});

test('the same or an older version is not offered', async (t) => {
  const { app, config, gh } = await updatesApp(t);
  const owner = await localUser(app, 'owner@example.com');
  for (const version of [config.version, bump(config.version, -1)]) {
    gh.set({ release: release(version) });
    await app.updates.check();
    const body = (await owner.call('GET', '/api/server/update')).json();
    assert.equal(body.latest.version, version);
    assert.equal(body.available, false, version);
  }
});

test('a prerelease or a draft leaves what was known', async (t) => {
  const { app, gh } = await updatesApp(t);
  const owner = await localUser(app, 'owner@example.com');
  gh.set({ release: release('0.1.98', { prerelease: true }) });
  await app.updates.check();
  let body = (await owner.call('GET', '/api/server/update')).json();
  assert.equal(body.latest, undefined);
  assert.equal(body.available, false);
  gh.set({ release: release('0.1.97') });
  await app.updates.check();
  gh.set({ release: release('0.1.99', { draft: true }) });
  await app.updates.check();
  body = (await owner.call('GET', '/api/server/update')).json();
  assert.equal(body.latest.version, '0.1.97');
});

test('ETag: the next check asks If-None-Match and a 304 keeps the release', async (t) => {
  const { app, gh } = await updatesApp(t);
  const owner = await localUser(app, 'owner@example.com');
  gh.set({ release: release('0.1.99'), etag: 'W/"abc"' });
  await app.updates.check();
  const first = (await owner.call('GET', '/api/server/update')).json();
  await sleep(5);
  await app.updates.check();
  assert.equal(gh.requests[1].headers['if-none-match'], 'W/"abc"');
  const second = (await owner.call('GET', '/api/server/update')).json();
  assert.equal(second.latest.version, '0.1.99');
  assert.ok(second.checkedAt > first.checkedAt);
  assert.equal(second.error, undefined);
});

test('GitHub slow, missing or failing: a plain error, what was known stays', async (t) => {
  const { app, gh } = await updatesApp(t, { UPDATE_TIMEOUT_MS: '150' });
  const owner = await localUser(app, 'owner@example.com');
  gh.set({ release: release('0.1.99') });
  await app.updates.check();
  const before = (await owner.call('GET', '/api/server/update')).json();

  gh.set({ release: release('0.1.99'), delayMs: 1500 });
  await app.updates.check();
  let body = (await owner.call('GET', '/api/server/update')).json();
  assert.match(body.error, /did not answer/);
  assert.equal(body.latest.version, '0.1.99');
  assert.equal(body.checkedAt, before.checkedAt);

  gh.set({ status: 404 });
  await app.updates.check();
  body = (await owner.call('GET', '/api/server/update')).json();
  assert.match(body.error, new RegExp(`No release found for ${REPO}`));

  gh.set({ status: 500 });
  await app.updates.check();
  assert.match((await owner.call('GET', '/api/server/update')).json().error, /GitHub answered 500/);

  gh.set({ raw: 'not json' });
  await app.updates.check();
  assert.match((await owner.call('GET', '/api/server/update')).json().error, /not a release/);

  // back to normal: the error goes
  gh.set({ release: release('0.1.99') });
  await app.updates.check();
  assert.equal((await owner.call('GET', '/api/server/update')).json().error, undefined);
});

test('UPDATE_CHECK=off: no call at all, Check now says so, the owner still sees the version', async (t) => {
  const gh = await fakeGitHub(t);
  const { app, config } = await makeApp(t, {
    UPDATE_CHECK: 'off', UPDATE_REPO: REPO, UPDATE_API: gh.base, UPDATE_FIRST_DELAY_MS: '0', ALLOW_LOCAL_ACCOUNTS: 'true',
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const owner = await localUser(app, 'owner@example.com');
  await sleep(150);
  const body = (await owner.call('GET', '/api/server/update')).json();
  assert.deepEqual(body, { current: config.version, enabled: false, repo: REPO, available: false });
  const now = await owner.call('POST', '/api/server/update/check');
  assert.equal(now.statusCode, 409);
  assert.equal(now.json().error.code, 'update_check_off');
  assert.equal(gh.requests.length, 0);
});

test('the schedule: a check soon after the server listens, then again', async (t) => {
  const { app, gh } = await updatesApp(t, { UPDATE_FIRST_DELAY_MS: '0', UPDATE_EVERY_MS: '1000' });
  gh.set({ release: release('0.1.99') });
  await app.inject({ method: 'GET', url: '/api/health' });
  await sleep(100);
  assert.equal(gh.requests.length, 0, 'no check before the server listens');
  await app.listen({ port: 0, host: '127.0.0.1' });
  for (let i = 0; i < 50 && gh.requests.length < 1; i++) await sleep(20);
  assert.equal(gh.requests.length, 1);
  for (let i = 0; i < 100 && gh.requests.length < 2; i++) await sleep(20);
  assert.equal(gh.requests.length, 2);
});

test('the schedule: a check that failed is tried again sooner than the usual pace', async (t) => {
  const { app, gh } = await updatesApp(t, { UPDATE_FIRST_DELAY_MS: '0', UPDATE_EVERY_MS: '600000', UPDATE_RETRY_MS: '1000' });
  gh.set({ status: 500 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  for (let i = 0; i < 50 && gh.requests.length < 1; i++) await sleep(20);
  assert.equal(gh.requests.length, 1);
  // GitHub answers again: the retry (1 s here) gets it, not the next round (10 min here)
  gh.set({ release: release('0.1.99') });
  for (let i = 0; i < 100 && gh.requests.length < 2; i++) await sleep(20);
  assert.equal(gh.requests.length, 2);
});

test('owner only: the first account sees it, everyone else gets 404', async (t) => {
  const { app, gh } = await updatesApp(t);
  gh.set({ release: release('0.1.99') });
  const signedOut = await app.inject({ method: 'GET', url: '/api/server/update' });
  assert.equal(signedOut.statusCode, 404);
  const first = await localUser(app, 'first@example.com');
  const second = await localUser(app, 'second@example.com');
  assert.equal((await first.call('GET', '/api/me')).json().user.serverOwner, true);
  assert.equal((await second.call('GET', '/api/me')).json().user.serverOwner, undefined);
  assert.equal((await first.call('GET', '/api/server/update')).statusCode, 200);
  assert.equal((await second.call('GET', '/api/server/update')).statusCode, 404);
  assert.equal((await second.call('POST', '/api/server/update/check')).statusCode, 404);
  assert.equal(gh.requests.length, 0);
});

test('owner only: ADMIN_EMAILS picks the owners instead of the first account', async (t) => {
  const { app } = await updatesApp(t, { ADMIN_EMAILS: 'Boss@Example.com, other@example.com' });
  const first = await localUser(app, 'first@example.com');
  const boss = await localUser(app, 'boss@example.com');
  assert.equal((await first.call('GET', '/api/server/update')).statusCode, 404);
  assert.equal((await boss.call('GET', '/api/server/update')).statusCode, 200);
  assert.equal((await boss.call('GET', '/api/me')).json().user.serverOwner, true);
});

test('Check now: at most once a minute', async (t) => {
  const { app, gh } = await updatesApp(t);
  const owner = await localUser(app, 'owner@example.com');
  gh.set({ release: release('0.1.99') });
  assert.equal((await owner.call('POST', '/api/server/update/check')).statusCode, 200);
  const again = await owner.call('POST', '/api/server/update/check');
  assert.equal(again.statusCode, 429);
  assert.equal(again.json().error.code, 'too_soon');
  assert.ok(Number(again.headers['retry-after']) > 50);
  assert.equal(gh.requests.length, 1);
});

test('a restart still knows the last answer', async (t) => {
  const gh = await fakeGitHub(t);
  gh.set({ release: release('0.1.99') });
  const dataDir = mkdtempSync(join(tmpdir(), 'hostcaster-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const env = { DATA_DIR: dataDir, APP_DIST: join(dataDir, 'no-dist'), UPDATE_REPO: REPO, UPDATE_API: gh.base, ALLOW_LOCAL_ACCOUNTS: 'true' };
  const one = await createServer(loadConfig(env), { logger: false });
  const owner = await localUser(one, 'owner@example.com');
  await one.updates.check();
  await one.close();
  const two = await createServer(loadConfig(env), { logger: false });
  t.after(() => two.close());
  const body = (await two.inject({ method: 'GET', url: '/api/server/update', headers: { cookie: owner.cookie } })).json();
  assert.equal(body.latest.version, '0.1.99');
  assert.equal(body.available, true);
  // another repo: that answer is not this one's
  const other = await createServer(loadConfig({ ...env, UPDATE_REPO: 'someone/else' }), { logger: false });
  t.after(() => other.close());
  assert.equal((await other.inject({ method: 'GET', url: '/api/server/update', headers: { cookie: owner.cookie } })).json().latest, undefined);
});

test('config: UPDATE_REPO and UPDATE_API are checked; the online edition never checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostcaster-test-'));
  try {
    assert.throws(() => loadConfig({ DATA_DIR: dir, UPDATE_REPO: 'not a repo' }), /UPDATE_REPO/);
    assert.throws(() => loadConfig({ DATA_DIR: dir, UPDATE_API: 'ftp://x' }), /UPDATE_API/);
    assert.doesNotThrow(() => loadConfig({ DATA_DIR: dir, UPDATE_CHECK: 'off', UPDATE_REPO: 'not a repo' }));
    const c = loadConfig({ DATA_DIR: dir });
    assert.equal(c.updates.enabled, true);
    assert.equal(c.updates.repo, DEFAULT_UPDATE_REPO);
    assert.match(DEFAULT_UPDATE_REPO, /^[\w.-]+\/host-caster$/);
    assert.equal(c.updates.api, 'https://api.github.com');
    assert.equal(c.updates.firstDelayMs, 60_000);
    assert.equal(c.updates.everyMs, 6 * 3600_000);
    assert.equal(c.updates.retryMs, 30 * 60_000);
    assert.equal(c.updates.timeoutMs, 10_000);
    assert.equal(c.migrationBackup, true);
    assert.equal(loadConfig({ DATA_DIR: dir, SKIP_MIGRATION_BACKUP: '1' }).migrationBackup, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
