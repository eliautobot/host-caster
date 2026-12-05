// Responses API calls on a ChatGPT plan token: the model catalog and one streamed response read to the end.
// The plan route wants store false + stream true, instructions instead of system messages, and none of temperature,
// top_p, max_output_tokens, user, metadata ... Success is response.completed, nothing less. No total time limit: the
// answer may take as long as the model thinks; only a stream that sends nothing at all for CLOUD_IDLE_MS ends.
// Self-contained on purpose: the desktop app's local helper runs this file with only the few server files it stages
// (desktop/scripts/stage.mjs).
import { fromResponsesOutput } from '../ai/wire.js';
import { HttpError } from '../errors.js';
import { bodyShape, chatgptError, responsesError, upstreamCode } from './errors.js';

const MAX_TEXT = 1024 * 1024;
/** not one byte from ChatGPT for this long: the stream stalled (the window of ai/stream.js timing.cloudIdleMs) */
export const CLOUD_IDLE_MS = 120_000;

async function readJson(res) {
  const text = await res.text().catch(() => '');
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return { detail: text.slice(0, 200) };
  }
}

const requestIdOf = (res) => res.headers.get('x-request-id') ?? res.headers.get('openai-request-id') ?? undefined;

/** A failure with what the docs ask us to keep for diagnosis (status, body shape, code, request id). */
function failure(err, diag) {
  return Object.assign(err, { diag });
}

/** the app stopped waiting for this answer */
const clientGone = () => new HttpError(499, 'client_gone', 'The request was cancelled');

async function send(url, init, timeoutMs) {
  try {
    return await fetch(url, { ...init, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (err?.name === 'TimeoutError') throw failure(chatgptError.failed('ChatGPT took too long to answer.'), { status: 0 });
    throw failure(chatgptError.unavailable(), { status: 0 });
  }
}

/** GET /models: [{ slug, displayName }] in the server's order, only the ones meant for a picker. */
export async function listModels(apiBase, accessToken) {
  const res = await send(`${apiBase}/models`, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' } }, 15000);
  const body = await readJson(res);
  if (!res.ok) {
    throw failure(responsesError(res.status, body), { status: res.status, code: upstreamCode(body), shape: bodyShape(body), requestId: requestIdOf(res) });
  }
  if (!Array.isArray(body?.models)) throw chatgptError.failed('ChatGPT returned an unexpected model list.');
  return body.models
    .filter((m) => m && m.visibility === 'list' && typeof m.slug === 'string' && m.slug.trim())
    .map((m) => ({ slug: m.slug, displayName: typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name : m.slug }));
}

/** Server-sent events from a fetch body: yields parsed `data:` JSON objects; every chunk that comes calls `alive`. */
async function* sseEvents(body, alive) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    alive();
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + (buf[idx] === '\r' ? 4 : 2));
      const data = raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data || data === '[DONE]') continue;
      try {
        yield JSON.parse(data);
      } catch {
        throw chatgptError.failed('ChatGPT sent a broken response stream. Try again.');
      }
    }
  }
}

/**
 * One streamed response, read through its terminal event.
 * @param {string} apiBase
 * @param {string} accessToken
 * @param {{ model: string, instructions: string, input: { role: 'user'|'assistant'|'developer', content: string }[],
 *   reasoning?: { effort: string, summary?: string }, text?: object }} req
 * @param {{ signal?: AbortSignal, onEvent?: (e: object) => void, idleMs?: number }} [opts]
 *   signal: the app stopped waiting (whenGone): the request, or the answer streaming in, stops at once.
 *   onEvent: the app's stream: reply pieces ({ t: 'text' }), reasoning summary pieces ({ t: 'reasoning' }) and the
 *   tools called ({ t: 'tool' }) as they come.
 * @returns {Promise<{ text: string, model: string, usage?: object }>}
 */
export async function streamResponse(apiBase, accessToken, req, { signal: gone, onEvent, idleMs = CLOUD_IDLE_MS } = {}) {
  const body = {
    model: req.model,
    instructions: req.instructions,
    input: req.input.map((m) => (m.type ? m : { role: m.role, content: m.content })),
    store: false,
    stream: true,
    ...(req.tools?.length ? { tools: req.tools, tool_choice: 'auto', parallel_tool_calls: true } : {}),
    ...(req.reasoning ? { reasoning: req.reasoning } : {}),
    ...(req.text ? { text: req.text } : {}),
  };
  if (gone?.aborted) throw clientGone();
  // no total time limit: a watchdog ends the request only after idleMs without one byte; `gone` (whenGone) at once
  const ctl = new AbortController();
  let timer;
  let stalledOut = false;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalledOut = true;
      ctl.abort();
    }, idleMs);
  };
  const onGone = () => ctl.abort();
  gone?.addEventListener('abort', onGone, { once: true });
  /** why it stopped when the request broke: the app left, a stall (the app's stream knows it by its code), or `other` */
  const why = (other) => {
    if (gone?.aborted) return clientGone();
    if (stalledOut) {
      const err = onEvent
        ? new HttpError(504, 'timeout', `ChatGPT stopped answering (nothing came for ${Math.round(idleMs / 1000)} seconds). Try again.`)
        : chatgptError.failed('ChatGPT took too long to answer.');
      return failure(err, { status: 0 });
    }
    return other;
  };
  alive();
  try {
    let res;
    try {
      res = await fetch(`${apiBase}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: ctl.signal,
      });
    } catch {
      throw why(failure(chatgptError.unavailable(), { status: 0 }));
    }
    alive();
    const requestId = requestIdOf(res);
    if (!res.ok) {
      const errBody = await readJson(res);
      throw failure(responsesError(res.status, errBody), { status: res.status, code: upstreamCode(errBody), shape: bodyShape(errBody), requestId });
    }
    const type = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!res.body || (type && type !== 'text/event-stream')) {
      await res.body?.cancel().catch(() => undefined);
      throw failure(chatgptError.failed('ChatGPT did not answer with a response stream.'), { status: res.status, requestId });
    }
    let completed;
    let text;
    try {
      ({ completed, text } = await readEvents(res, req, { onEvent, alive, requestId }));
    } catch (err) {
      const stopped = why(undefined);
      if (stopped) throw stopped;
      if (err?.statusCode) throw err;
      throw failure(chatgptError.failed('The ChatGPT connection was interrupted. Try again.'), { status: res.status, requestId });
    } finally {
      res.body.cancel?.().catch?.(() => undefined);
    }
    if (!completed) throw failure(chatgptError.failed('The ChatGPT answer ended before it was complete. Try again.'), { status: res.status, requestId });
    if (!text) text = outputText(completed);
    const toolCalls = req.tools?.length ? fromResponsesOutput(completed.output) : [];
    return { text: text.trim(), ...(toolCalls.length ? { toolCalls } : {}), model: completed.model ?? req.model, ...(completed.usage ? { usage: completed.usage } : {}) };
  } finally {
    clearTimeout(timer);
    gone?.removeEventListener('abort', onGone);
  }
}

/**
 * Reads the event stream through its terminal event: the reply text (each delta to onEvent too), the reasoning summary
 * and the tools called (to onEvent). Returns the completed response, or none when the stream ended without one.
 */
async function readEvents(res, req, { onEvent, alive, requestId }) {
  let text = '';
  const parts = new Set();
  for await (const event of sseEvents(res.body, alive)) {
    if (event?.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      text += event.delta;
      if (text.length > MAX_TEXT) throw chatgptError.failed('ChatGPT answered with far too much text.');
      if (event.delta) onEvent?.({ t: 'text', d: event.delta });
    } else if ((event?.type === 'response.reasoning_summary_text.delta' || event?.type === 'response.reasoning_text.delta') && typeof event.delta === 'string') {
      // the model's reasoning as it shows it (a summary of it on ChatGPT); parts after the first start a paragraph
      const part = `${event.item_id ?? ''}:${event.summary_index ?? event.content_index ?? 0}`;
      const gap = !parts.has(part) && parts.size > 0 ? '\n\n' : '';
      parts.add(part);
      if (event.delta) onEvent?.({ t: 'reasoning', d: gap + event.delta });
    } else if (event?.type === 'response.output_item.added' && event.item?.type === 'function_call' && event.item.name) {
      if (req.tools?.length) onEvent?.({ t: 'tool', name: String(event.item.name) });
    } else if (event?.type === 'response.failed' || event?.type === 'error') {
      const detail = event.type === 'response.failed' ? event.response : event;
      throw failure(responsesError(0, detail), { status: res.status, code: upstreamCode(detail), shape: bodyShape(detail), requestId });
    } else if (event?.type === 'response.incomplete') {
      throw failure(chatgptError.failed('ChatGPT stopped before the answer was complete. Try again.'), { status: res.status, requestId });
    } else if (event?.type === 'response.completed') {
      return { completed: event.response ?? {}, text };
    }
  }
  return { completed: undefined, text };
}

/** Text from a completed response object (when no deltas were streamed). */
function outputText(response) {
  const out = Array.isArray(response?.output) ? response.output : [];
  return out
    .filter((o) => o?.type === 'message')
    .flatMap((o) => (Array.isArray(o.content) ? o.content : []))
    .filter((c) => c?.type === 'output_text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('');
}
