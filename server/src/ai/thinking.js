// Thinking models (Gemma 4, Qwen3, DeepSeek R1, gpt-oss, OpenAI's reasoning models ...) think before they answer, and
// those thoughts count against max_tokens: a short budget ends with an empty answer. Their thinking stays on (nothing
// asks them not to think); it just never eats the reply: a model that may think (a local server, a name that thinks,
// or one seen thinking, per server and model in this process) gets the reply's length plus REASONING_ALLOWANCE, and
// one that runs out anyway is asked once more with room. The app does the same on the device (app/src/core/ai/thinking.ts).

/** tokens added to a thinking model's budget for its thoughts (the reply keeps the length the caller asked for) */
export const REASONING_ALLOWANCE = 2048;
/** a "this model thinks" verdict holds this long in this process, then the model is checked again */
export const THINKS_TTL_MS = 4 * 86_400_000;

const LOCAL_PRESETS = new Set(['ollama', 'lmstudio', 'llamacpp', 'vllm', 'jan', 'custom']);
const PRIVATE_URL = /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.|\[?::1\]?)/;

/** A model server on the user's machine or network: a local preset, or without a preset a private address. */
export const isLocal = (brain) => (brain.preset ? LOCAL_PRESETS.has(brain.preset) : PRIVATE_URL.test(String(brain.baseUrl ?? '')));
/** OpenAI's reasoning models: the o-series and gpt-5 onwards (gpt-4o and gpt-4.1 refuse reasoning_effort). */
export function isOpenAIReasoningModel(model) {
  const m = String(model ?? '').toLowerCase().replace(/^openai\//, '');
  if (/^gpt-5(\.\d+)?-chat/.test(m)) return false;
  return /^o\d/.test(m) || /^gpt-([5-9]|\d{2,})/.test(m);
}

const modelKey = (brain) => `${String(brain.baseUrl ?? brain.preset ?? '').replace(/\/+$/, '').toLowerCase()}|${String(brain.model ?? '').toLowerCase()}`;
/** per server and model: when it was last seen thinking */
const thinkers = new Map();

/** A model whose name says it thinks (reasoning families, or "think"/"reason" in the name). */
export function nameThinks(model) {
  const m = String(model ?? '').toLowerCase();
  if (isOpenAIReasoningModel(m)) return true;
  return /(^|[/:_.-])(deepseek-r\d|r1|qwq|qwen3|gemma-?4|gpt-oss|magistral|phi-4-reasoning)|think|reason/.test(m);
}

/** The answer shows the model thought: reasoning text, reasoning tokens counted, or a <think> block in the content. */
export function showsThinking(j) {
  const msg = j?.choices?.[0]?.message;
  const said = (v) => typeof v === 'string' && v.trim().length > 0;
  if (said(msg?.reasoning) || said(msg?.reasoning_content)) return true;
  if (Number(j?.usage?.completion_tokens_details?.reasoning_tokens ?? 0) > 0) return true;
  return typeof msg?.content === 'string' && /<think>|<\/think>/i.test(msg.content);
}

/** Was this model seen thinking (within THINKS_TTL_MS, in this process)? */
export function knownThinker(brain, now = Date.now()) {
  const at = thinkers.get(modelKey(brain));
  return Boolean(at && now - at < THINKS_TTL_MS);
}

/**
 * May this model think? A local server (any model may), a name that thinks, or one seen thinking: it gets the allowance
 * from its first call, so its thoughts never cut the reply short.
 */
export const mayThink = (brain, now = Date.now()) => isLocal(brain) || nameThinks(brain.model) || knownThinker(brain, now);

/** Remembers that this model thinks (its next calls get the allowance). */
export function noteThinker(brain, now = Date.now()) {
  thinkers.set(modelKey(brain), now);
}

/** The token budget to send: the reply's length, plus the allowance for a model that may think. */
export const tokenBudget = (maxTokens, thinks) => (thinks ? maxTokens + REASONING_ALLOWANCE : maxTokens);

/** The budget for the one try more after a model ran out while thinking (twice what it had, at least the allowance). */
export const roomierBudget = (maxTokens, sent) => Math.min(16_384, Math.max(maxTokens + REASONING_ALLOWANCE, sent * 2));

/** Reasoning blocks some models print before the answer (a block cut off at the limit has no end tag). */
export const stripThinking = (text) =>
  String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^[\s\S]*?<\/think>/i, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();

/** Tests: forget what this process learned. */
export function resetThinkingMemory() {
  thinkers.clear();
}
