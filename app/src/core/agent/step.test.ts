// One model step with tools against a fake OpenAI-compatible server: thinking models get room for their thoughts, a
// refusal of tools is told apart from other errors.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REASONING_ALLOWANCE, knownThinker, resetThinkingMemory } from '../ai/thinking';
import type { Brain, ToolSpec } from '../types';
import { api } from '../api';
import { runAgent, toolMode, type KitTool } from './loop';
import type { ToolContext } from './tools';
import { modelStep, TooManyToolsError, ToolsUnsupportedError } from './step';

const brain = (patch: Partial<Brain> = {}): Brain => ({
  id: 'lm', name: 'LM Studio', kind: 'openai', preset: 'lmstudio', baseUrl: 'http://192.168.1.20:1234/v1', model: 'qwen3-8b', transport: 'device', createdAt: 0, updatedAt: 0, ...patch,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const tool: ToolSpec = { name: 'web_search', description: 'Search the web', parameters: { type: 'object', properties: { query: { type: 'string' } } } };
const req = { system: 'S', messages: [{ role: 'user' as const, content: 'U' }], tools: [tool], maxTokens: 50 };

function fakeServer(answer: (body: Record<string, unknown>, n: number) => Response) {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    return answer(body, bodies.length - 1);
  }));
  return bodies;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetThinkingMemory();
});

describe('model step: thinking models', () => {
  it('never asks a model not to think; a local model gets room for its thoughts on top of the reply', async () => {
    const bodies = fakeServer(() => json({ choices: [{ message: { content: 'Sure.' }, finish_reason: 'stop' }] }));
    expect((await modelStep(brain(), req)).text).toBe('Sure.');
    expect(bodies[0]).toMatchObject({ max_tokens: 50 + REASONING_ALLOWANCE, tool_choice: 'auto' });
    expect(bodies[0]!.reasoning_effort).toBeUndefined();
  });

  it('a cloud model not known to think that runs out thinking is asked again with room, remembered, and its next step gets the allowance', async () => {
    const cloud = brain({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-4-maverick', apiKey: 'k' });
    const bodies = fakeServer((b) =>
      Number(b.max_tokens) <= 50
        ? json({ choices: [{ message: { content: '', reasoning_content: 'thinking...' }, finish_reason: 'length' }] })
        : json({ choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"query":"rain"}' } }] }, finish_reason: 'tool_calls' }] }),
    );
    const r = await modelStep(cloud, req);
    expect(r.toolCalls).toEqual([{ id: 'c1', name: 'web_search', args: { query: 'rain' } }]);
    expect(bodies.map((b) => b.max_tokens)).toEqual([50, 50 + REASONING_ALLOWANCE]);
    expect(await knownThinker(cloud)).toBe(true);
    await modelStep(cloud, req);
    expect(bodies[2]!.max_tokens).toBe(50 + REASONING_ALLOWANCE);
  });

  it('tool calls cut at the budget are used as they are (no second request)', async () => {
    const bodies = fakeServer(() =>
      json({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{}' } }] }, finish_reason: 'length' }] }),
    );
    expect((await modelStep(brain(), req)).toolCalls).toHaveLength(1);
    expect(bodies).toHaveLength(1);
  });

  it('OpenAI reasoning models keep reasoning and get max_completion_tokens with the allowance from the first step', async () => {
    const gpt = brain({ preset: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', apiKey: 'k' });
    const bodies = fakeServer(() => json({ choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: 64 } } }));
    await modelStep(gpt, req);
    expect(bodies.map((b) => [b.reasoning_effort, b.max_completion_tokens])).toEqual([[undefined, 50 + REASONING_ALLOWANCE]]);
  });

  it('a refusal of tools is its own error', async () => {
    fakeServer(() => json({ error: { message: 'registry.ollama.ai/library/gemma does not support tools' } }, 400));
    await expect(modelStep(brain({ preset: 'ollama', baseUrl: 'http://192.168.1.20:11434/v1' }), req)).rejects.toBeInstanceOf(ToolsUnsupportedError);
  });
});

describe('model step: tools too large for the server', () => {
  const air: Brain = { id: 'air', name: 'Host-Caster AI', kind: 'hostcaster', model: 'hostcaster', transport: 'server', createdAt: 0, updatedAt: 0 };
  const signIn = () => {
    api.session = { kind: 'web', user: { id: 'u1', name: 'Sam', email: 's@example.com' } } as typeof api.session;
    api.available = true;
  };
  afterEach(() => {
    api.session = undefined;
    api.available = false;
  });
  /** the server: refuses any request with tools with `refusal`, answers the JSON way otherwise */
  function server(status: number, code: string, message: string) {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.tools) return json({ error: { code, message } }, status);
      return json({ text: '{"done": "Answered the JSON way."}' });
    }));
    return bodies;
  }

  it('tools_too_large, Host-Caster AI\'s 413 with tools and an older server\'s words are "too many tools"', async () => {
    signIn();
    server(400, 'tools_too_large', 'a tool schema is too large');
    await expect(modelStep(air, req)).rejects.toBeInstanceOf(TooManyToolsError);
    server(413, 'included_prompt_too_long', 'That request is too long for Host-Caster AI.');
    await expect(modelStep(air, req)).rejects.toBeInstanceOf(TooManyToolsError);
    server(400, 'invalid_request', 'a tool schema is too large');
    await expect(modelStep(air, req)).rejects.toBeInstanceOf(TooManyToolsError);
    // without tools a 413 is the conversation's own size: not a tools problem
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { code: 'included_prompt_too_long', message: 'That request is too long for Host-Caster AI.' } }, 413)));
    const err = await modelStep(air, { ...req, tools: undefined }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TooManyToolsError);
    expect((err as Error).message).toMatch(/too long/);
  });

  it('a lookup written the JSON way is never the answer, even when the turn ends on it or it comes on the last step', async () => {
    const plain = brain({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-4-maverick', apiKey: 'k' });
    fakeServer(() => json({ choices: [{ message: { content: '{"tool":"web_search","args":{}}' }, finish_reason: 'stop' }] }));
    const kit: KitTool[] = [{ spec: tool, run: async () => ({ ok: true, content: 'ok', what: 'searched' }) }];
    const task = { brain: plain, system: 'S', user: 'U', tools: [], kit, ctx: {} as ToolContext, maxCalls: 2, deadline: Date.now() + 20_000, answer: 'text' as const };
    // the turn ends on that tool (code speaks its result)
    expect((await runAgent({ ...task, maxSteps: 3, stopAfter: () => true })).text).toBe('');
    // one step only: no tools to run, and the JSON is still not the answer
    expect((await runAgent({ ...task, maxSteps: 1 })).text).toBe('');
  });

  it('the turn is answered the JSON way instead of failing, and the brain keeps its native mode', async () => {
    signIn();
    const bodies = server(413, 'tools_too_large', 'The tools are too large for Host-Caster AI with this conversation.');
    const kit: KitTool[] = [{ spec: tool, run: async () => ({ ok: true, content: 'ok', what: 'searched' }) }];
    const r = await runAgent({ brain: air, system: 'S', user: 'U', tools: [], kit, ctx: {} as ToolContext, maxSteps: 3, maxCalls: 2, deadline: Date.now() + 20_000, answer: 'text' });
    expect(r.text).toBe('Answered the JSON way.');
    expect(r.mode).toBe('json');
    expect(bodies.map((b) => Boolean(b.tools))).toEqual([true, false]);
    expect(await toolMode(air)).toBe('native');
  });
});
