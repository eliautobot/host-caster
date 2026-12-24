import assert from 'node:assert/strict';
import test from 'node:test';
import { access, invalidateAccess, status } from '../src/integrations/connected/auth.js';
import { getLink } from '../src/integrations/connected/store.js';
import { loadConfig } from '../src/config.js';
import { createSession } from '../src/auth/session.js';
import { appPkce, bindingCookieOf, localUser, makeApp } from './helpers.js';
import { startFakeConnectedAuth } from './fake-connected-auth.js';
import { clientFor } from './actions-helpers.js';

const api = (provider) => `/api/connected/${provider}`;

async function fixture(t, handleApi) {
  const fake = await startFakeConnectedAuth(t, handleApi);
  const { app } = await makeApp(t, fake.env);
  const u = await localUser(app);
  const uid = u.user.id;
  async function begin(provider, options = {}, user = u) {
    const result = await user.call('POST', api(provider) + '/start', options);
    assert.equal(result.statusCode, 200, result.body);
    const start = new URL(result.json().url);
    const launch = () => app.inject({ method: 'GET', url: start.pathname + start.search, headers: options.app ? {} : { cookie: user.cookie } });
    const go = await launch();
    assert.equal(go.statusCode, 302);
    assert.equal(go.headers['referrer-policy'], 'no-referrer');
    const consent = new URL(go.headers.location);
    assert.equal(consent.origin, fake.base);
    assert.equal(consent.searchParams.get('redirect_uri'), `http://localhost:8660/auth/connected/${provider}/callback`);
    assert.equal(consent.searchParams.get('code_challenge_method'), 'S256');
    assert.match(consent.searchParams.get('code_challenge'), /^[\w-]{43}$/);
    const res = await fetch(consent, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const cb = new URL(res.headers.get('location'));
    const bind = bindingCookieOf(go);
    const callback = (cookie = options.app ? bind : user.cookie + '; ' + bind, to = provider) =>
      app.inject({ method: 'GET', url: `/auth/connected/${to}/callback${cb.search}`, headers: { cookie } });
    return { callback, bind, launch, scope: consent.searchParams.get('scope') };
  }
  async function connect(provider, options, user = u) {
    const pending = await begin(provider, options, user);
    const cb = await pending.callback();
    assert.equal(cb.headers.location, `http://localhost:8660/#/settings/connections?${provider}=connected`);
    const st = await user.call('GET', api(provider) + '/status');
    assert.equal(st.statusCode, 200, st.body);
    return { ...pending, st: st.json() };
  }
  return { app, uid, u, begin, connect, ...fake };
}

test('no credentials: status is unavailable, signed-out/CSRF and unknown services are blocked', async (t) => {
  const { app } = await makeApp(t);
  const u = await localUser(app);
  const path = api('microsoft');
  assert.equal((await app.inject({ method: 'GET', url: path + '/status' })).statusCode, 401);
  const info = (await u.call('GET', path + '/status')).json();
  assert.equal(info.configured, false);
  assert.equal(info.connected, false);
  assert.equal((await u.call('POST', path + '/start', {})).json().error.code, 'provider_disabled');
  assert.equal((await u.call('GET', api('google') + '/status')).statusCode, 404);
  assert.equal((await u.call('GET', api('constructor') + '/status')).statusCode, 404);
  assert.equal((await app.inject({ method: 'PUT', url: path + '/settings', headers: { cookie: u.cookie }, payload: {} })).statusCode, 403);
});

test('OAuth endpoints and callback origins must not leak credentials over insecure transport', async (t) => {
  const { app } = await makeApp(t);
  const opts = { DATA_DIR: app.config.dataDir, TODOIST_CLIENT_ID: 'client', TODOIST_CLIENT_SECRET: 'secret' };
  assert.throws(() => loadConfig({ ...opts, PUBLIC_URL: 'http://host.example' }), /HTTPS PUBLIC_URL/);
  for (const endpoint of ['http://todoist.example', 'https://x:y@example.org/', 'https://example.org/?k=v', 'invalid']) {
    assert.throws(() => loadConfig({ ...opts, TODOIST_TOKEN_URL: endpoint }), /provider endpoint/);
  }
  const config = loadConfig({ ...opts, PUBLIC_URL: 'https://host.example/' });
  assert.equal(config.todoist.enabled, true);
  assert.equal(config.microsoft.enabled, false);
});

test('Microsoft Graph read-only by default; write scope requires consent, calendar and tasks are independent', async (t) => {
  const { app, uid, u, connect } = await fixture(t);
  const provider = 'microsoft';
  const change = (p) => u.call('PUT', api(provider) + '/settings', p);
  const first = await connect(provider, { return: '//evil.example' });
  assert.equal(first.scope, 'User.Read offline_access Tasks.Read');
  assert.equal(first.st.tasks, true);
  assert.equal(first.st.writeTasks, false);
  assert.equal(first.st.calendar, false);
  await assert.rejects(access(app, uid, provider, 'calendar'), { code: 'service_off' });
  await assert.rejects(access(app, uid, provider, 'tasks', true), { code: 'service_off' });
  assert.equal((await change({ writeTasks: true })).json().error.code, 'scope_missing');
  assert.equal((await change({ writeTasks: 'false' })).statusCode, 400);
  assert.equal((await change({ grants: { writeTasks: true } })).statusCode, 400);

  const second = await connect(provider, { writeTasks: true, calendar: true });
  assert.equal(second.scope, 'User.Read offline_access Tasks.ReadWrite Calendars.Read');
  assert.equal(second.st.accountId, first.st.accountId);
  assert.ok(second.st.calendar && second.st.writeTasks && !second.st.writeCalendar);
  const before = await access(app, uid, provider, 'tasks', true);
  assert.match(before.baseUrl, /\/v1\.0$/);
  assert.equal((await change({ tasks: false })).json().writeTasks, false);
  assert.equal((await change({ tasks: true })).json().writeTasks, false);
  assert.equal((await change({ writeTasks: true })).json().writeTasks, true);
  assert.notEqual((await access(app, uid, provider, 'tasks')).grantId, before.grantId);
  assert.equal((await change({ tasks: false, writeTasks: true })).statusCode, 400);
  const calendar = await connect(provider, { writeCalendar: true });
  assert.equal(calendar.scope, 'User.Read offline_access Calendars.ReadWrite');
  await access(app, uid, provider, 'calendar', true);
  await assert.rejects(access(app, uid, provider, 'tasks'), { code: 'service_off' });
});

test('Todoist: grant follows provider response, actual scopes and room for explicit deletion permission', async (t) => {
  const { app, u, uid, begin, connect, controls } = await fixture(t);
  const path = api('todoist');
  assert.equal((await u.call('POST', path + '/start', { calendar: true })).statusCode, 400);
  assert.equal((await connect('todoist')).scope, 'data:read');
  controls.scope = 'data:read';
  const partial = await connect('todoist', { writeTasks: true });
  assert.equal(partial.scope, 'data:read_write,data:delete');
  assert.equal(partial.st.writeTasks, false);
  controls.scope = 'data:read_write';
  assert.equal((await connect('todoist', { writeTasks: true })).st.writeTasks, false);
  controls.scope = 'data:read_write data:delete';
  const full = await connect('todoist', { writeTasks: true });
  assert.equal(full.st.writeTasks, true);
  assert.equal(full.st.calendar, false);
  assert.match((await access(app, uid, 'todoist', 'tasks', true)).baseUrl, /\/api\/v1$/);
  const minimal = await connect('todoist');
  assert.equal(minimal.st.grants.writeTasks, false, 'previously consented scopes cannot expand this request');
  controls.scope = 'task:add';
  const refused = await (await begin('todoist')).callback();
  assert.match(refused.headers.location, /scope_missing/);
  assert.equal(status(app, uid, 'todoist').connected, true, 'unsuccessful consent preserves prior link');
});

test('account IDs are stable per listener and service, never transferred or exposed with secrets', async (t) => {
  const { app, u, uid, connect, controls, begin } = await fixture(t);
  const other = await localUser(app, 'another@example.com');
  const first = await connect('microsoft');
  const second = await connect('todoist');
  const third = await connect('microsoft', {}, other);
  assert.equal(new Set([first.st.accountId, second.st.accountId, third.st.accountId]).size, 3);
  assert.match(first.st.accountId, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(first.st), /account-1|token|secret|refresh/i);
  assert.doesNotMatch(JSON.stringify(app.db.prepare('SELECT * FROM connected_links').all()), /access-|refresh-|private-profile|account-1/);
  controls.identity = 'account-2';
  const attempt = await begin('microsoft', { writeTasks: true });
  assert.match((await attempt.callback()).headers.location, /account_changed/);
  assert.equal(status(app, uid, 'microsoft').accountId, first.st.accountId);
  assert.equal(status(app, uid, 'microsoft').writeTasks, false);
  assert.equal((await u.call('DELETE', api('microsoft'))).statusCode, 204);
  const switched = await connect('microsoft');
  assert.notEqual(switched.st.accountId, first.st.accountId);
  const copy = app.db.prepare("SELECT tokens_enc FROM connected_links WHERE user_id=? AND provider='microsoft'").get(uid);
  app.db.prepare("UPDATE connected_links SET tokens_enc=? WHERE user_id=? AND provider='microsoft'").run(copy.tokens_enc, other.user.id);
  assert.equal(status(app, other.user.id, 'microsoft').connected, false, 'sealed link is for this user only');
  assert.equal(status(app, uid, 'microsoft').connected, true);
});

test('Microsoft hosts act only on their listener’s grant, even with identical task and list IDs', async (t) => {
  const records = new Map();
  const writes = [];
  const { app, u, controls, connect } = await fixture(t, (req, res, url, raw, identity) => {
    const list = { id: 'L', displayName: 'Tasks', wellknownListName: 'defaultList', isOwner: true, isShared: false };
    if (!records.has(identity)) records.set(identity, { id: 'T', title: 'Check invoice', status: 'notStarted' });
    const record = records.get(identity);
    const path = url.pathname.slice('/microsoft/v1.0/me/todo/lists'.length);
    const send = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && path === '') return send({ value: [list] });
    if (req.method === 'GET' && path === '/L') return send(list);
    if (req.method === 'GET' && path === '/L/tasks') return send({ value: [record] });
    if (req.method === 'GET' && path === '/L/tasks/T') return send(record);
    if (req.method === 'PATCH' && path === '/L/tasks/T') {
      writes.push(identity);
      Object.assign(record, JSON.parse(raw));
      return send(record);
    }
    res.writeHead(404); res.end();
  });
  const other = await localUser(app, 'another@example.com');
  const first = (await connect('microsoft', { writeTasks: true })).st;
  controls.identity = 'account-2';
  const second = (await connect('microsoft', { tasks: true, calendar: true }, other)).st;
  const agent = async (who) => (await who.call('GET', '/api/agent/status')).json().tools.connected.microsoft;
  assert.equal((await agent(u)).writeTasks, true);
  assert.equal((await agent(u)).calendar, false);
  assert.equal((await agent(other)).writeTasks, false);
  assert.equal((await agent(other)).calendar, true);
  const a = clientFor(app, u.cookie);
  const b = clientFor(app, other.cookie);
  const task = { accountId: first.accountId, listId: 'L', taskId: 'T', title: 'Check invoice' };
  const op = 'microsoft.complete';
  assert.notEqual((await b.propose(op, { ...task, accountId: second.accountId })).statusCode, 201);
  await connect('microsoft', { writeTasks: true }, other);
  assert.notEqual((await b.propose(op, task)).statusCode, 201);
  const pending = (await a.propose(op, task)).json().action;
  assert.equal((await b.confirm(pending)).statusCode, 404);
  const { token } = (await a.confirm(pending)).json();
  assert.equal((await b.execute(pending, token)).statusCode, 404);
  assert.deepEqual(writes, []);
  assert.equal((await a.execute(pending, token)).json().action.status, 'done');
  assert.deepEqual(writes, ['account-1']);
  const read = async who => (await who.call('GET', '/api/connected/microsoft/tasks')).json().tasks[0].status;
  assert.equal(await read(u), 'completed');
  assert.equal(await read(other), 'needsAction');
  assert.equal((await u.call('DELETE', '/api/connected/microsoft')).statusCode, 204);
  assert.equal((await agent(u)).connected, false);
  assert.equal((await agent(other)).writeTasks, true);
  assert.equal((await b.run(op, { ...task, accountId: second.accountId })).status, 'done');
  assert.deepEqual(writes, ['account-1', 'account-2']);
});

test('Todoist: identical task IDs do not let agents share approval, edits or disconnects', async (t) => {
  const writes = [];
  const records = new Map();
  const { app, u, controls, connect } = await fixture(t, (req, res, url, raw, identity) => {
    const project = { id: 'P1', name: 'Inbox', inbox_project: true, is_shared: false, role: 'READ_WRITE' };
    if (!records.has(identity)) records.set(identity, { id: 'T1', project_id: project.id, content: 'Call shop', checked: false, due: null });
    const task = records.get(identity);
    const send = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && url.pathname === '/todoist/api/v1/projects/P1') return send(project);
    if (url.pathname === '/todoist/api/v1/tasks/T1') {
      if (req.method === 'GET') return send(task);
      if (req.method === 'POST') {
        writes.push(identity);
        task.content = JSON.parse(raw).content;
        return send(task);
      }
    }
    res.writeHead(404); res.end();
  });
  const other = await localUser(app, 'another@example.com');
  const first = (await connect('todoist', { writeTasks: true })).st;
  controls.identity = 'account-2';
  const second = (await connect('todoist', {}, other)).st;
  const a = clientFor(app, u.cookie);
  const b = clientFor(app, other.cookie);
  const agent = async who => (await who.call('GET', '/api/agent/status')).json().tools.connected.todoist;
  assert.equal((await agent(u)).writeTasks, true);
  assert.equal((await agent(other)).writeTasks, false);
  const edit = { accountId: first.accountId, listId: 'P1', taskId: 'T1', title: 'Call shop', newTitle: 'Call garage' };
  const otherEdit = { ...edit, accountId: second.accountId, newTitle: 'Check invoice' };
  assert.notEqual((await b.propose('todoist.edit', otherEdit)).statusCode, 201);
  await connect('todoist', { writeTasks: true }, other);
  assert.notEqual((await b.propose('todoist.edit', edit)).statusCode, 201);
  const pending = (await a.propose('todoist.edit', edit)).json().action;
  assert.equal((await b.confirm(pending)).statusCode, 404);
  const { token } = (await a.confirm(pending)).json();
  assert.equal((await b.execute(pending, token)).statusCode, 404);
  assert.deepEqual(writes, []);
  assert.equal((await a.execute(pending, token)).json().action.status, 'done');
  assert.equal(records.get('account-1').content, edit.newTitle);
  assert.equal((await u.call('DELETE', api('todoist'))).statusCode, 204);
  assert.equal((await agent(u)).connected, false);
  assert.equal((await agent(other)).writeTasks, true);
  assert.equal((await b.run('todoist.edit', otherEdit)).status, 'done');
  assert.equal(records.get('account-2').content, otherEdit.newTitle);
  assert.equal(records.get('account-1').content, edit.newTitle);
  assert.deepEqual(writes, ['account-1', 'account-2']);
});

test('web: denial, wrong browser, wrong account, service substitution, replay, provider failure never link', async (t) => {
  const { app, u, uid, begin, controls } = await fixture(t);
  const other = await localUser(app, 'another@example.com');
  const one = await begin('microsoft');
  assert.match((await one.launch()).headers.location, /link_expired/);
  assert.match((await one.callback(u.cookie)).headers.location, /state_invalid/);
  assert.match((await one.callback()).headers.location, /state_invalid/);
  const two = await begin('microsoft');
  assert.match((await two.callback(other.cookie + '; ' + two.bind)).headers.location, /state_invalid/);
  const three = await begin('microsoft');
  assert.match((await three.callback(undefined, 'todoist')).headers.location, /state_invalid/);
  assert.equal(status(app, uid, 'todoist').connected, false);
  controls.deny = true;
  assert.match((await (await begin('microsoft')).callback()).headers.location, /access_denied/);
  controls.deny = false;
  controls.badProfile = true;
  assert.match((await (await begin('microsoft')).callback()).headers.location, /token_exchange_failed/);
  assert.equal(status(app, uid, 'microsoft').connected, false);
});

test('malformed grants and sign-out during token exchange never activate a link', async (t) => {
  const { app, uid, u, controls, begin } = await fixture(t);
  const authorize = async () => (await begin('microsoft', { writeTasks: true })).callback();
  controls.expiresIn = 0;
  assert.match((await authorize()).headers.location, /token_exchange_failed/);
  controls.expiresIn = 3600;
  controls.scope = ['Tasks.ReadWrite'];
  assert.match((await authorize()).headers.location, /token_exchange_failed/);
  controls.scope = undefined;
  const wait = pause(controls);
  const result = authorize();
  await wait.arrived;
  await u.call('POST', '/api/auth/logout');
  wait.resume();
  assert.match((await result).headers.location, /state_invalid/);
  assert.equal(status(app, uid, 'microsoft').connected, false);
});

test('native: browser has no session, sealed result needs original app session, code and verifier exactly once', async (t) => {
  const { app, u, uid, begin } = await fixture(t);
  const path = api('todoist');
  const { verifier, challenge } = appPkce();
  const native = () => {
    const { token } = createSession(app, uid, 'app');
    return { call: (method, url, payload) => app.inject({ method, url, payload, headers: { authorization: 'Bearer ' + token } }) };
  };
  const client = native();
  assert.equal((await client.call('POST', path + '/start', { app: true })).statusCode, 400);
  const start = async () => {
    const flow = await begin('todoist', { app: true, cc: challenge }, client);
    const deep = new URL((await flow.callback()).headers.location);
    assert.equal(deep.protocol, 'hostcaster:');
    assert.equal(deep.host, 'connected');
    assert.equal(deep.searchParams.get('provider'), 'todoist');
    assert.equal(status(app, uid, 'todoist').connected, false);
    const row = app.db.prepare("SELECT data FROM auth_flows WHERE kind='connectedfinish'").get();
    assert.doesNotMatch(row.data, /access-|refresh-/);
    return deep.searchParams.get('code');
  };
  const finish = (code, who = client, v = verifier) => who.call('POST', path + '/finish', { code, verifier: v });
  assert.equal((await finish(await start(), u)).statusCode, 400);
  assert.equal((await finish(await start(), native())).statusCode, 400);
  const bad = await start();
  assert.equal((await finish(bad, client, appPkce().verifier)).statusCode, 400);
  assert.equal((await finish(bad)).statusCode, 400);
  const expired = await start();
  app.db.prepare("UPDATE auth_flows SET expires_at=0 WHERE kind='connectedfinish'").run();
  assert.equal((await finish(expired)).statusCode, 400);
  const good = await start();
  assert.equal((await finish(good)).json().connected, true);
  assert.equal((await finish(good)).statusCode, 400);
});

test('one refresh for concurrent requests; rotation, narrowed scopes, outage and revoked refresh token', async (t) => {
  const { app, uid, controls, connect, log } = await fixture(t);
  await connect('microsoft', { writeTasks: true });
  const token = () => getLink(app, uid, 'microsoft').tokens;
  const call = () => access(app, uid, 'microsoft', 'tasks', true);
  const expire = () => invalidateAccess(app, uid, 'microsoft', token().accessToken);
  const first = token();
  expire();
  const accesses = await Promise.all(Array.from({ length: 15 }, call));
  assert.equal(new Set(accesses.map((x) => x.token)).size, 1);
  assert.notEqual(token().refreshToken, first.refreshToken);
  assert.notEqual(token().accessToken, first.accessToken);
  invalidateAccess(app, uid, 'microsoft', first.accessToken);
  assert.equal((await call()).token, accesses[0].token, 'old 401 response cannot expire the new credentials');
  assert.equal(log.filter((row) => row.params.get('grant_type') === 'refresh_token').length, 1);
  expire();
  controls.tokenError = 'temporarily_unavailable';
  await assert.rejects(call(), { code: 'token_exchange_failed' });
  assert.ok(status(app, uid, 'microsoft').connected);
  controls.tokenError = undefined;
  controls.scope = 'User.Read Tasks.Read';
  await assert.rejects(call(), { code: 'service_off' });
  assert.ok(!status(app, uid, 'microsoft').writeTasks);
  expire();
  controls.tokenError = 'invalid_grant';
  await assert.rejects(access(app, uid, 'microsoft', 'tasks'), { code: 'connection_expired' });
  assert.equal(status(app, uid, 'microsoft').connected, false);
});

test('Todoist non-refreshing tokens require reconnection on 401 or expiry', async (t) => {
  const { app, uid, controls, connect } = await fixture(t);
  controls.noRefresh = true;
  await connect('todoist');
  const { token } = await access(app, uid, 'todoist', 'tasks');
  invalidateAccess(app, uid, 'todoist', token);
  assert.equal(status(app, uid, 'todoist').connected, false);
  await assert.rejects(access(app, uid, 'todoist', 'tasks'), { code: 'connection_expired' });

  await connect('todoist');
  const expiresAt = getLink(app, uid, 'todoist').tokens.expiresAt;
  t.mock.timers.enable({ apis: ['Date'], now: expiresAt });
  assert.equal(status(app, uid, 'todoist').connected, false);
  await assert.rejects(access(app, uid, 'todoist', 'tasks'), { code: 'connection_expired' });
});

function pause(controls) {
  const arrived = Promise.withResolvers();
  const resume = Promise.withResolvers();
  controls.beforeIssue = async () => { arrived.resolve(); await resume.promise; };
  return { arrived: arrived.promise, resume: () => { controls.beforeIssue = undefined; resume.resolve(); } };
}

test('disconnect or disabling writes while provider responds cannot restore stale consent', async (t) => {
  const { app, uid, u, begin, connect, controls } = await fixture(t);
  const path = api('todoist');
  const flow = await begin('todoist');
  let wait = pause(controls);
  const connecting = flow.callback();
  await wait.arrived;
  await u.call('DELETE', path);
  wait.resume();
  assert.match((await connecting).headers.location, /state_invalid/);
  assert.equal(status(app, uid, 'todoist').connected, false);

  await connect('todoist', { writeTasks: true });
  for (const action of ['off', 'disconnect']) {
    invalidateAccess(app, uid, 'todoist', getLink(app, uid, 'todoist').tokens.accessToken);
    wait = pause(controls);
    const refreshing = access(app, uid, 'todoist', 'tasks', true);
    await wait.arrived;
    if (action === 'off') await u.call('PUT', path + '/settings', { writeTasks: false });
    else await u.call('DELETE', path);
    const reader = action === 'off' ? access(app, uid, 'todoist', 'tasks') : undefined;
    wait.resume();
    await assert.rejects(refreshing, { code: action === 'off' ? 'service_off' : 'connection_expired' });
    if (action === 'off') {
      assert.equal((await reader).token, getLink(app, uid, 'todoist').tokens.accessToken);
      assert.equal(status(app, uid, 'todoist').writeTasks, false);
      await u.call('PUT', path + '/settings', { writeTasks: true });
    }
  }
  assert.equal(status(app, uid, 'todoist').connected, false);
});

test('disconnect and account deletion erase credentials and pending flows; Todoist revocation is authenticated', async (t) => {
  const { app, uid, u, begin, connect, log } = await fixture(t);
  await connect('microsoft');
  await connect('todoist');
  const token = getLink(app, uid, 'todoist').tokens.accessToken;
  const pending = await begin('todoist');
  assert.equal((await u.call('DELETE', api('todoist'))).statusCode, 204);
  assert.match((await pending.callback()).headers.location, /state_invalid/);
  const revocation = log.find((row) => row.path === '/api/v1/revoke');
  assert.match(revocation.headers.authorization, /^Basic /);
  assert.equal(revocation.params.get('token'), token);
  assert.equal(status(app, uid, 'microsoft').connected, true);
  await connect('todoist');
  await begin('microsoft');
  assert.equal((await u.call('DELETE', '/api/me')).statusCode, 204);
  assert.equal(app.db.prepare('SELECT count(*) n FROM connected_links').get().n, 0);
  assert.equal(app.db.prepare('SELECT count(*) n FROM auth_flows').get().n, 0);
  assert.equal(log.filter((row) => row.path === '/api/v1/revoke').length, 2);
});
