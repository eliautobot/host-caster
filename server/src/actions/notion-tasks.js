// A task write is bound to the exact child of a selected source. No free-form
// property names, paths or patch bodies from the agent. Recheck after the yes.
import { sha256 } from '../crypto.js';
import { HttpError } from '../errors.js';
import { checkId, notionClient } from '../integrations/notion/api.js';
import { getLink } from '../integrations/notion/store.js';
import { forgetContext } from '../integrations/notion/read.js';
import { taskEdit, taskFields, taskView } from '../integrations/notion/tasks.js';
import { canonicalJson, invalid } from './registry.js';

function permission(app, uid, p) {
  const link = getLink(app, uid);
  const source = link?.settings.read.find((r) => checkId(r.id) === checkId(p.parentId));
  if (!link?.settings.tasksOn || !source) throw new HttpError(403, 'notion_tasks_off', 'Choose this page or database and turn on Manage existing tasks in Settings, Connections, Notion');
  return { source, workspace: link.workspace.id };
}

const version = (obj, row) => sha256(canonicalJson([obj.last_edited_time ?? '', row ? obj.properties : obj.to_do, !!obj.has_children, !!(obj.in_trash || obj.archived)]));
const changed = () => invalid('taskId', 'That Notion task changed. Please check it again');

async function current(app, uid, p, trashed = false) {
  const { source, workspace } = permission(app, uid, p);
  const row = source.type === 'data_source';
  const api = notionClient(app, uid);
  const path = `/v1/${row ? 'pages' : 'blocks'}/${checkId(p.taskId)}`;
  const obj = await api.call('GET', path);
  const parentType = row ? 'data_source_id' : 'page_id';
  if (obj.parent?.type !== parentType || checkId(obj.parent[parentType]) !== checkId(source.id) ||
      checkId(obj.id) !== checkId(p.taskId) || !!(obj.in_trash || obj.archived) !== trashed || !taskFields(obj, row)?.title) throw changed();
  return { row, api, path, obj, source, workspace, stamp: version(obj, row) };
}

async function plan(target, type, p) {
  const { row, obj, api, source } = target;
  const f = taskFields(obj, row);
  if (f.title.normalize('NFC') !== p.title) throw changed();
  if (type === 'notion.delete') {
    if (!row && obj.has_children) throw invalid('taskId', 'This to-do has nested content. Delete it directly in Notion');
    return { in_trash: true };
  }
  if (type === 'notion.edit') return taskEdit(obj, row, p, invalid);
  const done = type === 'notion.complete';
  if (f.done === done) throw invalid('taskId', done ? 'Already complete in Notion' : 'Already open in Notion');
  if (!row) return { to_do: { checked: done } };
  const [name, field] = f.state;
  if (field.type === 'checkbox') return { properties: { [name]: { checkbox: done } } };
  const schema = await api.call('GET', `/v1/data_sources/${checkId(source.id)}`);
  const names = (schema.properties?.[name]?.status?.options ?? []).filter((o) =>
    (done ? /^(done|completed?|finished|closed)$/i : /^(to[ -]?do|not started|open)$/i).test(o.name));
  if (names.length !== 1) throw invalid('taskId', 'No single matching status. Choose the status directly in Notion');
  return { properties: { [name]: { status: { name: names[0].name } } } };
}

export async function prepareTask(app, uid, type, p) {
  const t = await current(app, uid, p);
  const patch = await plan(t, type, p);
  return { pageTitle: t.source.title, row: t.row, workspace: t.workspace, stamp: t.stamp, patch };
}

// Retain only the fields that were actually changed. Never restore a stale
// snapshot over someone else's subsequent edit.
function inverse(t, patch) {
  if (patch.in_trash) return { in_trash: false };
  const rich = (arr) => arr.map(({ type, text, mention, annotations }) => ({
    type, ...(text ? { text: { content: text.content } } : { mention: { type: 'date', date: mention.date } }), ...(annotations ? { annotations } : {}),
  }));
  if (!t.row) return { to_do: patch.to_do.rich_text ? { rich_text: rich(t.obj.to_do.rich_text) } : { checked: t.obj.to_do.checked } };
  const properties = Object.create(null);
  for (const key of Object.keys(patch.properties)) {
    const f = t.obj.properties[key];
    const value = f.type === 'status' ? (f.status ? { name: f.status.name } : null) : f.type === 'title' ? rich(f.title) : f[f.type];
    properties[key] = { [f.type]: value };
  }
  return { properties };
}

async function apply(app, uid, t, p, patch, expected) {
  const now = permission(app, uid, p);
  if (now.workspace !== t.workspace || now.source.type !== t.source.type) throw changed();
  // A dropped response is not proof of failure. Never repeat a write on an uncertain outcome.
  try {
    const result = await t.api.call('PATCH', t.path, patch);
    const actual = taskView(result, t.row);
    if (result.id === t.obj.id && (patch.in_trash ? result.in_trash === true :
      actual && actual.title === expected.title && actual.done === expected.done && actual.due === expected.due)) return result;
  } catch (err) {
    if (err.code === 'notion_not_shared' || err.statusCode === 403) throw invalid('taskId', 'Check page access and Update content permission in Notion');
  } finally {
    forgetContext(uid);
  }
  throw new HttpError(502, 'unknown_outcome', 'Notion did not confirm this change. Check Notion before trying again');
}

export async function runTask(app, uid, { payload: p, type, context: c }) {
  try {
    const t = await current(app, uid, p);
    if (t.stamp !== c.stamp || t.workspace !== c.workspace || t.row !== c.row || canonicalJson(await plan(t, type, p)) !== canonicalJson(c.patch)) throw changed();
    const before = taskView(t.obj, t.row);
    const reverse = inverse(t, c.patch);
    const expected = { ...before, title: p.newTitle ?? before.title, due: p.due === undefined ? before.due : p.due ?? undefined,
      done: type === 'notion.complete' || (type !== 'notion.reopen' && before.done) };
    const result = await apply(app, uid, t, p, c.patch, expected);
    return { ok: true, attempts: 1, result: { pageTitle: c.pageTitle, parentId: p.parentId, taskId: p.taskId },
      undo: { task: p, workspace: c.workspace, stamp: version(result, t.row), patch: reverse, before } };
  } catch (err) {
    return { ok: false, attempts: 1, code: err.code ?? 'upstream_error', message: err instanceof HttpError ? err.message : 'Could not verify that Notion task' };
  }
}

export async function undoTask(app, uid, undo) {
  try {
    const t = await current(app, uid, undo.task, undo.patch.in_trash === false);
    if (t.workspace !== undo.workspace || t.stamp !== undo.stamp) throw changed();
    await apply(app, uid, t, undo.task, undo.patch, undo.before);
    return { ok: true };
  } catch (err) {
    return { ok: false, code: 'undo_failed', message: err instanceof HttpError ? err.message : 'Check this task in Notion' };
  }
}
