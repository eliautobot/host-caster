// The look-ups (read only) as kit tools: the 14 the hosts always had (agent/tools.ts runs them), plus the
// listener's Google Tasks and their music library. Each says why it is not offered and where to turn it on.
import { connected } from '../../../api/connected';
import { listTracks } from '../../../db/library';
import { remoteAvailable, remoteDeviceName } from '../../../devices/remoteInfo';
import { collapseCopies } from '../../../library/copies';
import type { CalendarEvent, Track } from '../../../types';
import { twoWeeks } from '../../../actions/callin';
import { readCalendar } from '../../../context/sources';
import { dayOffset, localWhen, runTool, TOOL_SPECS, type ToolName } from '../../tools';
import { OK, off, type AgentEnv, type AgentTool, type Availability } from '../types';
import { canReadGoogleTasks, elsewhereNote, googleTasks, inGoogleTasks, UNREAD_NOTE } from './gtasks';
import { listSearch } from '../../../tracker/brief';
import { within } from '../../../context/cache';
import { syncGoogleTasks } from '../../../tracker/sync';
import { contentWords, FIX, needGoogle, needServer, str } from './needs';

const GROUP: Record<ToolName, string> = {
  calendar_event: 'Calendar',
  calendar_search: 'Calendar',
  email_search: 'Email',
  email_read: 'Email',
  email_thread: 'Email',
  notion_search: 'Notion',
  notion_read: 'Notion',
  open_link: 'Web',
  news_article: 'News',
  weather: 'Weather',
  web_search: 'Web',
  memory_search: 'What you remember',
  journal_search: 'What you remember',
  my_list: 'Your list',
};

/** the look-ups most turns use: their schemas go with every turn (docs/AGENT.md, section 1) */
const CORE = new Set<ToolName>(['calendar_event', 'calendar_search', 'email_search', 'my_list', 'weather', 'web_search']);

const KEYWORDS: Partial<Record<ToolName, string[]>> = {
  calendar_search: ['when is', 'meeting', 'appointment', 'event', 'schedule'],
  email_search: ['mail', 'inbox', 'message from', 'wrote'],
  weather: ['rain', 'sunny', 'temperature', 'forecast', 'umbrella'],
  memory_search: ['remember', 'told you', 'recall'],
  my_list: ['to do', 'todo', 'reminders', 'what is left', 'due'],
  web_search: ['look up', 'search', 'find out', 'score', 'news'],
};

const TITLE: Record<ToolName, string> = {
  calendar_event: 'Read an event in full',
  calendar_search: 'Search the calendar',
  email_search: 'Search email',
  email_read: 'Read an email',
  email_thread: 'Read an email conversation',
  notion_search: 'Search Notion pages',
  notion_read: 'Read a Notion page',
  open_link: 'Open a linked page',
  news_article: 'Read a news article',
  weather: 'Check the weather',
  web_search: 'Search the web',
  memory_search: 'Look in memory',
  journal_search: 'Look at what happened lately',
  my_list: 'Read Your list',
};

/** The listener's switch for look-ups (Settings, What your hosts can see). my_list stays: it is their own list. */
const lookupsOff = (env: AgentEnv) => env.connections.lookups?.enabled === false;

function lookupAvailable(name: ToolName, env: AgentEnv): Availability {
  if (name === 'my_list') return OK;
  if (lookupsOff(env)) return off('switched-off', FIX.lookups);
  const t = env.server;
  const ics = (env.connections.calendar?.icsUrls?.length ?? 0) > 0;
  switch (name) {
    case 'calendar_event':
    case 'calendar_search':
      if (t?.calendar || ics) return OK;
      return env.signedIn ? off('not-connected', FIX.calendar) : off('signed-out', FIX.signIn);
    case 'email_search':
    case 'email_read':
    case 'email_thread':
      if (t?.gmail || t?.imap) return OK;
      return env.signedIn ? off('not-connected', FIX.email) : off('signed-out', FIX.signIn);
    case 'notion_search':
    case 'notion_read':
      if (t?.notion) return OK;
      return env.signedIn ? off('not-connected', FIX.notion) : off('signed-out', FIX.signIn);
    case 'open_link':
      return t?.links ? OK : needServer(env).ok ? off('unavailable', FIX.online) : needServer(env);
    case 'news_article':
      if (!t?.links) return needServer(env).ok ? off('unavailable', FIX.online) : needServer(env);
      return env.ctx.headlines.length ? OK : off('unavailable', 'There are no headlines right now');
    case 'web_search':
      if (env.connections.lookups?.web === false) return off('switched-off', FIX.web);
      if (t?.web) return OK;
      return env.signedIn ? off('unavailable', 'Web search is not offered on this server') : off('signed-out', FIX.signIn);
    default:
      return OK;
  }
}

/**
 * Before Your list is read: the listener's Google tasks belong on it too. They come in when they were not read for a
 * while, and at once when the words fit nothing here. Returns what the list itself still cannot show.
 */
async function withGoogleTasks(args: Record<string, unknown>, env: AgentEnv): Promise<string> {
  if (args.status === 'done' || !canReadGoogleTasks(env)) return '';
  await within(syncGoogleTasks(), 4000);
  const query = str(args.query, 120);
  if (!contentWords(query).length || (await listSearch(query)).items.length) return '';
  const { tasks, unread } = await inGoogleTasks(query, { link: true });
  return tasks.length ? `Not on Your list, but ${elsewhereNote(tasks)}` : unread ? UNREAD_NOTE : '';
}

function lookupTool(name: ToolName): AgentTool {
  const spec = TOOL_SPECS[name];
  return {
    name,
    title: TITLE[name],
    group: GROUP[name],
    description: name === 'calendar_search' ? `${spec.description} It matches words, not days: for what is on a day, use calendar_day.` : spec.description,
    parameters: spec.parameters,
    kind: 'read',
    ...(CORE.has(name) ? { core: true } : {}),
    ...(KEYWORDS[name] ? { keywords: KEYWORDS[name] } : {}),
    available: (env) => lookupAvailable(name, env),
    async run(args, run) {
      const note = name === 'my_list' ? await withGoogleTasks(args, run.env) : '';
      const out = await runTool(name, args, run.env.ctx, run.signal);
      return { ok: out.ok, content: note ? `${out.content}\n${note}` : out.content, what: out.what };
    },
  };
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const s = (description: string) => ({ type: 'string', description });

const googleTasksTool: AgentTool = {
  name: 'google_tasks',
  title: 'Read Google Tasks',
  group: 'Google Tasks',
  description: "The listener's Google Tasks: their lists, and the tasks in them (open ones, and ones done in the last 3 days), with ids for changing them.",
  parameters: obj({ list: s('a list name to show only that list; optional'), query: s('words to look for; optional'), done: { type: 'boolean', description: 'true to show done tasks too' } }),
  kind: 'read',
  core: true,
  keywords: ['task', 'tasks', 'to do', 'todo', 'list', 'lists'],
  available: (env) => needGoogle(env, 'tasks'),
  async run(args) {
    const { lists, tasks } = await googleTasks();
    const list = str(args.list, 80).toLowerCase();
    const words = contentWords(str(args.query, 120));
    const hits = tasks
      .filter((t) => (args.done === true ? true : t.status !== 'completed'))
      .filter((t) => !list || (t.listTitle ?? '').toLowerCase().includes(list) || t.listId === list)
      .filter((t) => !words.length || words.some((w) => contentWords(`${t.title} ${t.notes ?? ''}`).includes(w)))
      .slice(0, 40)
      .map((t) => ({ task_id: t.id, list_id: t.listId, list: t.listTitle, title: t.title, ...(t.due ? { due: t.due } : {}), ...(t.status === 'completed' ? { done: true } : {}), ...(t.notes ? { notes: t.notes.slice(0, 160) } : {}) }));
    return { ok: true, content: { lists: lists.map((l) => ({ list_id: l.id, title: l.title })), tasks: hits }, what: `Google Tasks: ${hits.length} found` };
  },
};

const DAY_MS = 86_400_000;

/** The listener's events on one day or several in a row (the next two weeks): "what's on tomorrow?", "this week?". */
const calendarDayTool: AgentTool = {
  name: 'calendar_day',
  title: 'See a day on the calendar',
  group: 'Calendar',
  description: "Every event on the listener's calendar on one day, or on several days in a row with `days` (today up to 13 days ahead), in time order, for \"what's on Friday?\", \"what's on this week?\" or \"the next few days\". When your facts already list all of that time as complete, answer from them instead.",
  parameters: obj({ day: s('the first day: "today", "tomorrow", a weekday or YYYY-MM-DD'), days: { type: 'integer', minimum: 1, maximum: 14, description: 'how many days in a row, from that day on; 1 when left out ("the next few days" from today = 4, "this week" = 7)' } }, ['day']),
  kind: 'read',
  core: true,
  keywords: ['today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'week', 'busy', 'free', 'schedule', 'agenda'],
  available: (env) => env.connections.lookups?.enabled !== false && env.server?.connected?.microsoft?.calendar && env.connections.agent?.policy?.outlook_calendar !== 'off' ? OK : lookupAvailable('calendar_search', env),
  async run(args, run) {
    const now = new Date();
    const n = dayOffset(args.day, now) ?? (/^\d{4}-\d{2}-\d{2}$/.test(str(args.day, 10)) ? Math.round((Date.parse(`${str(args.day, 10)}T12:00:00`) - new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).getTime()) / DAY_MS) : undefined);
    if (n === undefined || n < 0 || n > 13) return { ok: false, content: { error: 'Give a day from today up to 13 days ahead.' }, what: 'Calendar day (which day?)' };
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() + n).getTime();
    const asked = Math.round(Number(args.days));
    const days = Math.min(Number.isFinite(asked) && asked > 1 ? asked : 1, 14 - n);
    const to = new Date(now.getFullYear(), now.getMonth(), now.getDate() + n + days).getTime();
    const google = run.env.connections.calendar?.google ? await twoWeeks().catch(() => undefined) : { events: [] as CalendarEvent[], partial: false };
    // the feeds hold every day: read as far as this look-up goes, not only the hosts' next 36 hours
    const feeds = await readCalendar({ google: false, icsUrls: run.env.connections.calendar?.icsUrls ?? [] }, now.getTime(), { hours: 15 * 24, max: 300 }).catch(() => ({ events: [] as CalendarEvent[], partial: true }));
    const wantOutlook = run.env.connections.agent?.policy?.outlook_calendar !== 'off' &&
      Boolean(run.env.server?.connected?.microsoft?.calendar || run.env.connections.calendar?.outlook);
    const snapshot = wantOutlook && run.env.server?.connected?.microsoft?.calendar
      ? await connected.calendar().catch(() => undefined) : undefined;
    const expected = run.env.connections.calendar?.outlook;
    const outlook = snapshot && (!expected || expected === snapshot.accountId) ? snapshot : undefined;
    const incomplete = !google || google.partial || feeds.partial || (wantOutlook && (!outlook || outlook.partial));
    const rows = [...(google?.events ?? []), ...feeds.events, ...(outlook?.events ?? []).map((e) => ({ ...e, id: `outlook:${e.id}`, source: 'outlook' as const }))] as CalendarEvent[];
    const matches = rows.filter((e) => e.start < to && (e.end ?? e.start + 1) > from)
      .sort((a, b) => a.start - b.start);
    const events = matches.slice(0, days > 1 ? 40 : 20)
      .map((e) => ({ id: e.id, title: e.title, source: e.source, ...(e.allDay ? { allDay: true } : { start: localWhen(e.start), ...(e.end ? { end: localWhen(e.end) } : {}) }), ...(e.location ? { location: e.location } : {}), ...(e.organizerSelf === false && e.organizer ? { organizer: e.organizer } : {}) }));
    const named = (k: number) => (k === 0 ? 'today' : k === 1 ? 'tomorrow' : new Date(now.getFullYear(), now.getMonth(), now.getDate() + k).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }));
    const label = days > 1 ? `${named(n)} to ${named(n + days - 1)}` : named(n);
    const partial = incomplete || matches.length > events.length;
    return { ok: true, content: { day: label, events, ...(partial ? { partial: true, note: 'Incomplete calendar. Do not claim this time is free.' } : {}) }, what: `Calendar: ${label} (${events.length} events)` };
  },
};

/** Songs in the library that best match the words (title, artist, album). */
export function searchSongs(query: string, tracks: Track[], max = 8): Track[] {
  const words = contentWords(query);
  if (!words.length) return [];
  const scored = tracks
    .map((t) => {
      const hay = contentWords(`${t.title} ${t.artist ?? ''} ${t.album ?? ''}`);
      const hits = words.filter((w) => hay.some((h) => h === w || (w.length > 3 && h.startsWith(w)))).length;
      return { t, score: hits / words.length };
    })
    .filter((x) => x.score >= 0.5)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, max).map((x) => x.t);
}

const musicSearchTool: AgentTool = {
  name: 'music_search',
  title: 'Search the music library',
  group: 'Music',
  description:
    "Find songs in the listener's music library by title, artist or album (for a song request). Each song once; `where` is 'here' (this device) or the name of the listener's other device it is on, and `available: false` means that device is offline, so it cannot play now.",
  parameters: obj({ query: s('song, artist or album words') }, ['query']),
  kind: 'read',
  keywords: ['song', 'songs', 'artist', 'album', 'music', 'play'],
  available: () => OK,
  async run(args) {
    const songs = searchSongs(str(args.query, 120), musicSearchPool(await listTracks()));
    return { ok: true, content: { songs: songs.map((t) => musicSearchEntry(t)) }, what: `Music: "${str(args.query, 40)}" (${songs.length} found)` };
  },
};

/**
 * Your devices: a song that is here and on another device is one entry (this device's copy), and a song on several
 * other devices one too (a device that is online first).
 */
export function musicSearchPool(tracks: readonly Track[], available: (ref: string) => boolean = remoteAvailable): Track[] {
  return collapseCopies(tracks, { available }).tracks;
}

/** One music_search result: where the song is ('here' or the other device's name) and whether it can play now. */
export function musicSearchEntry(t: Track, available: (ref: string) => boolean = remoteAvailable) {
  const remote = t.source === 'remote';
  return {
    track_id: t.id,
    title: t.title,
    artist: t.artist,
    ...(t.album ? { album: t.album } : {}),
    where: remote ? remoteDeviceName(t.ref) : 'here',
    available: remote ? available(t.ref) : true,
  };
}

export function lookupTools(): AgentTool[] {
  return [...(Object.keys(TOOL_SPECS) as ToolName[]).map(lookupTool), calendarDayTool, googleTasksTool, musicSearchTool];
}
