// Agent-facing tools. Identity fields are resolved from an authenticated read, not copied
// from the model. The server independently validates identity, ownership and version.
import { calendarChoice, taskChoice } from '../../../actions/serviceChoice';
import type { TaskProvider } from '../../../types';
import { connected, PROVIDERS, SERVICES, type TaskSnapshot } from '../../../api/connected';
import { cleanTitle } from '../../../actions/title';
import { taskPolicy, type TaskOp } from '../../../actions/taskPolicy';
import { caution } from '../../../tracker/safety';
import { dueOrRemind, whenCtx } from '../when';
import type { RunInfo, AgentTool, ToolRun } from '../types';
import { pick } from './gtasks';
import { needConnected, str, mentioned, grounded, askedNotOrdered, NOT_GROUNDED, NOT_NAMED, ASKED_NOT_ORDERED } from './needs';
import { offer, ambiguousTask, sameTimeOnDay, timeOf } from './outside';

const text = (description: string) => ({ type: 'string', description });
const params = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const fail = (error: string): ToolRun => ({ ok: false, content: { error }, what: error.slice(0, 60) });

const verbs = { add: 'Add', complete: 'Complete', reopen: 'Reopen', edit: 'Rename or reschedule', delete: 'Delete' };
function resolveList(lists: TaskSnapshot['lists'], ref: string) {
  if (!ref) {
    const defaults = lists.filter((l) => l.default);
    return defaults.length === 1 ? defaults[0] : lists.length === 1 ? lists[0] : undefined;
  }
  const found = lists.filter((l) => l.id === ref || l.title.toLowerCase() === ref.toLowerCase());
  return found.length === 1 ? found[0] : undefined;
}

export async function connectedTask(p: TaskProvider, op: TaskOp | 'add', args: Record<string, unknown>, run: RunInfo) {
  const type = `${p}.${op}` as const;
  const access = needConnected(run.env, p, true);
  const policy = taskPolicy(type, run.env.connections);
  if (!access.ok || policy === 'off') return fail(!access.ok ? access.fix : `Turn on ${SERVICES[p]} changes in What your hosts can do`);
  if (askedNotOrdered(run, str(args.title))) return fail(ASKED_NOT_ORDERED);
  const choice = taskChoice(run.said, op === 'add' ? run.env.connections.defaults : undefined);
  if (choice && choice !== p) return fail('The listener chose a different task service. Nothing changed.');
  const snap = await connected.tasks(p);
  const listRef = str(args.list, 1026);
  let list = resolveList(snap.lists, listRef);
  if (listRef && !list) return fail('No unique list matches. Ask for the exact list.');
  const payload: Record<string, unknown> = { accountId: snap.accountId };
  let careful = !!snap.partial || snap.partialLists.length > 0 || !taskChoice(run.said);
  if (op !== 'add') {
    const candidates = snap.tasks.filter((t) => (t.status === 'completed') === (op === 'reopen') && (!listRef || t.listId === list?.id));
    const f = pick(str(args.task, 1026), candidates, (t) => t.id, (t) => t.title);
    if (!('one' in f)) return fail('Ask which task and list. Nothing changed.');
    const t = f.one;
    if (!mentioned(t.title, run.heard)) return fail(NOT_NAMED);
    list = snap.lists.find((l) => l.id === t.listId);
    const peers = snap.tasks.filter((x) => x !== t && x.status === t.status)
      .map((x) => ({ title: x.title, page: snap.lists.find((l) => l.id === x.listId)?.title ?? '' }));
    if (ambiguousTask(t.title, list?.title ?? '', peers, run)) return fail('More than one task fits. Ask which task and list.');
    careful ||= !!caution(t.title).careful || !!t.recurring;
    Object.assign(payload, { taskId: t.id, title: t.title });
    if (p === 'todoist' && op === 'complete' && t.recurring) payload.expectedDue = t.due;
  }
  if (!list || list.editable === false) return fail('Ask which private list to use. Nothing changed.');
  payload.listId = list.id;
  if (op === 'add' || op === 'edit') {
    if (op === 'add' || str(args.title)) {
      const title = cleanTitle(str(args.title, 160), run.heard, 'task');
      if (!title) return fail(NOT_GROUNDED);
      payload[op === 'add' ? 'title' : 'newTitle'] = title;
      if (caution(title).careful || !grounded(title, run.said) || (listRef && !mentioned(list.title, run.said))) careful = true;
    }
    const due = str(args.due, 80);
    if (due && op === 'edit' && /^(?:none|remove|clear)$/i.test(due)) payload.due = null;
    else if (due) {
      const day = dueOrRemind(due, whenCtx());
      if ('error' in day || day.remindAt) return fail('Give a due day without a time. Use Host-Caster for timed reminders.');
      payload.due = day.due;
    }
    if (op === 'edit' && !payload.newTitle && payload.due === undefined) return fail('Give the new title or day.');
    if (due || /\b(?:not|never|don['’]?t|instead|only here)\b/i.test(run.said) || !/\b(?:add|create|put|make|change|rename|reschedule)\b/i.test(run.said)) careful = true;
  }
  return offer(type, payload, run, careful ? 'ask' : policy);
}

function taskTools(p: TaskProvider): AgentTool[] {
  const group = SERVICES[p];
  const read: AgentTool = {
    name: `${p}_tasks`, group, kind: 'read', title: `Read ${group} tasks`,
    description: `Find real ${group} tasks and lists; set done to search recently completed items. Results may be partial.`,
    parameters: params({ query: text('task or list words'), done: { type: 'boolean' } }),
    keywords: [p, 'tasks', 'todo', 'list'], available: (env) => needConnected(env, p, false),
    async run(args) {
      const snap = await connected.tasks(p);
      const q = str(args.query).toLowerCase();
      const matches = snap.tasks.filter((t) => (t.status === 'completed') === (args.done === true) &&
        `${t.title} ${snap.lists.find((l) => l.id === t.listId)?.title}`.toLowerCase().includes(q));
      return { ok: true, content: { partial: !!snap.partial || snap.partialLists.length > 0 || matches.length > 15,
        tasks: matches.slice(0, 15).map(({ id, title, due, listId, recurring }) => ({ id, title, due, listId, recurring })), lists: snap.lists }, what: `${group}: ${matches.length} matches` };
    },
  };
  const writes = (Object.keys(verbs) as (keyof typeof verbs)[]).map((op): AgentTool => ({
    name: `${p}_task_${op}`, group, kind: 'outside-write', level: 2,
    title: `${verbs[op]} a ${group} task`, keywords: [p, 'task', op, ...(op === 'edit' ? ['rename', 'reschedule'] : [])],
    ...(op === 'delete' ? { policies: ['ask', 'off'] } : {}),
    description: `${verbs[op]} a private task in ${group}. Never use for dismiss or snooze.`,
    parameters: params({ list: text('list name or ID; optional'), ...(op !== 'add' ? { task: text('current title or ID') } : {}),
      ...(op === 'add' || op === 'edit' ? { title: text('new task title'), due: text('due day or none to clear') } : {}) }, [op === 'add' ? 'title' : 'task']),
    available: (env) => needConnected(env, p, true),
    run: (args, run) => connectedTask(p, op, args, run),
  }));
  return [read, ...writes];
}

const outlookRead: AgentTool = {
  name: 'outlook_calendar', title: 'Read Outlook Calendar', group: 'Outlook Calendar', kind: 'read',
  description: 'Search the next two weeks of Outlook appointments by title. Only editable ones can be changed.',
  parameters: params({ query: text('words in title') }), keywords: ['outlook', 'calendar', 'events'],
  available: (env) => needConnected(env, 'outlook', false),
  async run(args) {
    const snap = await connected.calendar();
    const matches = snap.events.filter((e) => e.title.toLowerCase().includes(str(args.query).toLowerCase()));
    const events = matches.slice(0, 12).map(({ id, title, start, end, editable, location }) => ({
      id, title, start: new Date(start).toLocaleString(), end: new Date(end).toLocaleString(), editable, location }));
    return { ok: true, content: { events, partial: !!snap.partial || matches.length > 12 }, what: `Outlook: ${events.length} appointments` };
  },
};

function outlookTool(op: 'add' | 'update' | 'delete'): AgentTool {
  const verb = { add: 'Add', update: 'Move or rename', delete: 'Delete' }[op];
  return {
    name: `outlook_${op}`, group: 'Outlook Calendar', kind: 'outside-write', level: 2, policies: ['ask', 'off'],
    title: `${verb} an Outlook appointment`, description: `${verb} a personal timed Outlook appointment (no guests or series).`,
    keywords: ['microsoft', 'outlook', 'calendar', 'appointment', op, 'event'],
    parameters: params({ ...(op !== 'add' ? { event: text('appointment name or ID') } : {}),
      ...(op !== 'delete' ? { title: text('new title'), start: text('day and time'), end: text('optional end'), minutes: { type: 'number' } } : {}) },
      op === 'add' ? ['title', 'start'] : ['event']),
    available: (env) => needConnected(env, 'outlook', true),
    async run(args, run) {
      if (askedNotOrdered(run, str(args.title))) return fail(ASKED_NOT_ORDERED);
      if (calendarChoice(run.said, op === 'add' ? run.env.connections.defaults : undefined) === 'google') return fail('Use Google Calendar, not Outlook.');
      if (op === 'delete' && !/\b(?:delete|remove|cancel)\b/i.test(run.heard)) return fail('Ask whether to delete the original.');
      const snap = await connected.calendar();
      if (op !== 'add' && snap.partial) return fail('Outlook returned an incomplete calendar. Refresh before making changes.');
      const payload: Record<string, unknown> = { accountId: snap.accountId };
      let at: typeof snap.events[number] | undefined;
      if (op !== 'add') {
        const f = pick(str(args.event, 1026).replace(/^outlook:/, ''), snap.events, (e) => e.id, (e) => e.title);
        if (!('one' in f) || !mentioned(f.one.title, run.heard) || snap.events.filter((e) => e.title === f.one.title).length > 1)
          return fail('No unique Outlook appointment. Ask which one.');
        at = f.one;
        if (!at.editable) return fail('Only your private timed appointments can be changed.');
        Object.assign(payload, { title: at.title, eventId: at.id });
      }
      if (op === 'add' || str(args.title)) {
        const title = cleanTitle(str(args.title, 120), run.heard, 'event');
        if (!title) return fail(NOT_GROUNDED);
        payload[op === 'add' ? 'title' : 'newTitle'] = title;
      }
      if (op === 'add' || str(args.start)) {
        const when = timeOf({ ...args, minutes: args.minutes ?? (at ? (at.end - at.start) / 60_000 : undefined) });
        if ('ok' in when) return when;
        const time = sameTimeOnDay(when, at, str(args.start), str(args.end));
        if (time.allDay) return fail('Ask for the time of this appointment.');
        Object.assign(payload, { allDay: false, start: Date.parse(time.start), end: Date.parse(time.end), timeZone: time.timeZone });
      }
      return offer(`outlook.${op}`, payload, run, 'ask');
    },
  };
}

export function connectedTools(): AgentTool[] {
  return [...PROVIDERS.flatMap(taskTools), outlookRead, outlookTool('add'), outlookTool('update'), outlookTool('delete')];
}
