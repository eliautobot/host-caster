// Transaction boundary for Microsoft To Do, Todoist and Outlook. The listener
// approves a particular version of an item in a particular account. The model
// supplies neither a provider request body nor a URL. A provider acknowledgement
// alone is not proof: check IDs and requested fields on the resulting record.
import { sha256 } from '../crypto.js';
import { HttpError } from '../errors.js';
import {
  eventFields, eventPath, eventView, listPath, listView, providerClient, recentTodoist, taskPath, taskView, unknown, validId,
} from '../integrations/connected/providers.js';
import { canonicalJson, invalid } from './registry.js';

const changed = () => new HttpError(409, 'item_changed', 'That item changed. Check it before trying again.');
const message = (err) => err instanceof HttpError ? err.message : 'The service could not confirm this change. Check the original.';
const version = (row) => sha256(canonicalJson(row));
const graphTime = (ms) => ({ dateTime: new Date(ms).toISOString().slice(0, -1), timeZone: 'UTC' });
const eventUrl = (api, id) => `${eventPath(api, id)}?$select=${eventFields}`;
const has = (obj, key) => Object.hasOwn(obj, key);

async function readTask(api, p, history) {
  if (!api.todoist || !history) return api.call(taskPath(api, p.listId, p.taskId));
  // Do not mistake a stale historical completion for the current state of a
  // task that was subsequently reopened in another client.
  try {
    const current = await api.call(taskPath(api, p.listId, p.taskId));
    if (current?.checked !== true || current.id !== p.taskId || current.project_id !== p.listId) throw changed();
  } catch (err) {
    if (err.code !== 'not_found') throw err;
  }
  const page = await recentTodoist(api, p.listId);
  const hits = page.rows.filter((x) => x.id === p.taskId && x.project_id === p.listId);
  return hits.length === 1 ? hits[0] : undefined;
}

async function forCalendar(api, op, p, tz) {
  const context = { accountId: api.accountId, grantId: api.grantId };
  if (p.start !== undefined && p.start < Date.now() - 2 * 60_000) throw invalid('start', 'That start time has already passed.');
  if (op === 'add') return { context };
  const row = await api.call(eventUrl(api, p.eventId));
  const view = eventView(row);
  if (!view || view.id !== p.eventId || view.title !== p.title) throw changed();
  if (!view.editable || view.start <= Date.now()) {
    throw invalid('eventId', 'Only your upcoming timed Outlook appointments without guests, recurrence or online meetings can be changed here.');
  }
  return { context: { ...context, start: view.start, end: view.end, tz: tz ?? p.timeZone ?? 'UTC', stamp: version(row) }, row, view };
}

async function forTask(api, op, p) {
  const list = listView(api, await api.call(listPath(api, p.listId)));
  if (!list || list.id !== p.listId) throw invalid('listId', 'That task list is no longer available.');
  if (!list.editable) throw invalid('listId', 'Choose a private task list that you own, not a shared or read-only list.');
  const context = { accountId: api.accountId, grantId: api.grantId, listTitle: list.title };
  if (op === 'add') return { context };
  const history = op === 'reopen' && api.todoist;
  const row = await readTask(api, p, history);
  const view = taskView(api, row, p.listId, history);
  if (!view || view.id !== p.taskId || view.title !== p.title) throw changed();
  const done = view.status === 'completed';
  if ((op === 'complete' && done) || (op === 'reopen' && !done)) throw changed();
  if (api.todoist && done && op !== 'reopen') throw invalid('taskId', 'Reopen the completed task in Todoist first.');
  if (p.due !== undefined && !view.canDate) throw invalid('due', 'Edit timed or recurring dates in the original service to keep the schedule.');
  if (view.recurring && op !== 'edit') {
    if (!api.todoist || op !== 'complete') throw invalid('taskId', 'Manage the recurring series directly in its app.');
    // Bind the approval to one occurrence; an older mirror cannot advance the next one.
    if (!view.due || p.expectedDue !== view.due) throw changed();
    if (row.due.date !== view.due) throw invalid('taskId', 'Complete timed recurrences in Todoist so the correct occurrence is used.');
    context.recurring = true;
  } else if (p.expectedDue !== undefined) throw changed();
  if (api.todoist && (op === 'complete' || op === 'delete')) {
    const children = await api.call(`/tasks?${new URLSearchParams({ parent_id: view.id, limit: '1' })}`);
    if (!Array.isArray(children.results) || children.results.length || children.next_cursor) throw invalid('taskId', 'Manage this task in Todoist to avoid changing its subtasks.');
  }
  // Todoist reopens ancestor tasks or sections too. Refuse ambiguous side effects.
  if (history && (row.parent_id || row.section_id)) throw invalid('taskId', 'Reopen this task in Todoist to review its parent or section.');
  return { context: { ...context, stamp: version(row) }, row, view };
}

async function inspect(app, uid, type, p, { tz, grantId } = {}) {
  const [service, op] = type.split('.');
  const api = await providerClient(app, uid, service, true, { accountId: p.accountId, grantId });
  const target = service === 'outlook' ? await forCalendar(api, op, p, tz) : await forTask(api, op, p);
  return { api, service, op, ...target };
}

export async function prepareConnected(app, uid, type, payload, opts) {
  return (await inspect(app, uid, type, payload, opts)).context;
}

function outlookFields(p, add) {
  return {
    ...(add || p.newTitle ? { subject: add ? p.title : p.newTitle } : {}),
    ...(p.start !== undefined ? { start: graphTime(p.start), end: graphTime(p.end) } : {}),
  };
}

function taskFields(api, op, p, { restoreStatus, restoreDue }) {
  if (op === 'complete' || op === 'reopen') return { status: restoreStatus ?? (op === 'complete' ? 'completed' : 'notStarted') };
  const title = op === 'add' ? p.title : p.newTitle;
  const patch = title ? { [api.todoist ? 'content' : 'title']: title } : {};
  if (api.todoist) {
    if (op === 'add') patch.project_id = p.listId;
    // Todoist v1 treats due_date:null as an omitted field; use its supported
    // explicit removal phrase and pin its language independently of the user.
    if (p.due === null) Object.assign(patch, { due_string: 'no date', due_lang: 'en' });
    else if (p.due !== undefined) patch.due_date = p.due;
  } else if (p.due !== undefined) {
    patch.dueDateTime = p.due === null ? null : restoreDue ?? graphTime(Date.parse(`${p.due}T00:00:00Z`));
  }
  return patch;
}

// Todoist's Sync API deduplicates command UUIDs, unlike the REST close
// endpoint. Two racing requests for the same occurrence use the SAME key,
// including across servers. No client-supplied UUID and no second write.
async function advance(api, p, row) {
  const key = sha256(canonicalJson(['host-caster:item_close', api.accountId, p.taskId, row.due.date]));
  const uuid = `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
  const command = { type: 'item_close', uuid, args: { id: p.taskId } };
  const result = await api.call('/sync', { method: 'POST', body: new URLSearchParams({ commands: JSON.stringify([command]) }) });
  if (result?.sync_status?.[uuid] !== 'ok') throw unknown();
}

async function remove(api, path, row) {
  const result = await api.call(path, { method: 'DELETE', etag: row['@odata.etag'] });
  if (result !== null) throw unknown();
  try {
    await api.call(path);
  } catch (err) {
    if (err.code === 'not_found') return;
  }
  throw unknown();
}

async function verifyTask(target, p, raw, restoreStatus) {
  const { api, op, view, context } = target;
  const id = op === 'add' ? raw?.id : p.taskId;
  if (!validId(api.provider, id) || (raw && raw.id !== id)) throw unknown();
  const done = op === 'complete' ? !context.recurring : op === 'reopen' ? false : view?.status === 'completed';
  // Only get a receipt from completed history when the action actually
  // moved the item there. Recurring closes stay in the active collection.
  const row = await readTask(api, { ...p, taskId: id }, done);
  const after = taskView(api, row, p.listId, done);
  if (!after || after.id !== id || after.title !== (p.newTitle ?? p.title) || (after.status === 'completed') !== done) throw unknown();
  if (restoreStatus && row.status !== restoreStatus) throw unknown();
  if (context.recurring) {
    if (!after.recurring || !after.due || after.due <= view.due) throw unknown();
  } else if ((after.due ?? null) !== (has(p, 'due') ? p.due : view?.due ?? null)) throw unknown();
  return { after, row };
}

// Inverses restore only the fields changed by this action. Never fabricate
// deleted tasks or events, and never undo a recurring occurrence by deleting
// or rescheduling the future series.
function inverse(target, p, after, row) {
  const { op, api, service, view, context } = target;
  if (context.recurring || (api.todoist && op === 'complete' && (row.parent_id || row.section_id))) return;
  const cal = service === 'outlook';
  const rev = { accountId: api.accountId, title: after.title, ...(cal ? { eventId: after.id } : { listId: p.listId, taskId: after.id }) };
  const reverse = { add: 'delete', complete: 'reopen', reopen: 'complete', edit: 'edit', update: 'update' }[op];
  if (p.newTitle) rev.newTitle = view.title;
  if (op === 'edit' && has(p, 'due')) rev.due = view.due ?? null;
  if (op === 'update' && p.start !== undefined) Object.assign(rev, { start: view.start, end: view.end, timeZone: 'UTC' });
  return {
    grantId: api.grantId, stamp: version(row), listTitle: context.listTitle,
    type: `${service}.${reverse}`, payload: rev,
    ...(!api.todoist && op === 'complete' ? { restoreStatus: target.row.status } : {}),
    ...(!api.todoist && op === 'edit' && has(p, 'due') && target.row.dueDateTime ? { restoreDue: target.row.dueDateTime } : {}),
  };
}

async function apply(target, p, { id, undo, restoreStatus, restoreDue } = {}) {
  const { op, service, api, row, context, view } = target;
  const etag = row?.['@odata.etag'];
  const cal = service === 'outlook';
  const path = cal ? eventPath(api, p.eventId) : taskPath(api, p.listId, p.taskId);
  if (op === 'delete') {
    await remove(api, path, row);
    return { result: cal ? { eventId: p.eventId } : { listId: p.listId, taskId: p.taskId } };
  }

  let raw;
  if (cal) {
    const body = outlookFields(p, op === 'add');
    if (op === 'add') body.transactionId = id;
    raw = await api.call(path, { method: op === 'add' ? 'POST' : 'PATCH', body, etag });
  } else if (api.todoist && (op === 'complete' || op === 'reopen')) {
    if (context.recurring) await advance(api, p, row);
    else if (await api.call(`${path}/${op === 'complete' ? 'close' : 'reopen'}`, { method: 'POST' }) !== null) throw unknown();
  } else {
    const body = taskFields(api, op, p, { restoreStatus, restoreDue });
    raw = await api.call(path, { method: api.todoist || op === 'add' ? 'POST' : 'PATCH', body, etag });
  }

  try {
    let after, record, result;
    if (cal) {
      const eventId = op === 'add' ? raw?.id : p.eventId;
      if (!validId(api.provider, eventId) || (raw && raw.id !== eventId)) throw unknown();
      record = await api.call(eventUrl(api, eventId));
      after = eventView(record);
      if (!after?.editable || after.id !== eventId || after.title !== (p.newTitle ?? p.title)
        || after.start !== (p.start ?? view?.start) || after.end !== (p.end ?? view?.end)) throw unknown();
      result = { eventId };
    } else {
      ({ after, row: record } = await verifyTask(target, p, raw, restoreStatus));
      result = { listId: p.listId, taskId: after.id, ...(context.recurring ? { recurring: true, nextDue: after.due } : {}) };
    }
    return { result, ...(!undo ? { undo: inverse(target, p, after, record) } : {}) };
  } catch {
    // A dropped or inconsistent follow-up read is not proof of failure.
    throw unknown();
  }
}

export async function runConnected(app, uid, { id, type, payload, context }) {
  try {
    const target = await inspect(app, uid, type, payload, context);
    if (canonicalJson(target.context) !== canonicalJson(context)) throw changed();
    return { ok: true, attempts: 1, ...await apply(target, payload, { id }) };
  } catch (err) {
    return { ok: false, attempts: 1, code: err instanceof HttpError ? err.code : 'upstream_error', message: message(err) };
  }
}

export async function undoConnected(app, uid, type, undo) {
  try {
    if (undo.type.split('.')[0] !== type.split('.')[0]) throw changed();
    const target = await inspect(app, uid, undo.type, undo.payload, undo);
    if (target.context.stamp !== undo.stamp || target.context.listTitle !== undo.listTitle) throw changed();
    await apply(target, undo.payload, { undo: true, restoreStatus: undo.restoreStatus, restoreDue: undo.restoreDue });
    return { ok: true };
  } catch (err) {
    return { ok: false, code: 'undo_failed', message: message(err) };
  }
}
