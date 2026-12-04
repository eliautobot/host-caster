// Thinking models (Gemma 4, Qwen3, DeepSeek R1, gpt-oss, OpenAI's reasoning models ...) think before they answer, and
// on most servers those thoughts count against max_tokens: a short budget ends with an empty answer. Their thinking
// stays on (nothing asks them not to think); it just never eats the reply: a model that may think gets the length the
// caller asked for plus REASONING_ALLOWANCE for its thoughts. "May think": a model on this device or network (free to
// give room), a name that says so, or a model seen thinking (remembered per server and model, a few days); any other
// model that runs out while thinking is asked once more with room and remembered. Pure helpers plus a small memory.
import type { Brain } from '../types';
import { db } from '../db/db';
import { kvGet, kvSet } from '../db/kv';
import { isLocal } from './openai';

/** tokens added to a thinking model's budget for its thoughts (the reply keeps the length the caller asked for) */
export const REASONING_ALLOWANCE = 2048;
/** a "this model thinks" verdict holds this long, then the model is checked again (models and servers change) */
export const THINKS_TTL_MS = 4 * 86_400_000;

/** The answer of one chat completion, the parts that show thinking. */
export interface ThinkingSigns {
  choices?: { message?: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown } | null; finish_reason?: string }[];
  usage?: { completion_tokens_details?: { reasoning_tokens?: number } | null } | null;
}

/** OpenAI's reasoning models: the o-series and gpt-5 onwards (gpt-4o and gpt-4.1 refuse reasoning_effort). */
export function isOpenAIReasoningModel(model: string): boolean {
  const m = model.toLowerCase().replace(/^openai\//, '');
  if (/^gpt-5(\.\d+)?-chat/.test(m)) return false;
  return /^o\d/.test(m) || /^gpt-([5-9]|\d{2,})/.test(m);
}

const modelKey = (brain: Pick<Brain, 'preset' | 'baseUrl' | 'model'>) =>
  `${(brain.baseUrl ?? brain.preset ?? '').replace(/\/+$/, '').toLowerCase()}|${(brain.model ?? '').toLowerCase()}`;

/**
 * A model whose name says it thinks: OpenAI's reasoning models, and the families known for it (DeepSeek R1, QwQ,
 * Qwen3, Gemma 4, gpt-oss, Magistral, "thinking" / "reasoning" variants).
 */
export function nameThinks(model: string | undefined): boolean {
  const m = (model ?? '').toLowerCase();
  if (isOpenAIReasoningModel(m)) return true;
  return /(^|[/:_.-])(deepseek-r\d|r1|qwq|qwen3|gemma-?4|gpt-oss|magistral|phi-4-reasoning)|think|reason/.test(m);
}

/** This model may think: its reply gets the allowance on top (a model here or on the network costs nothing more). */
export async function mayThink(brain: Brain, now = Date.now()): Promise<boolean> {
  return isLocal(brain) || nameThinks(brain.model) || (await knownThinker(brain, now));
}

/**
 * Does this brain think before it answers? Then the chat and the call show "Thinking…" until its reply arrives, and
 * the turn waits longer for it. Host-Caster AI and a ChatGPT plan reason; an OpenAI-compatible model when its name says
 * so or it was seen thinking. Claude thinks only when asked (it is not), the scripted brain and AI apps never.
 */
export async function thinksFirst(brain: Brain, now = Date.now()): Promise<boolean> {
  if (brain.kind === 'hostcaster' || brain.kind === 'chatgpt') return true;
  if (brain.kind !== 'openai') return false;
  return nameThinks(brain.model) || (await knownThinker(brain, now));
}

/** The answer shows the model thought: reasoning text, reasoning tokens counted, or a <think> block in the content. */
export function showsThinking(res: ThinkingSigns | undefined): boolean {
  const msg = res?.choices?.[0]?.message;
  const said = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  if (said(msg?.reasoning) || said(msg?.reasoning_content)) return true;
  if (Number(res?.usage?.completion_tokens_details?.reasoning_tokens ?? 0) > 0) return true;
  return typeof msg?.content === 'string' && /<think>|<\/think>/i.test(msg.content);
}

/** An empty answer cut off at the budget: the thoughts (shown or hidden) took it all. */
export function ranOutThinking(res: ThinkingSigns | undefined, text: string): boolean {
  return !text && res?.choices?.[0]?.finish_reason === 'length';
}

// ---- which models think (this session, and kv for a few days) -------------------------------------------------------

const thinkers = new Map<string, number>();
const kvKey = (k: string) => `ai:thinks:${k}`;

/** Does this model think (seen within THINKS_TTL_MS)? Checks this session, then kv. */
export async function knownThinker(brain: Brain, now = Date.now()): Promise<boolean> {
  const k = modelKey(brain);
  let at = thinkers.get(k);
  if (at === undefined) {
    at = (await kvGet<number>(kvKey(k)).catch(() => undefined))?.value ?? 0;
    thinkers.set(k, at);
  }
  return at > 0 && now - at < THINKS_TTL_MS;
}

/** Remembers that this model thinks (its next calls get the allowance). */
export function noteThinker(brain: Brain, now = Date.now()): void {
  const k = modelKey(brain);
  const at = thinkers.get(k) ?? 0;
  // written again once a day at most while it keeps thinking
  if (at && now - at < 86_400_000) return;
  thinkers.set(k, now);
  void kvSet(kvKey(k), now).catch(() => undefined);
}

/** The token budget to send: the reply's length, plus the allowance for a model known to think. */
export function tokenBudget(maxTokens: number, thinks: boolean): number {
  return thinks ? maxTokens + REASONING_ALLOWANCE : maxTokens;
}

/** The budget for the one try more after a model ran out while thinking (twice what it had, at least the allowance). */
export function roomierBudget(maxTokens: number, sent: number): number {
  return Math.min(16_384, Math.max(maxTokens + REASONING_ALLOWANCE, sent * 2));
}

/** Tests: forget which models think and which reasoning switch each server took. */
export async function resetThinkingMemory(): Promise<void> {
  thinkers.clear();
  await db.kv.where('id').startsWith('ai:thinks:').delete().catch(() => undefined);
}
