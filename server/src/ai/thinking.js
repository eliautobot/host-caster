// Thinking models (Gemma 4, Qwen3, DeepSeek R1, gpt-oss, OpenAI's reasoning models ...) think before they answer. Their
// thinking stays on and is never capped: nothing asks them not to think, and no max_tokens goes with a chat request
// (only the warm-up ping keeps its tiny budget). Answers stream (ai/stream.js), so the chat shows the model's own
// reasoning when it streams some, and a reasoning block printed into the reply is taken out of it here. The app does
// the same on the device (app/src/core/ai/stream.ts).

const LOCAL_PRESETS = new Set(['ollama', 'lmstudio', 'llamacpp', 'vllm', 'jan', 'custom']);
const PRIVATE_URL = /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.|\[?::1\]?)/;

/**
 * A model server on the user's machine or network: a local preset, or without a preset a private address. Such a
 * server gets no JSON mode (small local models loop on it) and no idle limit (a slow machine may take minutes).
 */
export const isLocal = (brain) => (brain.preset ? LOCAL_PRESETS.has(brain.preset) : PRIVATE_URL.test(String(brain.baseUrl ?? '')));

/** Reasoning blocks some models print before the answer (a block cut off at the end has no end tag). */
export const stripThinking = (text) =>
  String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^[\s\S]*?<\/think>/i, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
