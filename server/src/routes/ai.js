// POST /api/ai/chat and /api/ai/models: OpenAI-compatible chat completions and Anthropic Messages, with the key
// from the user's secrets, ChatGPT plan brains (chatgpt/service.js) and Host-Caster AI (online/included). Two ways to
// answer: the whole answer in one JSON object (the radio, older apps), or with stream: true the answer as it is
// written, one NDJSON line per piece (ai/stream.js), like any agent harness.
//
// No caps on thinking and no fixed time limits, in both ways: no max_tokens goes to an OpenAI-compatible server (the
// warm-up ping excepted), a cloud provider is given up only after timing.cloudIdleMs without one byte, and a server on
// a private or loopback address gets no limit at all (only the app going away stops it).
import { whenGone } from '../gone.js';
import { requireUser } from '../auth/session.js';
import { HttpError } from '../errors.js';
import { checkUrl } from '../net/egress.js';
import { jsonOf, userRequest } from '../net/http.js';
import { fromAnthropicContent, fromOpenAIToolCalls, readMessages, readTools, toAnthropicMessages, toAnthropicTools, toOpenAIMessages, toOpenAITools, TOOLS_REFUSED } from '../ai/wire.js';
import { isLocal, stripThinking } from '../ai/thinking.js';
import { dialUser, emptyAnswer, isEventStream, MAX_ERROR_BODY, MAX_JSON_BODY, ndjsonReply, readChatStream, reasoningTokensOf, sseEvents, stalled } from '../ai/stream.js';
import { joinUrl, resolveBrain, upstreamError, upstreamMessage } from './providers.js';

/** The model (or its server) does not take tools: the app asks it the JSON way from then on. */
export const toolsUnsupported = (name) => new HttpError(400, 'tools_unsupported', `${name || 'This model'} cannot look things up with tools`);

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';

const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => p?.text ?? '').join('') : '';

const anthropicBase = (brain) => String(brain.baseUrl || ANTHROPIC_BASE).replace(/\/+$/, '').replace(/\/v1$/, '');

/** OpenAI's own API: it reports usage in a stream only when asked to. */
const isOpenAIApi = (brain) => brain.preset === 'openai' || /^https:\/\/api\.openai\.com(\/|$)/i.test(String(brain.baseUrl ?? ''));

/** An error answer read for its message (upstreamMessage / upstreamError take { status, body }). */
const failedAnswer = async (res) => ({ status: res.status, body: await res.read(MAX_ERROR_BODY).catch(() => Buffer.alloc(0)) });

/** A whole chat completion (JSON mode, or a server that answers JSON when asked to stream). */
function openaiWhole(j, brain, req) {
  const choice = j?.choices?.[0];
  if (!choice) throw new HttpError(502, 'upstream_error', 'The model returned no choices');
  const content = textOf(choice.message?.content);
  const text = stripThinking(content);
  const toolCalls = req.tools ? fromOpenAIToolCalls(choice.message) : [];
  if (toolCalls.length) return { text, toolCalls, model: j.model ?? brain.model, usage: j.usage };
  if (!text) {
    const thought = Boolean(choice.message?.reasoning || choice.message?.reasoning_content) || reasoningTokensOf(j.usage) > 0 || /<think>/i.test(content);
    // the warm-up's tiny budget went to its thoughts
    if (req.ping && thought) throw new HttpError(502, 'upstream_error', 'The model spent its answer thinking and ran out of room. Try again, or pick a faster model.');
    throw new HttpError(502, 'upstream_error', emptyAnswer('The model', { thought, finish: choice.finish_reason }));
  }
  return { text, model: j.model ?? brain.model, usage: j.usage };
}

/** A streamed chat completion: the pieces go to req.onEvent as they come. */
async function openaiStreamed(res, brain, req) {
  const r = await readChatStream(sseEvents(res.chunks()), req.onEvent, { tools: Boolean(req.tools), who: brain.name || 'The model' });
  const text = stripThinking(r.content);
  const model = r.model ?? brain.model;
  if (r.toolCalls.length) return { text, toolCalls: r.toolCalls, model, usage: r.usage };
  if (!text) {
    const thought = r.reasoned || reasoningTokensOf(r.usage) > 0 || /<think>/i.test(r.content);
    throw new HttpError(502, 'upstream_error', emptyAnswer('The model', { thought, finish: r.finish }));
  }
  return { text, model, usage: r.usage };
}

/**
 * One answer from an OpenAI-compatible server. req.onEvent set: streamed (the pieces go to it as they come);
 * req.onReady: called once the address is checked, right before the provider is asked.
 */
async function openaiChat(ctx, brain, req) {
  const url = joinUrl(brain.baseUrl, 'chat/completions');
  const who = brain.name || 'The model';
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (brain.apiKey) headers.authorization = `Bearer ${brain.apiKey}`;
  const streamed = Boolean(req.onEvent);
  const body = {
    model: brain.model,
    messages: [{ role: 'system', content: req.system }, ...toOpenAIMessages(req.messages)],
    stream: streamed,
  };
  // thinking is never capped: no max_tokens, except for the warm-up ping (it only checks the model answers)
  if (req.ping) body.max_tokens = req.maxTokens;
  if (streamed && isOpenAIApi(brain)) body.stream_options = { include_usage: true };
  if (req.tools) {
    body.tools = toOpenAITools(req.tools);
    body.tool_choice = 'auto';
  }
  const temperature = req.temperature ?? brain.temperature;
  if (typeof temperature === 'number') body.temperature = temperature;
  // JSON mode: cloud APIs handle it; local servers loop on it (Ollama + small models: "token repeat limit") or want a
  // json_schema (LM Studio). The prompt asks for JSON and the app's parser is tolerant, so skip it locally.
  if (req.json && !isLocal(brain) && !req.tools) body.response_format = { type: 'json_object' };

  const target = await checkUrl(url, ctx.egress, ctx.resolver);
  await req.onReady?.();
  // Providers differ: some refuse stream_options or streaming, newer OpenAI models want max_completion_tokens, some
  // servers reject response_format or temperature. Adjust and retry on an error that names the field.
  let unstreamed = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    // the app gave up (whenGone): no more tries, and the one running stops
    const res = await dialUser(ctx, url, {
      headers,
      body: JSON.stringify(body),
      target,
      signal: req.signal,
      ...(streamed ? { stall: () => stalled(who) } : {}),
    });
    if (res.status >= 200 && res.status < 300) {
      if (body.stream && isEventStream(res.type)) return openaiStreamed(res, brain, req);
      // asked for the whole answer, or a server that answers JSON even when asked to stream
      return openaiWhole(jsonOf({ body: await res.read(MAX_JSON_BODY) }), brain, req);
    }
    const failed = await failedAnswer(res);
    const msg = upstreamMessage(failed, '').toLowerCase();
    const named = res.status === 400 || res.status === 422;
    if (named && body.stream_options && msg.includes('stream_options')) {
      delete body.stream_options;
    } else if (named && body.stream && !unstreamed && /\bstream/.test(msg)) {
      // a server that does not stream: once more for the whole answer (the done line carries it)
      body.stream = false;
      delete body.stream_options;
      unstreamed = true;
    } else if (req.tools && (named || res.status === 404 || res.status === 500) && TOOLS_REFUSED.test(msg)) {
      throw toolsUnsupported(brain.name);
    } else if (named && msg.includes('max_tokens') && body.max_tokens !== undefined) {
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
    } else if (((named && msg.includes('response_format')) || /repeat|loop/.test(msg)) && body.response_format) {
      delete body.response_format;
    } else if (named && msg.includes('temperature') && body.temperature !== undefined) {
      delete body.temperature;
    } else {
      throw upstreamError(failed, who);
    }
  }
  throw new HttpError(502, 'upstream_error', 'The model kept rejecting the request');
}

/**
 * Anthropic Messages, asked for the whole answer (thinking is not turned on there; Anthropic requires max_tokens, so
 * the request's maxTokens goes along). In stream mode the done line carries it.
 */
async function anthropicChat(ctx, brain, req) {
  if (!brain.apiKey) throw new HttpError(400, 'missing_key', 'Add your Anthropic API key first');
  const messages = toAnthropicMessages(req.messages);
  const extraSystem = req.messages.filter((m) => m.role === 'system').map((m) => m.content);
  const system = [req.system, ...extraSystem, req.json && !req.tools ? 'Reply with one JSON object only, no prose, no code fences.' : '']
    .filter(Boolean)
    .join('\n\n');
  const body = { model: brain.model, max_tokens: req.maxTokens, system, messages };
  if (req.tools) body.tools = toAnthropicTools(req.tools);
  const temperature = req.temperature ?? brain.temperature;
  if (typeof temperature === 'number') body.temperature = Math.min(1, temperature);
  const url = `${anthropicBase(brain)}/v1/messages`;
  const target = await checkUrl(url, ctx.egress, ctx.resolver);
  await req.onReady?.();
  const res = await dialUser(ctx, url, {
    headers: { 'content-type': 'application/json', 'x-api-key': brain.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
    body: JSON.stringify(body),
    target,
    signal: req.signal,
    ...(req.onEvent ? { stall: () => stalled(brain.name || 'Claude') } : {}),
  });
  if (res.status < 200 || res.status >= 300) {
    const failed = await failedAnswer(res);
    if (req.tools && res.status === 400 && TOOLS_REFUSED.test(upstreamMessage(failed, ''))) throw toolsUnsupported(brain.name);
    throw upstreamError(failed, brain.name || 'Claude');
  }
  const j = jsonOf({ body: await res.read(MAX_JSON_BODY) });
  const { text, toolCalls } = fromAnthropicContent(j?.content);
  return { text, ...(toolCalls.length ? { toolCalls } : {}), model: j?.model ?? brain.model, usage: j?.usage };
}

async function listModels(ctx, brain) {
  if (brain.kind === 'anthropic') {
    const res = await userRequest(ctx, `${anthropicBase(brain)}/v1/models?limit=100`, {
      headers: { 'x-api-key': brain.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
    });
    if (res.status !== 200) throw upstreamError(res, brain.name || 'Claude');
    return (jsonOf(res)?.data ?? []).map((m) => m.id).filter(Boolean);
  }
  const headers = brain.apiKey ? { authorization: `Bearer ${brain.apiKey}` } : {};
  const res = await userRequest(ctx, joinUrl(brain.baseUrl, 'models'), { headers });
  if (res.status !== 200) throw upstreamError(res, brain.name || 'The provider');
  const j = jsonOf(res);
  const list = Array.isArray(j) ? j : (j?.data ?? j?.models ?? []);
  return list.map((m) => (typeof m === 'string' ? m : (m.id ?? m.name))).filter(Boolean).sort();
}

export async function aiRoutes(app) {
  const ctx = app.egressCtx;

  /**
   * One answer from the brain. `live` in stream mode: onReady() once everything is checked (the 200 goes out then),
   * onEvent(e) for each piece. Without it, the whole answer as today.
   */
  async function answer(user, brain, body, signal, live = {}) {
    if (brain.kind === 'chatgpt') {
      // the signed-in user's own ChatGPT plan (never another user's: the session picks the account)
      if (!brain.model) throw new HttpError(400, 'invalid_brain', 'Pick a model first');
      return app.chatgpt.chat(
        user.id,
        {
          model: brain.model,
          system: String(body?.system ?? ''),
          messages: readMessages(body),
          tools: readTools(body),
          json: body?.json === true,
          force: body?.force === true,
        },
        { signal, ...live },
      );
    }
    if (brain.kind === 'hostcaster') {
      // online edition: Host-Caster AI, included with the plan (the server picks the model, the platform key pays)
      if (!app.included) throw new HttpError(400, 'unsupported_brain', 'Host-Caster AI is only on the Host-Caster online service');
      return app.included.chat(
        user.id,
        {
          system: String(body?.system ?? ''),
          messages: readMessages(body),
          tools: readTools(body),
          json: body?.json === true,
          // (no maxTokens: the model's answer and thinking are not capped)
          temperature: typeof body?.temperature === 'number' ? body.temperature : undefined,
        },
        { signal, ...live },
      );
    }
    if (brain.kind !== 'openai' && brain.kind !== 'anthropic') {
      throw new HttpError(400, 'unsupported_brain', 'This brain does not run on the server');
    }
    if (brain.kind === 'openai' && !brain.baseUrl) throw new HttpError(400, 'invalid_brain', 'The brain has no address');
    if (!brain.model) throw new HttpError(400, 'invalid_brain', 'Pick a model first');
    const chatReq = {
      system: String(body?.system ?? ''),
      messages: readMessages(body),
      tools: readTools(body),
      json: body?.json === true,
      // Anthropic requires a length; the warm-up ping keeps its tiny budget; nothing else is capped
      maxTokens: Math.max(1, Math.min(8192, Number(body?.maxTokens ?? 600))),
      temperature: typeof body?.temperature === 'number' ? body.temperature : undefined,
      // a warm-up: it only checks the model answers, so its budget stays exact
      ping: body?.ping === true,
      // the app stopped waiting (it gave up, the listener moved on, it has enough): the provider call stops, no more tries
      signal,
      ...live,
    };
    return brain.kind === 'anthropic' ? anthropicChat(ctx, brain, chatReq) : openaiChat(ctx, brain, chatReq);
  }

  app.post('/api/ai/chat', async (req, reply) => {
    const user = requireUser(req);
    const brain = resolveBrain(app, user.id, req.body);
    const signal = whenGone(reply);
    if (req.body?.stream !== true) return answer(user, brain, req.body, signal);

    // stream mode: anything that fails before the 200 (sign-in, brain, plan, budget, address) is a normal JSON error
    const out = ndjsonReply(reply);
    try {
      const result = await answer(user, brain, req.body, signal, { onReady: () => out.open(), onEvent: (e) => out.event(e) });
      out.open();
      out.done(result);
    } catch (err) {
      if (!out.opened) throw err;
      const status = err?.statusCode ?? 500;
      if (err?.code !== 'client_gone' && status >= 500) req.log.warn({ code: err?.code, status }, err?.message);
      out.fail(err);
    }
    return reply;
  });

  app.post('/api/ai/decision', { bodyLimit: 32000 }, async (req, reply) => {
    const user = requireUser(req);
    if (!app.included) throw new HttpError(503,'included_off','Bundled decisions need Host-Caster Online.');
    return app.included.decide(user.id,req.body,whenGone(reply));
  });

  app.post('/api/ai/models', async (req) => {
    const user = requireUser(req);
    const brain = resolveBrain(app, user.id, req.body);
    if (brain.kind === 'chatgpt') return { models: (await app.chatgpt.models(user.id)).map((m) => m.slug) };
    if (brain.kind === 'hostcaster') return { models: app.included ? ['hostcaster'] : [] };
    if (brain.kind !== 'openai' && brain.kind !== 'anthropic') return { models: [] };
    if (brain.kind === 'openai' && !brain.baseUrl) throw new HttpError(400, 'invalid_brain', 'The brain has no address');
    return { models: await listModels(ctx, brain) };
  });
}
