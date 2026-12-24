// A linked task's Done/Yes uses the same service confirmation as Your list.
// No email reply or invitation answer. Done, Yes, Replied and Going tick the item off (Yes the
// same as a spoken yes); Snooze leaves it until tomorrow morning or nearer its due time; Not sure for a few hours; No
// (not done yet) keeps it, snoozed like Snooze; Dismiss and Not needed take it off. The last answer can be undone
// (the item comes back exactly as it was, and so does its card). The answers go into the next break's facts, so the
// hosts never ask again and may say a word about it.
import { linked } from '../actions/taskPolicy';
import type { ActionRecord } from '../actions/types';
import { db } from '../db/db';
import type { TrackedItem } from '../types';
import { clearListAsk, lastListAsk, restoreListAsk } from './brief';
import { BUTTONS, markAnswered, quickState, retireCard, restoreCard, setUndo, UNDO_MS, type QuickAnswer, type QuickCard } from './quick';
import { dismiss, dueMs, markDone, restoreItem, snooze, updateItem } from './store';

/** Not sure: the hosts leave it this long (or until nearer its due time) */
export const NOT_SURE_MS = 3 * 3600_000;
/** an answer is news for the next breaks this long */
export const ANSWER_TTL_MS = 3 * 3600_000;
const MORNING_HOUR = 9;

/** What the Undo says. */
export const ANSWERED_LABEL: Record<QuickAnswer, string> = {
  done: 'Ticked off',
  yes: 'Ticked off',
  replied: 'Marked replied',
  going: 'Marked going',
  snooze: 'Snoozed',
  'not-sure': 'Snoozed',
  no: 'Kept on Your list',
  dismiss: 'Dismissed',
  'not-needed': 'Taken off Your list',
};

/** The next morning at 9 (before 5 AM: this morning at 9). */
export function nextMorning(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + (d.getHours() < 5 ? 0 : 1), MORNING_HOUR, 0).getTime();
}

/**
 * Snooze: until tomorrow morning, or nearer its due time when that is sooner (an hour before a timed item, the
 * morning of a dated one; halfway there when that is already close).
 */
export function snoozeUntil(item: Pick<TrackedItem, 'due' | 'dueAllDay' | 'remindAt'>, now: number): number {
  const morning = nextMorning(now);
  const due = dueMs(item);
  if (due === undefined || due <= now) return morning;
  const day = !item.remindAt && (item.dueAllDay || /^\d{4}-\d{2}-\d{2}$/.test(item.due ?? ''));
  const d = new Date(due);
  let near = day ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), MORNING_HOUR, 0).getTime() : due - 3600_000;
  if (near - now < 30 * 60_000) near = now + Math.max(15 * 60_000, (due - now) / 2);
  return Math.min(morning, near);
}

interface Answered {
  itemId: string;
  what: string;
  answer: QuickAnswer;
  at: number;
  until?: number;
}

/** answers not yet told on air (in memory: Your list itself keeps what changed) */
const answered: Answered[] = [];
let last: { itemId: string; before: TrackedItem; ask?: { itemId: string; at: number }; card: Pick<QuickCard, 'itemId' | 'what' | 'kind' | 'set' | 'shownAt'> } | undefined;

async function apply(item: TrackedItem, a: QuickAnswer, now: number): Promise<number | undefined> {
  switch (a) {
    case 'done':
    case 'yes':
    case 'replied':
    case 'going':
      await markDone(item.id, 'you', now);
      return undefined;
    case 'snooze': {
      const until = snoozeUntil(item, now);
      await snooze(item.id, until, now);
      return until;
    }
    case 'not-sure': {
      const until = Math.min(now + NOT_SURE_MS, snoozeUntil(item, now));
      await snooze(item.id, until, now);
      return until;
    }
    case 'no': {
      // not done yet: it stays on the list (no "looks done" any more), and the hosts leave it like a snooze
      const until = snoozeUntil(item, now);
      await updateItem(item.id, { status: 'snoozed', snoozedUntil: until, suggestDone: undefined }, now);
      return until;
    }
    case 'dismiss':
    case 'not-needed':
      await dismiss(item.id, now);
      return undefined;
  }
}

/** The listener tapped an answer on a card. False = no such card (already answered, gone) or it did not save. */
const answering = new Set<string>();
export async function answerQuick(itemId: string, a: QuickAnswer, now = Date.now(), onAction?: (a: ActionRecord) => void, onError?: (message: string) => void): Promise<boolean> {
  const card = quickState().cards.find((c) => c.itemId === itemId && !c.answered);
  if (!card || !BUTTONS[card.set].some((b) => b.answer === a)) return false;
  // at once, before any wait: a second tap finds it answered
  if (answering.has(itemId)) return false;
  answering.add(itemId);
  try {
    const before = await db.tracker.get(itemId);
    if (!before) throw new Error('That item is not on Your list any more');
    const ask = await lastListAsk(now).catch(() => undefined);
    if (linked(before) && (a === 'done' || a === 'yes')) {
      const { requestTask } = await import('../actions/callin');
      const result = await requestTask(before, 'complete');
      if (ask?.itemId === itemId) await clearListAsk();
      onAction?.(result);
      retireCard(itemId);
      return true;
    }
    markAnswered(itemId, a);
    const until = await apply(before, a, now);
    const asked = ask?.itemId === itemId ? ask : undefined;
    if (asked) await clearListAsk();
    const i = answered.findIndex((x) => x.itemId === itemId);
    if (i >= 0) answered.splice(i, 1);
    answered.push({ itemId, what: before.what, answer: a, at: now, ...(until ? { until } : {}) });
    last = { itemId, before, ask: asked, card: { itemId, what: card.what, kind: card.kind, set: card.set, shownAt: card.shownAt } };
    setUndo({ itemId, what: before.what, answer: a, label: ANSWERED_LABEL[a], until: now + UNDO_MS, ...(until ? { snoozedUntil: until } : {}) });
    return true;
  } catch (err) {
    onError?.(err instanceof Error ? err.message : 'Could not save this answer.');
    markAnswered(itemId, undefined);
    return false;
  } finally {
    answering.delete(itemId);
  }
}

/** Undo of the last answer (while its Undo shows): the item as it was, the hosts' question open again, the card back. */
export async function undoQuick(now = Date.now()): Promise<boolean> {
  const u = last;
  const shown = quickState().undo;
  if (!u || !shown || shown.itemId !== u.itemId) return false;
  last = undefined;
  setUndo(undefined);
  await restoreItem(u.before, now);
  if (u.ask) await restoreListAsk(u.ask);
  const i = answered.findIndex((x) => x.itemId === u.itemId);
  if (i >= 0) answered.splice(i, 1);
  restoreCard(u.card);
  return true;
}

/** Answers the next break may mention (fresh, not told yet), oldest first. */
export function answersForBreak(now = Date.now()): Answered[] {
  for (let i = answered.length - 1; i >= 0; i--) if (now - answered[i]!.at > ANSWER_TTL_MS) answered.splice(i, 1);
  return answered.slice(-4);
}

function factFor(a: Answered, now: number): string {
  const what = `"${a.what}"`;
  const later = a.until && a.until >= nextMorning(now) - 60_000 ? 'leave it until tomorrow' : 'leave it for now, it comes back later';
  switch (a.answer) {
    case 'done':
    case 'yes':
      return `${what}: they tapped ${a.answer === 'yes' ? 'Yes' : 'Done'}. It is ticked off.`;
    case 'replied':
      return `${what}: they tapped Replied (they answered it themselves). It is ticked off.`;
    case 'going':
      return `${what}: they tapped Going. It is ticked off on Your list (the invitation itself was not answered from here).`;
    case 'snooze':
      return `${what}: they tapped Snooze: ${later}.`;
    case 'not-sure':
      return `${what}: they tapped Not sure: ${later}.`;
    case 'no':
      return `${what}: they tapped No, not done yet. It stays on Your list: ${later}.`;
    case 'dismiss':
    case 'not-needed':
      return `${what}: they tapped ${a.answer === 'dismiss' ? 'Dismiss' : 'Not needed'}. It is off Your list.`;
  }
}

export const ANSWERS_HEAD = 'QUICK ANSWERS (the listener tapped these on the screen since the last break; only Your list changed, nothing was sent to anyone):';
export const ANSWERS_RULE =
  'QUICK ANSWERS are settled: never ask about them again or bring them up as something to do. You may thank the listener or say a few words about one of them ("got it, the electric bill is ticked off"), once, or leave them be.';

/** What the scripted fallback says about an answer (a closed item only; a snooze or a dismiss needs no words). */
function spokenFor(a: Answered): string | undefined {
  if (a.answer === 'done' || a.answer === 'yes' || a.answer === 'replied' || a.answer === 'going') return `Thanks for letting me know: ${a.what} is ticked off.`;
  return undefined;
}

/** The facts lines for the next break (the hosts' QUICK ANSWERS block, prompt.ts), and the scripted fallback's words. */
export function answerFacts(now = Date.now()): { lines: string[]; ids: string[]; spoken: string[] } {
  const list = answersForBreak(now);
  return {
    lines: list.map((a) => `- ${factFor(a, now)}`),
    ids: list.map((a) => a.itemId),
    spoken: list.map(spokenFor).filter((s): s is string => Boolean(s)),
  };
}

/** A break that carried these answers aired: they are told. */
export function answersTold(ids: string[]): void {
  for (let i = answered.length - 1; i >= 0; i--) if (ids.includes(answered[i]!.itemId)) answered.splice(i, 1);
}

/** Tests: forget every answer and the Undo. */
export function resetAnswers(): void {
  answered.length = 0;
  last = undefined;
}

if (typeof window !== 'undefined') {
  const w = window as unknown as { __hostcaster?: Record<string, unknown> };
  w.__hostcaster = { ...(w.__hostcaster ?? {}), quick: { state: quickState, answer: answerQuick, undo: undoQuick, facts: answerFacts } };
}
