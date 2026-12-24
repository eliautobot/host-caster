// Fixed, account-bound Graph v1.0 / Todoist v1 routes. Only IDs from service records
// go into paths. A continuation can never change the resource or receive a bearer
// token at another origin. An incomplete read must not be interpreted as a deletion.
import { HttpError } from '../../errors.js';
import { providerFetch } from '../../net/http.js';
import { access, invalidateAccess } from './auth.js';

const DAY = 86_400_000;
const MAX_PAGES = 4;
const LIST_LIMIT = 20;
const MAX_RESPONSE = 4 * 1024 * 1024;
const GRAPH_ID = /^[A-Za-z0-9_+\/-]{1,1024}={0,2}$/;
const TODOIST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const malformed = () => new HttpError(502, 'upstream_error', 'The service returned incomplete data. Refresh and try again.');
export const unknown = () => new HttpError(502, 'unknown_outcome', 'The service did not confirm this change. Check the original before trying again.');
const accountChanged = () => new HttpError(409, 'account_changed', 'The connected account or permissions changed. Refresh before trying again.');

export function validId(provider, id) {
  return typeof id === 'string' && (provider === 'todoist' ? TODOIST_ID : GRAPH_ID).test(id);
}

function segment(api, id) {
  if (!validId(api.provider, id)) throw new HttpError(400, 'invalid_action', 'Invalid record ID.');
  return encodeURIComponent(id);
}

export const listPath = (api, id) => (api.todoist ? '/projects' : '/me/todo/lists') + (id ? `/${segment(api, id)}` : '');
export const taskPath = (api, listId, taskId) =>
  (api.todoist ? '/tasks' : `${listPath(api, listId)}/tasks`) + (taskId ? `/${segment(api, taskId)}` : '');
export const eventPath = (api, id) => '/me/calendar/events' + (id ? `/${segment(api, id)}` : '');

async function parse(res) {
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_RESPONSE) throw malformed();
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw malformed();
  return body;
}

// Re-check the grant before each operation, including every write and Undo.
// Never retry a mutation: on a lost response the user must inspect the source.
export async function providerClient(app, uid, service, write = false, expected = {}) {
  const provider = service === 'outlook' ? 'microsoft' : service;
  const capability = service === 'outlook' ? 'calendar' : 'tasks';
  const { accountId, grantId, baseUrl } = await access(app, uid, provider, capability, write);
  if (!accountId || !grantId || (expected.accountId && expected.accountId !== accountId) || (expected.grantId && expected.grantId !== grantId)) throw accountChanged();
  const deadline = Date.now() + (write ? 25_000 : 15_000);

  async function check() {
    const current = await access(app, uid, provider, capability, write);
    if (accountId !== current.accountId || grantId !== current.grantId || baseUrl !== current.baseUrl) throw accountChanged();
    return current.token;
  }

  async function call(path, { method = 'GET', body, etag } = {}) {
    const mutating = method !== 'GET';
    if (mutating && !write) throw new HttpError(403, 'not_allowed', 'This is a read-only request.');
    const token = await check();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new HttpError(504, 'upstream_timeout', 'The service took too long to answer.');
    const form = body instanceof URLSearchParams;
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(service === 'outlook' ? { prefer: 'outlook.timezone="UTC"' } : {}),
      ...(body ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
      ...(etag && provider === 'microsoft' ? { 'if-match': etag } : {}),
    };
    const res = await providerFetch(`${baseUrl}${path}`, {
      method, headers, redirect: 'manual',
      ...(body ? { body: form ? body.toString() : JSON.stringify(body) } : {}),
    }, Math.min(remaining, 10_000)).catch((err) => { throw mutating ? unknown() : err; });
    if (res.status === 204 && mutating) return null;
    if (res.status === 200 || (mutating && res.status === 201)) {
      return parse(res).catch(() => { throw mutating ? unknown() : malformed(); });
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401) {
      await invalidateAccess(app, uid, provider, token);
      throw new HttpError(409, 'expired_access', 'This connection expired. Refresh it or reconnect in Settings.');
    }
    if (res.status === 403) throw new HttpError(403, 'access_denied', 'The service declined access. Check permissions in Connections.');
    if (res.status === 404) throw new HttpError(404, 'not_found', 'That item is no longer available in this account.');
    if (res.status === 409 || res.status === 412) throw new HttpError(409, 'item_changed', 'That item changed. Check it before trying again.');
    if (res.status === 429) throw new HttpError(429, 'upstream_rate_limited', 'The service is busy. Try again later.');
    if (res.status === 400 || res.status === 422) throw new HttpError(400, 'upstream_refused', 'The service refused this request.');
    throw mutating ? unknown() : malformed();
  }

  return { provider, todoist: provider === 'todoist', baseUrl, accountId, grantId, call, check };
}

// Keep Graph's opaque continuation query, but only for the same resource. If
// Graph varies the path or the number of pages hits the cap, mark it partial.
export async function pages(api, path, params, field = api.todoist ? 'results' : 'value', maxPages = MAX_PAGES) {
  const rows = [];
  let query = new URLSearchParams(params).toString();
  for (let i = 0; i < maxPages; i++) {
    const page = await api.call(`${path}?${query}`);
    if (!Array.isArray(page[field]) || page[field].some((r) => !r || typeof r !== 'object' || Array.isArray(r))) throw malformed();
    rows.push(...page[field]);
    const next = api.todoist ? page.next_cursor : page['@odata.nextLink'];
    if (next == null || next === '') return { rows, partial: false };
    if (typeof next !== 'string' || next.length > 8192) throw malformed();
    if (api.todoist) {
      query = new URLSearchParams({ ...params, cursor: next }).toString();
    } else {
      const target = URL.parse(next);
      const original = new URL(`${api.baseUrl}${path}`);
      if (!target || target.origin !== original.origin || target.pathname !== original.pathname || !target.search) break;
      query = target.search.slice(1);
    }
  }
  return { rows, partial: true };
}

function nameOf(title) {
  return typeof title === 'string' ? title.normalize('NFC').trim() : '';
}

export function listView(api, row) {
  if (!validId(api.provider, row?.id) || row.is_deleted || row.is_archived) return;
  const title = nameOf(api.todoist ? row.name : row.displayName).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
  if (!title) return;
  const editable = api.todoist
    ? row.is_shared === false && !row.is_frozen && !row.workspace_id && row.role !== 'READ_ONLY'
    : row.isOwner === true && row.isShared === false && ['none', 'defaultList'].includes(row.wellknownListName);
  return { id: row.id, title, default: api.todoist ? Boolean(row.inbox_project) : row.wellknownListName === 'defaultList', editable };
}

// Todoist's single-task endpoint is for active tasks. Reopening needs a
// positive match in recent history, not a guess based on a missing task.
export function recentTodoist(api, projectId) {
  // The service treats "until" as exclusive. Include the entire second of
  // the just-acknowledged close, even if timestamps are second-precision.
  const now = Date.now();
  const until = (Math.floor(now / 1000) + 1) * 1000;
  return pages(api, '/tasks/completed/by_completion_date', {
    ...(projectId ? { project_id: projectId } : {}),
    since: new Date(now - 7 * DAY).toISOString(), until: new Date(until).toISOString(), limit: '200',
  }, 'items');
}

const STATES = ['notStarted', 'inProgress', 'completed', 'waitingOnOthers', 'deferred'];

export function taskView(api, row, listId, history = false) {
  if (!validId(api.provider, row?.id) || row.is_deleted) return;
  const title = nameOf(api.todoist ? row.content : row.title);
  if (!title || (api.todoist ? row.project_id !== listId : !STATES.includes(row.status))) return;
  if (api.todoist && !history && typeof row.checked !== 'boolean') return;
  const completed = api.todoist ? history || row.checked : row.status === 'completed';
  const due = api.todoist ? row.due?.date : row.dueDateTime?.dateTime;
  if (due != null && (typeof due !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(due))) return;
  const recurring = Boolean(api.todoist ? row.due?.is_recurring : row.recurrence);
  const canDate = !recurring && (!due || /^\d{4}-\d\d-\d\d$/.test(due) || (!api.todoist && /T00:00:00(?:\.0+)?Z?$/.test(due)));
  return { id: row.id, listId, title, status: completed ? 'completed' : 'needsAction',
    ...(typeof due === 'string' ? { due: due.slice(0, 10) } : {}), ...(recurring ? { recurring } : {}), canDate };
}

export async function readTasks(app, uid, provider) {
  const api = await providerClient(app, uid, provider);
  const projectPage = await pages(api, listPath(api), api.todoist ? { limit: '200' } : { $top: '100' });
  const lists = projectPage.rows.map((r) => listView(api, r)).filter(Boolean)
    .sort((a, b) => Number(b.default) - Number(a.default)).slice(0, LIST_LIMIT);
  const partialLists = new Set();
  const tasks = [];
  const ids = new Set(lists.map((l) => l.id));
  const seen = new Set();
  function record(row, listId, history) {
    if (!validId(api.provider, listId)) throw malformed();
    if (!ids.has(listId)) return;
    const task = taskView(api, row, listId, history);
    if (!task) { partialLists.add(listId); return; }
    const key = `${listId}:${task.id}`;
    if (seen.has(key)) { partialLists.add(listId); return; }
    seen.add(key);
    tasks.push(task);
  }
  if (api.todoist) {
    const active = await pages(api, '/tasks', { limit: '200' });
    const history = await recentTodoist(api);
    if (active.partial || history.partial) for (const id of ids) partialLists.add(id);
    for (const r of active.rows) record(r, r.project_id, false);
    for (const r of history.rows) record(r, r.project_id, true);
  } else {
    // Graph groups tasks by list. Limit active requests and response sizes.
    const todo = [...lists];
    const worker = async () => {
      while (todo.length) {
        const { id } = todo.shift();
        // Personal Microsoft To Do lists reject $select. Project the bounded
        // response locally with taskView; never expose task bodies to clients.
        const page = await pages(api, taskPath(api, id), { $top: '100' });
        if (page.partial) partialLists.add(id);
        for (const r of page.rows) record(r, id, false);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, lists.length) }, worker));
  }
  await api.check();
  return { accountId: api.accountId, lists, tasks, partialLists: [...partialLists], partial: partialLists.size > 0 || projectPage.partial || projectPage.rows.length > lists.length };
}

export const eventFields = 'id,subject,start,end,isAllDay,location,isOrganizer,attendees,isCancelled,type,seriesMasterId,recurrence,isOnlineMeeting,changeKey';
const utc = (field) => {
  if (!field || typeof field.dateTime !== 'string' || field.timeZone !== 'UTC') return NaN;
  return Date.parse(field.dateTime.endsWith('Z') ? field.dateTime : `${field.dateTime}Z`);
};

export function eventView(row) {
  if (!validId('microsoft', row?.id) || row.isCancelled) return;
  const start = utc(row.start);
  const end = utc(row.end);
  if (!(start < end)) return;
  const title = nameOf(row.subject);
  const location = nameOf(row.location?.displayName);
  const editable = Boolean(title && row.changeKey && row.isOrganizer === true && row.isAllDay === false && row.type === 'singleInstance' &&
    !row.recurrence && !row.seriesMasterId && row.isOnlineMeeting === false && Array.isArray(row.attendees) && row.attendees.length === 0);
  return { id: row.id, title: title || 'Busy', start, end, allDay: !!row.isAllDay, editable, ...(location ? { location } : {}) };
}

export async function readCalendar(app, uid) {
  const api = await providerClient(app, uid, 'outlook');
  const now = Date.now();
  const { rows, partial } = await pages(api, '/me/calendar/calendarView', {
    startDateTime: new Date(now).toISOString(), endDateTime: new Date(now + 14 * DAY).toISOString(),
    $select: eventFields, $top: '100',
  });
  const events = rows.map(eventView).filter(Boolean).sort((a, b) => a.start - b.start);
  for (const event of events) if (event.start <= now) event.editable = false;
  await api.check();
  return { accountId: api.accountId, events, partial: partial || rows.filter((r) => !r.isCancelled).length !== events.length };
}
