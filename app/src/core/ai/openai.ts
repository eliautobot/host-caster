// OpenAI-compatible chat completions: OpenAI, Grok, Gemini, OpenRouter, Groq, Mistral, DeepSeek, Together, Ollama,
// LM Studio, llama.cpp, vLLM and any custom server.
import type { Brain, GenerateRequest } from '../types';
import { getJson, joinUrl, postJson, ProviderError, type FetchOpts } from './http';
import { mayThink, noteThinker, ranOutThinking, roomierBudget, showsThinking, tokenBudget } from './thinking';

interface ChatResponse {
  choices?: { message?: { content?: string | null; reasoning_content?: string; reasoning?: string }; finish_reason?: string }[];
  usage?: { completion_tokens_details?: { reasoning_tokens?: number } };
}

/** Ollama's server (its default port, or the preset). */
export function isOllama(brain: Brain): boolean {
  return brain.preset === 'ollama' || /:11434(\/|$)/.test(brain.baseUrl ?? '');
}

export function headers(brain: Brain): Record<string, string> {
  const h: Record<string, string> = {};
  if (brain.apiKey) h.Authorization = `Bearer ${brain.apiKey}`;
  if (brain.preset === 'openrouter') {
    h['X-Title'] = 'Host-Caster';
    if (typeof location !== 'undefined' && location.origin.startsWith('http')) h['HTTP-Referer'] = location.origin;
  }
  return h;
}

const LOCAL_PRESETS = new Set(['ollama', 'lmstudio', 'llamacpp', 'vllm', 'jan', 'custom']);

/** A model on this device or the local network (Ollama, LM Studio ...): free to call, may need a cold load. */
export function isLocal(brain: Brain): boolean {
  if (brain.preset && LOCAL_PRESETS.has(brain.preset)) return true;
  return /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.)/.test(brain.baseUrl ?? '');
}

/** Removes reasoning blocks some local models print before the answer. */
export function stripThinking(text: string): string {
  // a block cut off at the token limit has no end tag: everything after its start is thinking
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*?<\/think>/i, '').replace(/<think>[\s\S]*$/i, '').trim();
}

export async function openaiChat(brain: Brain, req: GenerateRequest, opts: FetchOpts): Promise<string> {
  if (!brain.baseUrl) throw new ProviderError('This brain has no server address');
  const url = joinUrl(brain.baseUrl, 'chat/completions');
  // OpenAI's newer models only take max_completion_tokens; everyone else knows max_tokens.
  const tokenKey = brain.preset === 'openai' ? 'max_completion_tokens' : 'max_tokens';
  const want = req.maxTokens ?? 400;
  // a model that may think keeps thinking, with room for its thoughts on top of the reply's length
  // (a ping only checks the model answers: its budget stays exact, and a cut-off answer is answer enough)
  const thinks = !req.ping && (await mayThink(brain));
  const body: Record<string, unknown> = {
    model: brain.model,
    messages: [{ role: 'system', content: req.system }, ...req.messages],
    [tokenKey]: tokenBudget(want, thinks),
    stream: false,
  };
  if (brain.temperature !== undefined) body.temperature = brain.temperature;
  // JSON mode: cloud APIs handle it well; local servers either loop on it (Ollama + small models) or want a
  // json_schema instead (LM Studio). The prompt asks for JSON and the parser is tolerant, so skip it locally.
  if (req.json && !isLocal(brain)) body.response_format = { type: 'json_object' };
  let res = await postRefused<ChatResponse>(brain, url, body, opts);
  let choice = res.choices?.[0];
  if (showsThinking(res)) noteThinker(brain);
  // a thinking model that spent the whole budget thinking (its thoughts are not always sent back): once more with room
  if (!req.ping && ranOutThinking(res, stripThinking(choice?.message?.content ?? ''))) {
    noteThinker(brain);
    body[tokenKey] = roomierBudget(want, Number(body[tokenKey]) || want);
    res = await postJson<ChatResponse>(url, body, headers(brain), opts);
    choice = res.choices?.[0];
  }
  const text = stripThinking(choice?.message?.content ?? '');
  if (!text) {
    const thought = Boolean(choice?.message?.reasoning || choice?.message?.reasoning_content);
    throw new ProviderError(thought ? 'The model spent its answer thinking and ran out of room. Try again, or pick a faster model.' : 'The model returned an empty answer');
  }
  return text;
}

/**
 * Sends the request; a server that refuses a field it does not know (response_format, temperature) or loops in JSON
 * mode gets it again without that field, a few times at most. `refusal` sees each error
 * first (the agent's step turns a refusal of tools into its own error).
 */
export async function postRefused<T = ChatResponse>(brain: Brain, url: string, body: Record<string, unknown>, opts: FetchOpts, refusal?: (err: ProviderError) => void): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await postJson<T>(url, body, headers(brain), opts);
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      refusal?.(err);
      if (attempt >= 3) throw err;
      const named = err.status === 400 || err.status === 422;
      let changed = false;
      if (body.response_format && ((named && /response_format|json/i.test(err.message)) || /repeat|loop/i.test(err.message))) {
        delete body.response_format;
        changed = true;
      }
      if (named && /temperature/i.test(err.message) && body.temperature !== undefined) {
        delete body.temperature;
        changed = true;
      }
      if (!changed) throw err;
    }
  }
}

export async function openaiModels(brain: Brain, opts: FetchOpts): Promise<string[]> {
  if (!brain.baseUrl) throw new ProviderError('This brain has no server address');
  const res = await getJson<{ data?: { id: string }[]; models?: { name?: string; id?: string }[] }>(
    joinUrl(brain.baseUrl, 'models'),
    headers(brain),
    opts,
  );
  const ids = res.data?.map((m) => m.id) ?? res.models?.map((m) => m.id ?? m.name ?? '') ?? [];
  // Gemini prefixes ids with "models/"; chat completions accepts both.
  return [...new Set(ids.filter(Boolean).map((id) => id.replace(/^models\//, '')))].sort((a, b) => a.localeCompare(b));
}
