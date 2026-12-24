// Quick answers on air: while a host brings up something on Your list, a card with one-tap answers shows (Done ·
// Snooze · Dismiss; Yes · No · Not sure for a question; Replied · Snooze · Not needed for an email to answer; Going ·
// Snooze · Dismiss for an invitation). The radio drives it line by line (radio.ts): a card shows when its line starts
// and hides by itself HIDE_AFTER_MS after that line ends (the timer waits while the listener is on the card); a break
// cut short (Next, Stop, a call) takes its cards away at once. Per device and in memory only: an answer changes Your
// list (quickAnswer.ts), which syncs as always.
import { db } from '../db/db';
import type { BreakLine, TrackedItem, TrackedKind } from '../types';
import { createEmitter } from '../util/emitter';
import { isOpen } from './store';

export type QuickSet = 'task' | 'ask' | 'reply' | 'invite';
export type QuickAnswer = 'done' | 'snooze' | 'dismiss' | 'yes' | 'no' | 'not-sure' | 'replied' | 'not-needed' | 'going';

export const BUTTONS: Record<QuickSet, readonly { answer: QuickAnswer; label: string }[]> = {
  task: [
    { answer: 'done', label: 'Done' },
    { answer: 'snooze', label: 'Snooze' },
    { answer: 'dismiss', label: 'Dismiss' },
  ],
  ask: [
    { answer: 'yes', label: 'Yes' },
    { answer: 'no', label: 'No' },
    { answer: 'not-sure', label: 'Not sure' },
  ],
  reply: [
    { answer: 'replied', label: 'Replied' },
    { answer: 'snooze', label: 'Snooze' },
    { answer: 'not-needed', label: 'Not needed' },
  ],
  invite: [
    { answer: 'going', label: 'Going' },
    { answer: 'snooze', label: 'Snooze' },
    { answer: 'dismiss', label: 'Dismiss' },
  ],
};

/** no answer: a card hides by itself this long after the host finished the line about it */
export const HIDE_AFTER_MS = 45_000;
/** the listener left a card they were on: it stays at least this long more */
export const AFTER_HOLD_MS = 5_000;
/** an answered card shows its check this long, then leaves */
export const ANSWERED_MS = 1_100;
/** the Undo for the last answer shows this long */
export const UNDO_MS = 6_000;
/** at most this many cards (the oldest unanswered ones that are not being said go first) */
export const MAX_CARDS = 8;

export interface QuickCard {
  itemId: string;
  what: string;
  kind: TrackedKind;
  set: QuickSet;
  shownAt: number;
  /** when it hides by itself; none while its line is said or the listener is on it */
  hideAt?: number;
  /** its line is on air now */
  speaking: boolean;
  /** the listener's pointer or focus is on it (the timer waits) */
  held: boolean;
  /** tapped: shows the answer (and the check) for ANSWERED_MS, then leaves */
  answered?: { answer: QuickAnswer; at: number };
}

export interface QuickUndo {
  itemId: string;
  what: string;
  answer: QuickAnswer;
  /** "Ticked off", "Snoozed" */
  label: string;
  /** the Undo shows until then */
  until: number;
  /** a snooze: when the item comes back */
  snoozedUntil?: number;
}

export interface QuickState {
  cards: QuickCard[];
  undo?: QuickUndo;
}

export const quickEvents = createEmitter<{ change: QuickState }>();

let state: QuickState = { cards: [] };
/** items whose line is on air right now */
const speaking = new Set<string>();
/** why the listener holds a card (pointer, focus): the timer waits while any is on */
const holds = new Map<string, Set<string>>();
/** a held card's time left when the hold ends */
const left = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | undefined;
/** moves on when a break is cut short: a card still loading for it does not show */
let gen = 0;

export const quickState = (): QuickState => state;
/** cards that wait for an answer (not the ones leaving with their check) */
export const openCards = (s: QuickState = state): QuickCard[] => s.cards.filter((c) => !c.answered);

function commit(next: QuickState): void {
  state = next;
  for (const id of [...holds.keys()]) {
    if (next.cards.some((c) => c.itemId === id)) continue;
    holds.delete(id);
    left.delete(id);
  }
  schedule();
  quickEvents.emit('change', state);
}

const patchCards = (fn: (c: QuickCard) => QuickCard) => commit({ ...state, cards: state.cards.map(fn) });

/** Which answers fit the item: a yes/no question, an invitation, an email to answer, else a to-do. */
export function setFor(item: Pick<TrackedItem, 'kind' | 'what' | 'source'>, ask: boolean): QuickSet {
  if (ask) return 'ask';
  if (item.kind === 'invite') return 'invite';
  const reply = /\basks:|\b(reply|respond|answer|write back|get back to|rsvp|let \w+ know)\b/i;
  if (item.source.type === 'email' && (item.kind === 'todo' || item.kind === 'deadline') && reply.test(item.what)) return 'reply';
  return 'task';
}

/** An item a card may show for: still open, and never a be-careful warning (that is not something to do). */
export function cardable(item: TrackedItem | undefined, now = Date.now()): item is TrackedItem {
  return !!item && isOpen(item, now) && !item.flags?.careful && !item.flags?.newSender;
}

/** A line goes on air: its items' cards show (a card already up stays while it is said again). */
export async function lineStarted(line: Pick<BreakLine, 'items' | 'asks'>): Promise<void> {
  const ids = [...new Set(line.items ?? [])];
  if (!ids.length) return;
  const asks = new Set(line.asks ?? []);
  ids.forEach((id) => speaking.add(id));
  const up = (id: string) => state.cards.some((c) => c.itemId === id && !c.answered);
  if (ids.some(up)) {
    patchCards((c) => (ids.includes(c.itemId) && !c.answered ? { ...c, speaking: true, hideAt: undefined, set: asks.has(c.itemId) ? 'ask' : c.set } : c));
  }
  const fresh = ids.filter((id) => !state.cards.some((c) => c.itemId === id));
  if (!fresh.length) return;
  const g = gen;
  const rows = await db.tracker.bulkGet(fresh).catch(() => [] as (TrackedItem | undefined)[]);
  if (g !== gen) return;
  const now = Date.now();
  const add: QuickCard[] = rows
    .filter((r): r is TrackedItem => cardable(r, now) && !state.cards.some((c) => c.itemId === r.id))
    .map((r) => ({
      itemId: r.id,
      what: r.what,
      kind: r.kind,
      set: setFor(r, asks.has(r.id)),
      shownAt: now,
      speaking: speaking.has(r.id),
      held: false,
      // its line already ended (a very short line): the timer runs from now
      ...(speaking.has(r.id) ? {} : { hideAt: now + HIDE_AFTER_MS }),
    }));
  if (!add.length) return;
  const cards = [...state.cards, ...add];
  while (openCards({ cards }).length > MAX_CARDS) {
    const i = cards.findIndex((c) => !c.answered && !c.speaking && !c.held);
    if (i < 0) break;
    cards.splice(i, 1);
  }
  commit({ ...state, cards });
}

/** The line was said: its cards hide by themselves HIDE_AFTER_MS from now (the time waits while held). */
export function lineEnded(line: Pick<BreakLine, 'items'>): void {
  const ids = (line.items ?? []).filter((id) => speaking.delete(id));
  if (ids.length) said(ids);
}

function said(ids: string[]): void {
  const now = Date.now();
  for (const id of ids) if (holds.get(id)?.size) left.set(id, HIDE_AFTER_MS);
  patchCards((c) => (ids.includes(c.itemId) && c.speaking ? { ...c, speaking: false, ...(c.held ? {} : { hideAt: now + HIDE_AFTER_MS }) } : c));
}

/** The break is over. cut = it stopped before its end (Next, Stop, a call): its cards leave now. */
export function breakOver(cut: boolean): void {
  if (cut) return clearCards();
  const ids = [...speaking];
  speaking.clear();
  if (ids.length) said(ids);
}

/** Every waiting card leaves now (an answered one finishes its check; the Undo stays). */
export function clearCards(): void {
  gen++;
  speaking.clear();
  if (state.cards.some((c) => !c.answered)) commit({ ...state, cards: state.cards.filter((c) => c.answered) });
}

/** The listener's pointer (or focus) is on a card or leaves it: its timer waits meanwhile. */
export function holdCard(itemId: string, why: 'pointer' | 'focus', on: boolean): void {
  const card = state.cards.find((c) => c.itemId === itemId && !c.answered);
  if (!card) return;
  const reasons = holds.get(itemId) ?? new Set<string>();
  const was = reasons.size > 0;
  if (on) reasons.add(why);
  else reasons.delete(why);
  holds.set(itemId, reasons);
  const is = reasons.size > 0;
  if (was === is) return;
  const now = Date.now();
  if (is) {
    if (card.hideAt !== undefined) left.set(itemId, Math.max(0, card.hideAt - now));
    return patchCards((c) => (c === card ? { ...c, held: true, hideAt: undefined } : c));
  }
  const rest = left.get(itemId);
  left.delete(itemId);
  const hideAt = card.speaking ? undefined : now + Math.max(AFTER_HOLD_MS, rest ?? HIDE_AFTER_MS);
  patchCards((c) => (c === card ? { ...c, held: false, hideAt } : c));
}

/** quickAnswer.ts: the card shows its answer (no timer), or (failed / undone) comes back with a fresh timer. */
export function retireCard(itemId: string): void {
  commit({ ...state, cards: state.cards.filter((c) => c.itemId !== itemId) });
}

export function markAnswered(itemId: string, answer: QuickAnswer | undefined): void {
  const now = Date.now();
  patchCards((c) => {
    if (c.itemId !== itemId) return c;
    if (answer) return { ...c, answered: { answer, at: now }, hideAt: undefined, held: false };
    const { answered: _a, ...rest } = c;
    return { ...rest, held: false, speaking: speaking.has(itemId), hideAt: speaking.has(itemId) ? undefined : now + HIDE_AFTER_MS };
  });
}

/** quickAnswer.ts: an undone answer's card comes back (it left already). */
export function restoreCard(card: Omit<QuickCard, 'answered' | 'hideAt' | 'held' | 'speaking'>): void {
  const now = Date.now();
  const rest = state.cards.filter((c) => c.itemId !== card.itemId);
  commit({ ...state, cards: [...rest, { ...card, speaking: false, held: false, hideAt: now + HIDE_AFTER_MS }] });
}

export function setUndo(undo: QuickUndo | undefined): void {
  commit({ ...state, undo });
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  const times = [
    ...state.cards.map((c) => (c.answered ? c.answered.at + ANSWERED_MS : c.hideAt)),
    state.undo?.until,
  ].filter((t): t is number => typeof t === 'number');
  if (!times.length) return;
  timer = setTimeout(tick, Math.max(0, Math.min(...times) - Date.now()));
}

/** Hides what is due to hide (cards whose time is up, answered ones after their check, an old Undo). */
export function tick(now = Date.now()): void {
  const cards = state.cards.filter((c) => (c.answered ? c.answered.at + ANSWERED_MS > now : c.hideAt === undefined || c.hideAt > now));
  const undo = state.undo && state.undo.until > now ? state.undo : undefined;
  if (cards.length !== state.cards.length || undo !== state.undo) commit({ cards, undo });
  else schedule();
}

/** Tests and sign-out: nothing up, nothing pending. */
export function resetQuick(): void {
  gen++;
  speaking.clear();
  holds.clear();
  left.clear();
  if (timer) clearTimeout(timer);
  timer = undefined;
  state = { cards: [] };
  quickEvents.emit('change', state);
}
