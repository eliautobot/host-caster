// What the hosts' brain is doing for the answer being written, as it happens: built only from what the model itself
// streams (core/ai/stream.ts). Its reasoning when it shows some, the tool it is using, its reply as it is written. A
// model that reasons without showing it streams nothing until its reply: then nothing claims it is thinking.
import type { ModelActivity } from '../ai/stream';

export interface LiveTurn {
  /** when the answer was asked for */
  since: number;
  /** the model's reasoning so far (what it showed) */
  reasoning: string;
  /** when its reasoning began */
  reasoningSince?: number;
  /** ms it reasoned, while it was reasoning (it may reason again after a tool) */
  reasonedMs: number;
  /** the last thing that came was reasoning: it is reasoning now */
  reasoningNow: boolean;
  /** its reply so far, as written (the words it says with a tool call count too) */
  text: string;
  /** the tool it is using now: what it does, in words ("Checking your calendar") */
  tool?: string;
  /** "Loading gemma-4…": its server says the model is not loaded yet (core/ai/loaded.ts) */
  loading?: string;
}

export const newLiveTurn = (now = Date.now()): LiveTurn => ({ since: now, reasoning: '', reasonedMs: 0, reasoningNow: false, text: '' });

/** The live turn after one thing the model did. */
export function applyActivity(live: LiveTurn, a: ModelActivity, now = Date.now()): LiveTurn {
  const stopReasoning = (l: LiveTurn): LiveTurn =>
    l.reasoningNow && l.reasoningSince !== undefined ? { ...l, reasoningNow: false, reasonedMs: l.reasonedMs + (now - l.reasoningSince), reasoningSince: undefined } : { ...l, reasoningNow: false };
  if (a.kind === 'reasoning') {
    if (!a.text) return live;
    return {
      ...live,
      loading: undefined,
      tool: undefined,
      reasoning: live.reasoning && !live.reasoningNow ? `${live.reasoning}\n\n${a.text}` : live.reasoning + a.text,
      reasoningSince: live.reasoningNow ? live.reasoningSince : now,
      reasoningNow: true,
    };
  }
  if (a.kind === 'tool') return { ...stopReasoning(live), loading: undefined, tool: toolLabel(a.name), text: live.text && !/\n\n$/.test(live.text) ? `${live.text}\n\n` : live.text };
  if (a.reset) return { ...stopReasoning(live), text: '' };
  if (!a.text) return live;
  return { ...stopReasoning(live), loading: undefined, tool: live.tool && a.text.trim() ? undefined : live.tool, text: live.text + a.text };
}

/** ms the model has reasoned so far (counting the reasoning going on now). */
export function reasonedMs(live: LiveTurn, now = Date.now()): number {
  return live.reasonedMs + (live.reasoningNow && live.reasoningSince !== undefined ? now - live.reasoningSince : 0);
}

const LABELS: [RegExp, string][] = [
  [/^find_tools$/, 'Finding the right tool'],
  [/^calendar_(add|update|delete)$|^invite_answer$/, 'Working on your calendar'],
  [/^calendar_/, 'Checking your calendar'],
  [/^email_/, 'Checking your email'],
  [/^google_tasks?$/, 'Checking your tasks'],
  [/^google_task_/, 'Updating your tasks'],
  [/^my_list$/, 'Checking your list'],
  [/^list_/, 'Updating your list'],
  [/^memory_search$/, 'Checking what I remember'],
  [/^memory_/, 'Updating what I remember'],
  [/^journal_search$/, 'Checking your journal'],
  [/^notion_add$/, 'Writing to Notion'],
  [/^notion_/, 'Checking Notion'],
  [/^web_search$/, 'Searching the web'],
  [/^open_link$/, 'Reading a page'],
  [/^news_article$/, 'Reading the news'],
  [/^weather$/, 'Checking the weather'],
  [/^music_search$/, 'Looking for music'],
  [/^play_song$/, 'Picking a song'],
  [/^(lights|garden_lights)$/, 'Working the lights'],
  [/^(garden_water|watering)$/, 'Working the watering'],
  [/^(approve_action|cancel_action|undo_change)$/, 'Working on it'],
];

/** What a tool does, in words, for the screen ("Checking your calendar"). */
export function toolLabel(name: string): string {
  for (const [re, label] of LABELS) if (re.test(name)) return label;
  return `Using ${name.replace(/_/g, ' ')}`;
}
