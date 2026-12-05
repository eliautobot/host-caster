// OpenAI-compatible chat completions: OpenAI, Grok, Gemini, OpenRouter, Groq, Mistral, DeepSeek, Together, Ollama,
// LM Studio, llama.cpp, vLLM and any custom server.
import type { Brain, GenerateRequest } from '../types';
import { getJson, joinUrl, providerFetch, ProviderError, type FetchOpts } from './http';
import { isLocalAddress } from './local';
import { CLOUD_IDLE_MS, readChatCompletion, replyChars, StallError, watched, type StreamedChat } from './stream';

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
  const body: Record<string, unknown> = { messages: [{ role: 'system', content: req.system }, ...req.messages] };
  // JSON mode: cloud APIs handle it well; local servers either loop on it (Ollama + small models) or want a
  // json_schema instead (LM Studio). The prompt asks for JSON and the parser is tolerant, so skip it locally.
  if (req.json && !isLocal(brain)) body.response_format = { type: 'json_object' };
  // a ping (the warm-up) only checks the model answers: a tiny budget of its own; any other answer is never capped,
  // so a model thinks as long as it needs (the reply's length is held by the stream, a JSON answer by its prompt)
  if (req.ping) body[brain.preset === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = req.maxTokens;
  const r = await openaiStreamed(brain, body, { ...opts, ...(!req.json && !req.ping && req.maxTokens ? { replyChars: replyChars(req.maxTokens) } : {}) });
  if (!r.text) throw emptyAnswer(r);
  return r.text;
}

/** An answer with no words: the model thought and stopped (its own limit), or said nothing. */
export function emptyAnswer(r: Pick<StreamedChat, 'reasoning' | 'reasoningTokens'>): ProviderError {
  return new ProviderError(r.reasoning || r.reasoningTokens ? 'The model spent its answer thinking and gave no reply. Try again.' : 'The model returned an empty answer');
}

/**
 * One chat completion, streamed: `body` without model, stream or token limits (added here). What the model does goes to
 * opts.activity as it happens. A cloud provider that sends nothing for CLOUD_IDLE_MS has stalled; a model on this device,
 * the home network or a tailnet (its address says so) has no limit. A server that refuses a field it does not know (response_format, temperature,
 * streaming) or loops in JSON mode gets the request again without it; `refusal` sees each error first (the agent's
 * step turns a refusal of tools into its own error).
 */
export async function openaiStreamed(
  brain: Brain,
  body: Record<string, unknown>,
  opts: FetchOpts & { replyChars?: number; refusal?: (err: ProviderError) => void },
): Promise<StreamedChat> {
  if (!brain.baseUrl) throw new ProviderError('This brain has no server address');
  const url = joinUrl(brain.baseUrl, 'chat/completions');
  const sent: Record<string, unknown> = { model: brain.model, ...body, stream: true };
  if (brain.temperature !== undefined && sent.temperature === undefined) sent.temperature = brain.temperature;
  // OpenAI counts hidden reasoning in the usage it sends last
  if (brain.preset === 'openai') sent.stream_options = { include_usage: true };
  // a model on this device, the home network or a tailnet (by its address, whatever the preset): no limit at all
  const idle = isLocalAddress(brain.baseUrl) ? undefined : CLOUD_IDLE_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await watched(idle, opts.signal, brain.name || 'The model', async (signal, touch, stop) => {
        const startedAt = Date.now();
        const res = await providerFetch(
          url,
          { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers(brain) }, body: JSON.stringify(sent) },
          { ...opts, signal, stream: sent.stream === true },
        );
        touch();
        return readChatCompletion(res, { onActivity: opts.activity, replyChars: opts.replyChars, stop, startedAt }, touch);
      });
    } catch (err) {
      if (!(err instanceof ProviderError) || err instanceof StallError) throw err;
      opts.refusal?.(err);
      if (attempt >= 3) throw err;
      const named = err.status === 400 || err.status === 422;
      let changed = false;
      if (sent.response_format && ((named && /response_format|json/i.test(err.message)) || /repeat|loop/i.test(err.message))) {
        delete sent.response_format;
        changed = true;
      }
      if (named && /temperature/i.test(err.message) && sent.temperature !== undefined) {
        delete sent.temperature;
        changed = true;
      }
      if (named && /stream_options/i.test(err.message) && sent.stream_options) {
        delete sent.stream_options;
        changed = true;
      } else if (named && /stream/i.test(err.message) && sent.stream) {
        // a server that does not stream: the whole answer at once
        sent.stream = false;
        delete sent.stream_options;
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
