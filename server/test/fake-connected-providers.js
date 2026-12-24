// Disposable, loopback-only Graph and Todoist HTTP fixtures. Tests inspect
// the underlying records, not just the replies shown in the Host-Caster UI.
import { createServer } from 'node:http';

const iso = () => new Date().toISOString();
const utc = (ms) => ({ dateTime: new Date(ms).toISOString().slice(0, -1), timeZone: 'UTC' });
export async function startConnectedProviders({ token } = {}) {
  let seq = 0;
  const next = () => String(++seq);
  const graphRecord = (id, fields) => ({ id, '@odata.etag': `W/"${next()}"`, ...fields });
  const event = (id, fields) => graphRecord(id, {
    isOrganizer: true, isAllDay: false, attendees: [], type: 'singleInstance', isOnlineMeeting: false,
    isCancelled: false, recurrence: null, changeKey: next(), ...fields,
  });
  const tomorrow = Date.now() + 86_400_000;
  const state = {
    calls: [], writes: [], commandIds: new Set(), advances: 0,
    msLists: [{ id: 'MSL1', displayName: 'Tasks', wellknownListName: 'defaultList', isShared: false, isOwner: true }],
    tdLists: [{ id: 'TDL1', name: 'Inbox', inbox_project: true, is_shared: false, role: 'READ_WRITE' }],
    msTasks: [graphRecord('MST1', { listId: 'MSL1', title: 'Prepare report', status: 'notStarted', recurrence: null })],
    tdTasks: [{ id: 'TDT1', project_id: 'TDL1', content: 'Order coffee', checked: false, updated_at: iso(), due: null }],
    events: [event('MSE1', { subject: 'Lunch break', start: utc(tomorrow), end: utc(tomorrow + 3_600_000), location: { displayName: 'Central Park' } })],
  };
  const server = createServer(async (req, res) => {
    const send = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(value === undefined ? '' : JSON.stringify(value));
    };
    const missing = () => send(404, { error: 'not found' });
    const method = req.method;
    const { pathname: path, searchParams: q } = new URL(req.url, 'http://localhost');
    if (!req.headers.authorization?.startsWith('Bearer ') || (token && req.headers.authorization !== `Bearer ${token}`)) return send(401);
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const raw = Buffer.concat(buffers).toString('utf8');
    const body = path === '/api/v1/sync' ? JSON.parse(new URLSearchParams(raw).get('commands')) : JSON.parse(raw || '{}');
    const call = { path, query: Object.fromEntries(q), method, body, etag: req.headers['if-match'] };
    state.calls.push(call);
    if (method !== 'GET') state.writes.push(call);
    if (state.before && await state.before(call, send, res)) return;
    if (path === '/v1.0/me' || path === '/api/v1/user') return send(200, { id: 'fixture-user' });
    if (path === '/v1.0/me/todo/lists') return send(200, { value: state.msLists });
    if (path === '/api/v1/projects') return send(200, { results: state.tdLists, next_cursor: null });
    const list = /^\/(v1\.0\/me\/todo\/lists|api\/v1\/projects)\/([^/]+)$/.exec(path);
    if (list) {
      const rows = path.startsWith('/v1.0/') ? state.msLists : state.tdLists;
      const found = rows.find((r) => r.id === decodeURIComponent(list[2]));
      return found ? send(200, found) : missing();
    }
    if (path === '/v1.0/me/calendar/calendarView') return send(200, { value: state.events });
    const tasks = /^\/v1\.0\/me\/todo\/lists\/([^/]+)\/tasks(?:\/([^/]+))?$/.exec(path);
    const events = /^\/v1\.0\/me\/calendar\/events(?:\/([^/]+))?$/.exec(path);
    if (tasks || events) {
      const listId = tasks && decodeURIComponent(tasks[1]);
      const id = decodeURIComponent(tasks?.[2] || events?.[1] || '');
      const rows = tasks ? state.msTasks : state.events;
      if (!id) {
        if (method === 'GET' && tasks) {
          if (q.has('$select')) return send(400, { error: { code: 'invalidRequest' } });
          return send(200, { value: rows.filter((r) => r.listId === listId) });
        }
        if (method !== 'POST') return missing();
        const record = tasks ? graphRecord('MST' + next(), { listId, status: 'notStarted', ...body }) : event('MSE' + next(), body);
        rows.push(record);
        return send(201, record);
      }
      const found = rows.find((r) => r.id === id && (!tasks || r.listId === listId));
      if (!found) return missing();
      if (method === 'GET') return send(200, found);
      if (found['@odata.etag'] && call.etag !== found['@odata.etag']) return send(412);
      if (method === 'PATCH') {
        Object.assign(found, body, { '@odata.etag': `W/"${next()}"` }, events && { changeKey: next() });
        return send(200, found);
      }
      if (method === 'DELETE') {
        rows.splice(rows.indexOf(found), 1);
        return send(204);
      }
    }
    const items = state.tdTasks;
    if (path === '/api/v1/tasks/completed/by_completion_date') {
      const filtered = items.filter((r) => r.checked && (!q.has('project_id') || r.project_id === q.get('project_id')));
      return send(200, { items: filtered, next_cursor: null });
    }
    if (path === '/api/v1/tasks' && method === 'GET') {
      const filtered = items.filter((r) => !r.checked && (!q.has('parent_id') || r.parent_id === q.get('parent_id')));
      return send(200, { results: filtered, next_cursor: null });
    }
    if (path === '/api/v1/sync' && method === 'POST') {
      const [{ type, uuid, args }] = body;
      if (type !== 'item_close') return send(400);
      const task = items.find((r) => r.id === args.id && r.due?.is_recurring);
      if (!task) return missing();
      if (!state.commandIds.has(uuid)) {
        state.commandIds.add(uuid);
        state.advances++;
        task.due.date = new Date(Date.parse(task.due.date) + 86_400_000).toISOString().slice(0, 10);
      }
      return send(200, { sync_status: { [uuid]: 'ok' } });
    }
    const td = /^\/api\/v1\/tasks(?:\/([^/]+))?(?:\/(close|reopen))?$/.exec(path);
    if (td) {
      const row = items.find((r) => r.id === td[1]);
      if (td[1] && (!row || (row.checked && td[2] !== 'reopen'))) return missing();
      if (method === 'GET') return send(200, row);
      if (method === 'DELETE') {
        items.splice(items.indexOf(row), 1);
        return send(204);
      }
      if (method === 'POST') {
        if (td[2]) {
          row.checked = td[2] === 'close';
          row.completed_at = row.checked ? iso() : null;
          row.updated_at = iso();
          return send(204);
        }
        const task = row ?? { id: 'TDT' + next(), project_id: body.project_id, checked: false };
        if (!row) items.push(task);
        if (body.content) task.content = body.content;
        if (body.due_string === 'no date' && body.due_lang === 'en') task.due = null;
        if (body.due_date) task.due = { date: body.due_date, is_recurring: false };
        task.updated_at = iso();
        return send(200, task);
      }
    }
    return missing();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`, state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
