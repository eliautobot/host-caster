// One model turn with tools, for every brain kind: OpenAI-compatible and Anthropic on the device, everything else
// through the Host-Caster server (/api/ai/chat takes tools: OpenAI-compatible, Anthropic, Host-Caster AI, ChatGPT
// plan) or the desktop helper (ChatGPT plan on that computer). A model or server that does not take tools answers
// ToolsUnsupportedError; the loop then asks that brain the JSON way.
import { aiProxy, api, ApiError } from '../api';
import { helperRequest } from '../api/helper';
import { headers as anthropicHeaders, base as anthropicBase } from '../ai/anthropic';
import { isFallback } from '../ai/brains';
import { NoModelError } from '../ai/generate';
import { mergeSignal, postJson, ProviderError, joinUrl, type FetchOpts } from '../ai/http';
import { placePlanHere, planChatThroughDevice, planRouteHere, routed, routesItself } from '../ai/route';
import { backupFor } from '../ai/generate';
import { backupFailed, keepFirstReason, markFellBack } from '../ai/fallback';
import { noteAnswered } from '../ai/warmth';
import { postRefused, stripThinking } from '../ai/openai';
import { mayThink, noteThinker, ranOutThinking, roomierBudget, showsThinking, tokenBudget } from '../ai/thinking';
import { isDesktop } from '../native/desktop';
import type { AgentMessage, Brain, ToolCall, ToolSpec } from '../types';
import { toolMode } from './mode';

/**
 * The server took the model but not this many tools (or not this much of them): the turn is asked the JSON way, the
 * brain's mode is kept. `brain` = the brain that was asked (a backup when the device of the turn's brain is out of reach).
 */
export class TooManyToolsError extends Error {
  override name = 'TooManyToolsError';
  constructor(
    message: string,
    public brain?: Brain,
  ) {
    super(message);
  }
}

/** The model or its server does not take tools. `brain` = the brain that refused (a backup, or the turn's own). */
export class ToolsUnsupportedError extends Error {
  override name = 'ToolsUnsupportedError';
  constructor(
    message: string,
    public brain?: Brain,
  ) {
    super(message);
  }
}

export interface StepRequest {
  system: string;
  messages: AgentMessage[];
  tools?: ToolSpec[];
  maxTokens: number;
}

export interface StepResult {
  text: string;
  toolCalls: ToolCall[];
}

const TOOLS_REFUSED = /tool|function[_ ]call|functions? (are|is) not supported|does not support (tools|functions)/i;

let callSeq = 0;
const newId = () => `call_${Date.now().toString(36)}_${(callSeq++).toString(36)}`;

export function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  const s = String(raw ?? '').trim();
  if (!s) return {};
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ---- OpenAI-compatible on the device ------------------------------------------------------------------------------

interface OpenAIMessage {
  role: string;
  content?: string | null;
  tool_calls?: { id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
  tool_call_id?: string;
  reasoning?: string;
  reasoning_content?: string;
}

export function toOpenAIMessages(messages: AgentMessage[]): OpenAIMessage[] {
  return messages.map((m) => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    if (m.role === 'assistant' && 'toolCalls' in m && m.toolCalls.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

export function fromOpenAIToolCalls(message: OpenAIMessage | undefined): ToolCall[] {
  return (message?.tool_calls ?? [])
    .filter((c) => c?.function?.name)
    .slice(0, 8)
    .map((c) => ({ id: c.id || newId(), name: String(c.function!.name), args: parseArgs(c.function!.arguments) }));
}

async function openaiStep(brain: Brain, req: StepRequest, fo: FetchOpts): Promise<StepResult> {
  if (!brain.baseUrl) throw new ProviderError('This brain has no server address');
  const tokenKey = brain.preset === 'openai' ? 'max_completion_tokens' : 'max_tokens';
  // a model that may think keeps thinking, with room for its thoughts on top of the reply's length (core/ai/thinking.ts)
  const thinks = await mayThink(brain);
  const body: Record<string, unknown> = {
    model: brain.model,
    messages: [{ role: 'system', content: req.system }, ...toOpenAIMessages(req.messages)],
    [tokenKey]: tokenBudget(req.maxTokens, thinks),
    stream: false,
  };
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = 'auto';
  }
  if (brain.temperature !== undefined) body.temperature = brain.temperature;
  const url = joinUrl(brain.baseUrl, 'chat/completions');
  type Res = { choices?: { message?: OpenAIMessage; finish_reason?: string }[]; usage?: { completion_tokens_details?: { reasoning_tokens?: number } } };
  const toolsRefused = (err: ProviderError) => {
    if (req.tools?.length && (err.status === 400 || err.status === 404 || err.status === 422 || err.status === 500) && TOOLS_REFUSED.test(err.message)) {
      throw new ToolsUnsupportedError(err.message);
    }
  };
  let res = await postRefused<Res>(brain, url, body, fo, toolsRefused);
  if (showsThinking(res)) noteThinker(brain);
  let message = res.choices?.[0]?.message;
  const said = (m: OpenAIMessage | undefined) => stripThinking(typeof m?.content === 'string' ? m.content : '');
  // a thinking model that spent the whole budget thinking (no words, no tool calls): once more with room
  if (!(req.tools?.length && fromOpenAIToolCalls(message).length) && ranOutThinking(res, said(message))) {
    noteThinker(brain);
    body[tokenKey] = roomierBudget(req.maxTokens, Number(body[tokenKey]) || req.maxTokens);
    res = await postRefused<Res>(brain, url, body, fo, toolsRefused);
    message = res.choices?.[0]?.message;
  }
  const toolCalls = req.tools?.length ? fromOpenAIToolCalls(message) : [];
  return { text: said(message), toolCalls };
}

// ---- Anthropic on the device --------------------------------------------------------------------------------------

type AnthropicBlock = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: string };

export function toAnthropicMessages(messages: AgentMessage[]): { role: 'user' | 'assistant'; content: string | AnthropicBlock[] }[] {
  const out: { role: 'user' | 'assistant'; content: string | AnthropicBlock[] }[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const block: AnthropicBlock = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content || '(nothing)' };
      const last = out[out.length - 1];
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (m.role === 'assistant' && 'toolCalls' in m && m.toolCalls.length) {
      out.push({
        role: 'assistant',
        content: [...(m.content ? [{ type: 'text', text: m.content }] : []), ...m.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} }))],
      });
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  if (out[0]?.role !== 'user') out.unshift({ role: 'user', content: 'Go ahead.' });
  return out;
}

async function anthropicStep(brain: Brain, req: StepRequest, fo: FetchOpts): Promise<StepResult> {
  const body: Record<string, unknown> = { model: brain.model, max_tokens: req.maxTokens, system: req.system, messages: toAnthropicMessages(req.messages) };
  if (req.tools?.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  if (brain.temperature !== undefined) body.temperature = Math.min(1, brain.temperature);
  let res: { content?: AnthropicBlock[] };
  try {
    res = await postJson<{ content?: AnthropicBlock[] }>(joinUrl(anthropicBase(brain), 'v1/messages'), body, anthropicHeaders(brain), fo);
  } catch (err) {
    if (err instanceof ProviderError && req.tools?.length && err.status === 400 && TOOLS_REFUSED.test(err.message)) throw new ToolsUnsupportedError(err.message);
    throw err;
  }
  const blocks = res.content ?? [];
  return {
    text: blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim(),
    toolCalls: blocks.filter((b) => b.type === 'tool_use' && b.name).slice(0, 8).map((b) => ({ id: b.id || newId(), name: b.name!, args: parseArgs(b.input) })),
  };
}

// ---- dispatch ------------------------------------------------------------------------------------------------------

/** where a ChatGPT plan brain runs from here: this desktop app, the computer it is placed on, or the server (route.ts) */
const planVia = (brain: Brain) => (brain.kind === 'chatgpt' ? planRouteHere(brain, isDesktop, api.config?.chatgptPlan !== false) : undefined);
const viaHelper = (brain: Brain) => planVia(brain) === 'helper';
const viaDevice = (brain: Brain) => planVia(brain) === 'device';
const viaServer = (brain: Brain) => (brain.transport === 'server' && !routesItself('brain', brain)) || brain.kind === 'chatgpt' || brain.kind === 'hostcaster';

/** A model reached through the server that the server says takes no tools. */
const refused = (err: unknown) => err instanceof ApiError && err.code === 'tools_unsupported';
/**
 * The server takes fewer tools, or less of them, than this turn offers (tools_too_large; Host-Caster AI's size limit
 * with the tools' schemas; an older server's words): this turn goes the JSON way (not remembered).
 */
const tooMany = (err: unknown) =>
  err instanceof ApiError &&
  (err.code === 'tools_too_large' ||
    (err.status === 413 && err.code === 'included_prompt_too_long') ||
    (err.status === 400 && /tools must be a list of at most|tools are too large|tool schema is too large/i.test(err.message)));

export async function modelStep(brain: Brain, req: StepRequest, opts: FetchOpts = {}): Promise<StepResult> {
  try {
    const r = await stepWith(brain, req, opts);
    // a local model that answered is loaded (core/ai/warmth.ts)
    noteAnswered(brain);
    return r;
  } catch (err) {
    // the device it runs on cannot be reached: its backup takes the step when it can (core/ai/usable.ts)
    const fb = await backupFor(brain, err);
    if (!fb.brain) throw fb.skipped ? keepFirstReason(err, fb.skipped) : err;
    markFellBack('brain', brain.id);
    // a backup known to refuse tools is asked the JSON way at once (no request that is bound to fail)
    if (req.tools?.length && (await toolMode(fb.brain)) === 'json') throw new ToolsUnsupportedError(`${fb.brain.name} takes no tools`, fb.brain);
    try {
      const r = await stepWith(fb.brain, req, opts);
      noteAnswered(fb.brain);
      return r;
    } catch (err2) {
      // the backup refused the tools: the loop asks the JSON way (and remembers that for the backup, not this brain)
      if (err2 instanceof ToolsUnsupportedError || err2 instanceof TooManyToolsError) throw err2;
      throw backupFailed(err, fb.brain, err2);
    }
  }
}

async function stepWith(brain: Brain, req: StepRequest, opts: FetchOpts): Promise<StepResult> {
  if (isFallback(brain) || brain.kind === 'builtin') throw new NoModelError('No AI brain');
  if (brain.kind === 'connector') throw new NoModelError(`${brain.name} sends notes; it does not answer`);
  const fo: FetchOpts = { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 45_000 };
  try {
    if (viaHelper(brain)) {
      const r = await helperRequest<{ text: string; toolCalls?: ToolCall[] }>(
        'POST',
        '/api/ai/chat',
        { brain: { kind: brain.kind, model: brain.model }, system: req.system, messages: req.messages, tools: req.tools },
        { timeoutMs: fo.timeoutMs, signal: mergeSignal(fo) },
      );
      void placePlanHere(brain.id);
      return { text: r.text ?? '', toolCalls: r.toolCalls ?? [] };
    }
    // placed on another computer: the desktop app there runs it, tools as they are
    if (viaDevice(brain)) {
      const r = await planChatThroughDevice<{ text?: string; toolCalls?: ToolCall[] }>(brain, { system: req.system, messages: req.messages, tools: req.tools }, mergeSignal(fo));
      return { text: r.text ?? '', toolCalls: r.toolCalls ?? [] };
    }
    if (viaServer(brain)) {
      if (!api.session || !api.available) throw new ProviderError(`${brain.name} runs through your Host-Caster server, which is not reachable`);
      const r = await aiProxy.chat(
        { brainId: brain.id, system: req.system, messages: req.messages, tools: req.tools, maxTokens: req.maxTokens },
        { signal: mergeSignal(fo), brain: { ...brain, transport: 'server' } },
      );
      return { text: stripThinking(r.text ?? ''), toolCalls: r.toolCalls ?? [] };
    }
    // a model on one of the person's devices: its route (direct, or through that device)
    const ro = routed('brain', brain, fo);
    if (brain.kind === 'anthropic') return await anthropicStep(brain, req, ro);
    return await openaiStep(brain, req, ro);
  } catch (err) {
    if (req.tools?.length && refused(err)) throw new ToolsUnsupportedError((err as Error).message, brain);
    if (req.tools?.length && tooMany(err)) throw new TooManyToolsError((err as Error).message, brain);
    if (err instanceof ToolsUnsupportedError || err instanceof TooManyToolsError) err.brain ??= brain;
    throw err;
  }
}
