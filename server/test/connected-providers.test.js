// Real route + sealed action store tests, only the external APIs are simulated.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientFor } from './actions-helpers.js';
import { localUser, makeApp } from './helpers.js';
import { startConnectedProviders } from './fake-connected-providers.js';
import { getLink, saveLink, setPermissions } from '../src/integrations/connected/store.js';

const accounts = { microsoft: 'a'.repeat(64), todoist: 'b'.repeat(64) };
const ms = { accountId: accounts.microsoft, listId: 'MSL1', taskId: 'MST1', title: 'Prepare report' };
const td = { accountId: accounts.todoist, listId: 'TDL1', taskId: 'TDT1', title: 'Order coffee' };
const appointment = { accountId: accounts.microsoft, eventId: 'MSE1', title: 'Lunch break' };
const span = () => {
  const start = Date.now() + 2 * 86_400_000;
  return { timeZone: 'America/New_York', start, end: start + 1_800_000 };
};

async function setup(t) {
  const fixture = await startConnectedProviders({ token: 'test-token' });
  t.after(fixture.close);
  const { app } = await makeApp(t, {
    MICROSOFT_CLIENT_ID: 'test', MICROSOFT_CLIENT_SECRET: 'test', MICROSOFT_API_BASE: fixture.baseUrl + '/v1.0',
    TODOIST_CLIENT_ID: 'test', TODOIST_CLIENT_SECRET: 'test', TODOIST_API_BASE: fixture.baseUrl + '/api/v1',
  });
  const { user, cookie } = await localUser(app);
  function link(provider) {
    const grants = { tasks: true, writeTasks: true, calendar: provider === 'microsoft', writeCalendar: provider === 'microsoft' };
    saveLink(app, user.id, provider, { accountId: accounts[provider], grants, tokens: { accessToken: 'test-token', expiresAt: Date.now() + 3_600_000 } });
  }
  function revoke(provider) {
    const current = getLink(app, user.id, provider);
    setPermissions(app, user.id, provider, current, { ...current.settings, writeTasks: false, writeCalendar: false });
  }
  link('microsoft');
  link('todoist');
  const client = clientFor(app, cookie);
  const undo = async (a) => (await client.call('POST', `/api/actions/${a.id}/undo`, {})).json().action;
  const offer = async (...args) => {
    const proposal = await client.propose(...args);
    assert.equal(proposal.statusCode, 201, proposal.body);
    return proposal.json().action;
  };
  const accept = async (action) => {
    const confirm = await client.confirm(action);
    assert.equal(confirm.statusCode, 200, confirm.body);
    const result = await client.execute(action, confirm.json().token);
    assert.equal(result.statusCode, 200, result.body);
    return result.json().action;
  };
  return { ...fixture, ...client, offer, accept, undo, app, link, revoke };
}

test('connections expose only normalized views in the signed-in account, not attendee metadata or credentials', async (t) => {
  const { app, call, state } = await setup(t);
  const other = await localUser(app, 'other@example.com');
  state.events[0].attendees = [{ emailAddress: { address: 'hidden@example.com' } }];
  for (const [endpoint, list, task] of [['microsoft/tasks', ms.listId, ms.taskId], ['todoist/tasks', td.listId, td.taskId], ['microsoft/calendar']]) {
    const url = `/api/connected/${endpoint}`;
    assert.equal((await app.inject({ url })).statusCode, 401);
    assert.notEqual((await other.call('GET', url)).statusCode, 200);
    const result = await call('GET', url);
    assert.equal(result.statusCode, 200, result.body);
    assert.doesNotMatch(result.body, /test-token|grantId|hidden@example.com/);
    const view = result.json();
    if (list) {
      assert.equal(view.lists[0].id, list);
      assert.equal(view.lists[0].default, true);
      assert.equal(view.tasks[0].id, task);
      assert.deepEqual(view.partialLists, []);
    } else {
      const [event] = view.events;
      assert.equal(event.location, 'Central Park');
      assert.equal(event.editable, false);
      assert.equal(event.id, appointment.eventId);
    }
  }
  assert.equal(state.writes.length, 0);
});

test('Microsoft To Do: sync without unsupported $select keeps body and notes out of the response', async (t) => {
  const { state, call } = await setup(t);
  state.msTasks[0].body = { contentType: 'text', content: 'private task details' };
  state.msTasks[0].bodyLastModifiedDateTime = '2026-02-01T09:00:00Z';
  const res = await call('GET', '/api/connected/microsoft/tasks');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().tasks[0].title, ms.title);
  assert.doesNotMatch(res.body, /private task details|bodyLastModifiedDateTime/);
});

for (const [provider, task, key] of [['microsoft', ms, 'msTasks'], ['todoist', td, 'tdTasks']]) {
  const title = (task) => provider === 'todoist' ? task.content : task.title;
  const closed = (task) => provider === 'todoist' ? task.checked : task.status === 'completed';
  test(`${provider}: create, edit, clear, verify, undo, delete actual source records`, async (t) => {
    const { run, offer, confirm, accept, undo, call, state } = await setup(t);
    const records = state[key];
    const { accountId, listId } = task;
    const add = await run(provider + '.add', { accountId, listId, title: 'Order filters', due: '2029-06-25' });
    assert.equal(add.status, 'done', JSON.stringify(add.error));
    assert.equal(records.length, 2);
    const fresh = records[1];
    const due = () => provider === 'todoist' ? fresh.due?.date : fresh.dueDateTime?.dateTime.slice(0, 10);
    assert.equal(fresh.id, add.result.taskId);
    assert.equal(title(fresh), 'Order filters');
    assert.equal(due(), '2029-06-25');
    const payload = { accountId, listId, taskId: fresh.id, title: 'Order filters' };
    const edit = await run(provider + '.edit', { ...payload, newTitle: 'Call shop', due: null });
    assert.equal(edit.status, 'done', JSON.stringify(edit.error));
    assert.equal(title(fresh), 'Call shop');
    assert.equal(due(), undefined);
    assert.equal((await undo(edit)).status, 'undone');
    assert.equal(title(fresh), 'Order filters');
    assert.equal(due(), '2029-06-25');
    const pending = await offer(provider + '.delete', payload);
    assert.match(pending.summary, /cannot undo/i);
    assert.equal((await confirm(pending, { via: 'auto' })).statusCode, 400);
    assert.equal(records.length, 2);
    const deleted = await accept(pending);
    assert.equal(deleted.status, 'done');
    assert.equal(deleted.undoable, false);
    assert.equal(records.length, 1);
    assert.equal(records[0].id, task.taskId);
    const disposable = await run(provider + '.add', { accountId, listId, title: 'Undo me' });
    assert.equal((await undo(disposable)).status, 'undone');
    assert.equal((await call('GET', `/api/connected/${provider}/tasks`)).json().tasks.length, 1);
  });

  test(`${provider}: status transitions, replayed execute, version and revocation guards`, async (t) => {
    const { state, call, propose, offer, confirm, execute, run, undo, revoke } = await setup(t);
    const record = state[key][0];
    if (provider === 'microsoft') record.status = 'inProgress';
    assert.notEqual((await propose(provider + '.complete', { ...task, title: 'Not the right title' })).statusCode, 201);
    const a = await offer(provider + '.complete', task);
    const { token } = (await confirm(a)).json();
    assert.equal(state.writes.length, 0);
    for (let i = 0; i < 2; i++) {
      const result = await execute(a, token);
      assert.equal(result.json().action.status, 'done', result.body);
      assert.equal(closed(record), true);
    }
    const synced = (await call('GET', `/api/connected/${provider}/tasks`)).json();
    assert.equal(synced.tasks[0].status, 'completed');
    assert.equal(state.writes.length, 1);
    assert.equal((await undo(a)).status, 'undone');
    assert.equal(closed(record), false);
    if (provider === 'microsoft') assert.equal(record.status, 'inProgress');
    const complete = await run(provider + '.complete', task);
    assert.equal(complete.status, 'done');
    const open = await run(provider + '.reopen', task);
    assert.equal(open.status, 'done');
    assert.equal(closed(record), false);
    const edit = await run(provider + '.edit', { ...task, due: '2029-08-05' });
    assert.equal(edit.status, 'done');
    assert.equal((await undo(open)).error.code, 'undo_failed');
    const count = state.writes.length;
    revoke(provider);
    assert.equal((await undo(edit)).error.code, 'undo_failed');
    assert.equal(state.writes.length, count);
  });

  test(`${provider}: fresh account/grant required, no shared, changed or cross-list writes`, async (t) => {
    const { state, offer, propose, accept, link, revoke } = await setup(t);
    const op = provider + '.complete';
    const wrong = await propose(op, { ...task, accountId: 'd'.repeat(64) });
    assert.equal(wrong.statusCode, 409);
    assert.equal(state.calls.length, 0);
    const a = await offer(op, task);
    revoke(provider);
    assert.equal((await accept(a)).status, 'failed');
    link(provider);
    const b = await offer(op, task);
    link(provider);
    assert.equal((await accept(b)).error.code, 'account_changed');
    const edit = await offer(op, task);
    state[key][0].description = 'another app changed this';
    assert.equal((await accept(edit)).error.code, 'item_changed');
    if (provider === 'todoist') {
      state.tdTasks[0].project_id = 'TDL2';
      assert.notEqual((await propose(op, task)).statusCode, 201);
      state.tdTasks[0].project_id = 'TDL1';
      state.tdLists[0].is_shared = true;
    } else state.msLists[0].isShared = true;
    assert.equal((await propose(op, task)).statusCode, 400);
    assert.equal(state.writes.length, 0);
  });
}

test('Todoist recurring: a racing approval acts on only one occurrence; an old due day cannot advance again', async (t) => {
  const { state, offer, accept, propose } = await setup(t);
  const task = state.tdTasks[0];
  task.due = { date: '2029-08-05', is_recurring: true };
  assert.equal((await propose('todoist.complete', td)).statusCode, 409);
  const payload = { ...td, expectedDue: task.due.date };
  const approvals = await Promise.all([offer('todoist.complete', payload), offer('todoist.complete', payload)]);
  assert.match(approvals[0].summary, /occurrence/);
  const results = await Promise.all(approvals.map(accept));
  const receipt = results.find((a) => a.status === 'done');
  assert.equal(receipt?.result?.nextDue, '2029-08-06');
  assert.equal(receipt.undoable, false);
  assert.equal(state.advances, 1);
  assert.equal(task.checked, false);
  assert.equal((await propose('todoist.complete', payload)).statusCode, 409);
  assert.equal((await propose('todoist.edit', { ...td, due: null })).statusCode, 400);
  assert.equal((await propose('todoist.delete', td)).statusCode, 400);
});

test('No collateral changes to recurring Microsoft tasks, nested Todoist tasks, or timed due dates', async (t) => {
  const { state, propose } = await setup(t);
  state.msTasks[0].recurrence = { pattern: { type: 'weekly' } };
  assert.equal((await propose('microsoft.complete', ms)).statusCode, 400);
  state.tdTasks[0].due = { date: '2029-05-07T17:05:00', is_recurring: false };
  assert.equal((await propose('todoist.edit', { ...td, due: '2029-05-08' })).statusCode, 400);
  state.tdTasks.push({ ...state.tdTasks[0], id: 'TDT2', parent_id: 'TDT1' });
  for (const op of ['complete', 'delete']) assert.equal((await propose('todoist.' + op, td)).statusCode, 400);
  assert.equal(state.writes.length, 0);
});

test('Outlook: timed appointments round-trip UTC, are bound to changed records, and support Undo', async (t) => {
  const { state, undo, confirm, offer, accept } = await setup(t);
  const time = span();
  const pendingAdd = await offer('outlook.add', { ...time, accountId: accounts.microsoft, title: 'Block time' });
  assert.equal((await confirm(pendingAdd, { via: 'auto' })).statusCode, 400);
  const added = await accept(pendingAdd);
  assert.equal(added.status, 'done', JSON.stringify(added.error));
  assert.equal(state.events[1].transactionId, added.id);
  assert.equal(state.events[1].start.timeZone, 'UTC');
  assert.equal(state.events[1].attendees.length, 0);
  assert.equal(Date.parse(state.events[1].start.dateTime + 'Z'), time.start);
  assert.equal((await undo(added)).status, 'undone');
  assert.equal(state.events.length, 1);
  const first = state.events[0];
  const before = first.start;
  const pendingUpdate = await offer('outlook.update', { ...appointment, newTitle: 'Coffee', ...time });
  assert.equal((await confirm(pendingUpdate, { via: 'auto' })).statusCode, 400);
  const changed = await accept(pendingUpdate);
  assert.equal(changed.status, 'done');
  assert.equal(first.subject, 'Coffee');
  assert.equal((await undo(changed)).status, 'undone');
  assert.equal(first.subject, 'Lunch break');
  assert.deepEqual(first.start, before);
  const stale = await offer('outlook.delete', appointment);
  first.changeKey = 'newversion';
  assert.equal((await accept(stale)).status, 'failed');
  const pending = await offer('outlook.delete', appointment);
  assert.equal((await confirm(pending, { via: 'auto' })).statusCode, 400);
  assert.equal((await accept(pending)).status, 'done');
  assert.equal(state.events.length, 0);
});

test('Outlook: deny guests, Teams, recurring, all-day and others’ appointments even if changed during consent', async (t) => {
  const { state, propose, offer, accept } = await setup(t);
  const ticket = await offer('outlook.delete', appointment);
  const event = state.events[0];
  for (const override of [{ isOrganizer: false }, { attendees: [{}] }, { isOnlineMeeting: true }, { type: 'occurrence' },
    { type: 'seriesMaster' }, { isAllDay: true }, { seriesMasterId: 'id' }, { recurrence: {} }, { isCancelled: true }]) {
    state.events[0] = { ...event, ...override };
    assert.notEqual((await propose('outlook.delete', appointment)).statusCode, 201);
    assert.notEqual((await propose('outlook.update', { ...appointment, ...span() })).statusCode, 201);
  }
  assert.equal((await accept(ticket)).status, 'failed');
  assert.equal(state.writes.length, 0);
});

test('Delivery uncertainty: a 204 without a mutation, a lying success, a dropped write and 503 are never replayed or called done', async (t) => {
  const { state, run } = await setup(t);
  state.before = ({ method, path }, send, res) => {
    if (method === 'GET') return false;
    if (method === 'DELETE') send(204);
    else if (method === 'PATCH') send(200, { ...state.msTasks[0], status: 'completed' });
    else if (path === '/api/v1/tasks') res.destroy();
    else send(503);
    return true;
  };
  for (const [type, payload] of [['todoist.delete', td], ['microsoft.complete', ms],
    ['todoist.add', { accountId: td.accountId, listId: td.listId, title: 'Lost' }], ['todoist.complete', td]]) {
    const a = await run(type, payload);
    assert.equal(a.status, 'failed', type);
    assert.equal(a.error.code, 'unknown_outcome');
  }
  assert.equal(state.writes.length, 4);
});

test('Pagination stays on the original resource, caps reads and reports incomplete snapshots; redirects are refused', async (t) => {
  const { state, call, baseUrl } = await setup(t);
  state.before = ({ path, query }, send, res) => {
    if (path === '/v1.0/me/todo/lists/MSL1/tasks') {
      send(200, query.skip ? { value: [state.msTasks[0]], '@odata.nextLink': baseUrl + '/v1.0/me?skip=2' }
        : { value: [], '@odata.nextLink': baseUrl + path + '?skip=1' });
    } else if (path === '/api/v1/tasks') {
      send(200, { results: [], next_cursor: 'again' });
    } else if (path === '/v1.0/me/calendar/calendarView') {
      res.writeHead(307, { location: baseUrl + '/v1.0/me' }); res.end();
    } else return false;
    return true;
  };
  const result = (await call('GET', '/api/connected/microsoft/tasks')).json();
  assert.deepEqual(result.partialLists, [ms.listId]);
  assert.equal(result.tasks[0].id, ms.taskId);
  assert.deepEqual((await call('GET', '/api/connected/todoist/tasks')).json().partialLists, [td.listId]);
  assert.equal((await call('GET', '/api/connected/microsoft/calendar')).statusCode, 502);
  assert.equal(state.calls.filter((c) => c.path === '/api/v1/tasks').length, 4);
  assert.ok(!state.calls.some((c) => c.path === '/v1.0/me'));
});

test('Permissions changed mid-request: a fresh read cannot authorize an execution or an Undo after revocation', async (t) => {
  const { state, offer, accept, run, undo, revoke, link } = await setup(t);
  const change = await offer('microsoft.complete', ms);
  function revokeAfterFetch({ method, path }) {
    if (method === 'GET' && path.endsWith('/tasks/MST1')) revoke('microsoft');
    return false;
  }
  state.before = revokeAfterFetch;
  assert.equal((await accept(change)).status, 'failed');
  assert.equal(state.writes.length, 0);
  state.before = null;
  link('microsoft');
  const done = await run('microsoft.complete', ms);
  assert.equal(done.status, 'done');
  state.before = revokeAfterFetch;
  assert.equal((await undo(done)).error.code, 'undo_failed');
  assert.equal(state.msTasks[0].status, 'completed');
  assert.equal(state.writes.length, 1);
});

test('401 invalidates the rejected access; 429, malformed pages, and write races do not produce false success', async (t) => {
  const { state, call, run } = await setup(t);
  state.before = ({ method, path }, send) => {
    if (path === '/api/v1/projects') send(401, { message: 'upstream secret' });
    else if (path === '/v1.0/me/calendar/calendarView') send(429);
    else if (path === '/v1.0/me/todo/lists') send(200, { value: [null] });
    else {
      if (method === 'PATCH') state.msTasks[0]['@odata.etag'] = 'W/"another-client"';
      return false;
    }
    return true;
  };
  const denied = await call('GET', '/api/connected/todoist/tasks');
  assert.equal(denied.statusCode, 409);
  assert.doesNotMatch(denied.body, /upstream secret|test-token/);
  assert.equal((await call('GET', '/api/connected/todoist/status')).json().connected, false);
  assert.equal((await call('GET', '/api/connected/microsoft/calendar')).statusCode, 429);
  assert.equal((await call('GET', '/api/connected/microsoft/tasks')).statusCode, 502);
  const raced = await run('microsoft.edit', { ...ms, newTitle: 'Do not apply' });
  assert.equal(raced.error.code, 'item_changed');
  assert.equal(state.msTasks[0].title, ms.title);
});

test('Todoist does not infer completion from stale history or from an ignored close, and refuses timed recurrence', async (t) => {
  const { state, run, propose } = await setup(t);
  const record = state.tdTasks[0];
  record.due = { date: '2029-01-09T15:00:00', is_recurring: true };
  assert.equal((await propose('todoist.complete', { ...td, expectedDue: '2029-01-09' })).statusCode, 400);
  record.due = null;
  state.before = ({ path }, send) => {
    if (path.endsWith('/close')) send(204);
    else if (path.endsWith('/by_completion_date')) send(200, { items: [{ ...record, checked: true }] });
    else return false;
    return true;
  };
  assert.equal((await run('todoist.complete', td)).error.code, 'unknown_outcome');
  assert.equal((await propose('todoist.reopen', td)).statusCode, 409);
  assert.equal(state.writes.length, 1);
});

test('Microsoft To Do Undo restores the original due time zone and date, not just the display day', async (t) => {
  const { state, run, undo } = await setup(t);
  const prior = { dateTime: '2028-03-05T00:00:00.0000000', timeZone: 'Eastern Standard Time' };
  state.msTasks[0].dueDateTime = { ...prior };
  const edit = await run('microsoft.edit', { ...ms, due: '2029-06-07' });
  assert.equal(edit.status, 'done');
  assert.equal((await undo(edit)).status, 'undone');
  assert.deepEqual(state.msTasks[0].dueDateTime, prior);
});
