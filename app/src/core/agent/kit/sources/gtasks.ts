// The listener's Google Tasks for the tools (read through the server, kept 20 s so a turn that reads and then
// changes a task asks Google once), and finding a task or a list by id or by the listener's words.
import { api } from '../../../api/client';
import { within } from '../../../context/cache';
import { trackerApi, type GoogleTask } from '../../../tracker/api';
import { openItems } from '../../../tracker/store';
import { syncGoogleTasks } from '../../../tracker/sync';
import type { TrackedItem } from '../../../types';
import type { AgentEnv } from '../types';
import { contentWords, needGoogle } from './needs';

/** a call does not wait longer than this for Google before the host answers */
const BUDGET_MS = 4000;

let cache: { account: string; at: number; value: { lists: { id: string; title: string }[]; tasks: GoogleTask[] } } | undefined;

export async function googleTasks(maxAgeMs = 20_000): Promise<{ lists: { id: string; title: string }[]; tasks: GoogleTask[] }> {
  const account = JSON.stringify([api.baseUrl, api.session?.user?.id]);
  if (cache?.account === account && Date.now() - cache.at < maxAgeMs) return cache.value;
  const value = await trackerApi.tasks();
  cache = { account, at: Date.now(), value };
  return value;
}

/** After a change: the next read asks Google again. */
export function forgetGoogleTasks(): void {
  cache = undefined;
}

export type Found<T> = { one: T } | { many: T[] } | { none: true };

/** By id, else by words: the best match when it is clear, several when they tie. */
export function pick<T>(ref: string, items: T[], idOf: (t: T) => string, textOf: (t: T) => string): Found<T> {
  const r = ref.trim();
  if (!r) return { none: true };
  // an id as the model saw it: whole, or only its last part ("cal@x:evt1" -> "evt1", from a look-up)
  const byId = items.find((t) => idOf(t) === r || idOf(t).endsWith(`:${r}`));
  if (byId) return { one: byId };
  const exact = items.filter((t) => textOf(t).trim().toLowerCase() === r.toLowerCase());
  if (exact.length === 1) return { one: exact[0]! };
  const words = contentWords(r);
  if (!words.length) return { none: true };
  const scored = items
    .map((t) => {
      const hay = contentWords(textOf(t));
      return { t, hits: words.filter((w) => hay.some((h) => h === w || (w.length > 3 && (h.startsWith(w) || w.startsWith(h))))).length };
    })
    .filter((x) => x.hits > 0 && x.hits >= Math.ceil(words.length / 2))
    .sort((a, b) => b.hits - a.hits);
  if (!scored.length) return { none: true };
  const best = scored.filter((x) => x.hits === scored[0]!.hits);
  return best.length === 1 ? { one: best[0]!.t } : { many: best.slice(0, 4).map((x) => x.t) };
}

export const findTask = (ref: string, tasks: GoogleTask[]) =>
  pick(
    ref,
    tasks.filter((t) => t.status !== 'completed'),
    (t) => t.id,
    (t) => t.title,
  );

/** The hosts may read the listener's Google Tasks now (connected, allowed, look-ups on). */
export const canReadGoogleTasks = (env: AgentEnv): boolean => needGoogle(env, 'tasks').ok && env.connections.agent?.policy?.google_tasks !== 'off' && env.connections.lookups?.enabled !== false;

export interface Elsewhere {
  /** it is on Your list now, as the one item linked to that task */
  item?: TrackedItem;
  /** open Google tasks that fit and are not on Your list (several fit, or a list the listener keeps out of it) */
  tasks: GoogleTask[];
  /** Google did not answer: it may still be there */
  unread?: boolean;
}

/**
 * Words that fit nothing on Your list, looked for in Google Tasks: Tasks was just connected, or the task was just added
 * there. With `link` the one that fits is read into Your list right away, so a change is asked for its linked item.
 */
export async function inGoogleTasks(ref: string, { link }: { link: boolean }): Promise<Elsewhere> {
  const read = await within(googleTasks(), BUDGET_MS);
  if (!read) return { tasks: [], unread: true };
  const f = findTask(ref, read.tasks);
  const tasks = 'one' in f ? [f.one] : 'many' in f ? f.many : [];
  if (!link || !tasks.length) return { tasks };
  await within(syncGoogleTasks(Date.now(), true), BUDGET_MS);
  const linked = (await openItems()).filter((i) => tasks.some((t) => t.id === i.gtask?.taskId));
  if (tasks.length === 1 && linked.length) return { item: linked[0], tasks: [] };
  return { tasks: tasks.filter((t) => !linked.some((i) => i.gtask?.taskId === t.id)) };
}

/** What a tool says about tasks that are only in Google: the ids, and what to do with them. */
export const elsewhereNote = (tasks: GoogleTask[]): string =>
  `the listener has it in Google Tasks: ${tasks.map((t) => `"${t.title}" (task id ${t.id}${t.listTitle ? `, list ${t.listTitle}` : ''})`).join(', ')}. If they asked to complete, change or delete it, use the Google Tasks tool with that id now; do not ask them where it is.`;

export const UNREAD_NOTE = 'Google Tasks could not be read just now, so it may be there: say so, never that they do not have it.';

export const findList = (ref: string, lists: { id: string; title: string }[]) =>
  pick(
    ref.replace(/\blist\b/gi, ' '),
    lists,
    (l) => l.id,
    (l) => l.title,
  );
