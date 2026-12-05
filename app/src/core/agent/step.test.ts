// One model step with tools against a fake OpenAI-compatible server: streamed, never capped (no token limit, no time
// limit for a local model), what the model does reported as it happens, a refusal of tools told apart from other errors.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelActivity } from '../ai/stream';
import type { Brain, ToolSpec } from '../types';
import { api } from '../api';
import { runAgent, toolMode, type KitTool } from './loop';
import type { ToolContext } from './tools';
import { modelStep, TooManyToolsError, ToolsUnsupportedError } from './step';

const brain = (patch: Partial<Brain> = {}): Brain => ({
  id: 'lm', name: 'LM Studio', kind: 'openai', preset: 'lmstudio', baseUrl: 'http://192.168.1.20:1234/v1', model: 'qwen3-8b', transport: 'device', createdAt: 0, updatedAt: 0, ...patch,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
/** a server-sent event stream of chat completion chunks */
const sse = (chunks: unknown[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('model step: streamed, never capped', () => {
  it('streams with no token limit and no reasoning switch; the reasoning, the tool and the reply are reported as they come', async () => {
    const bodies = fakeServer(() =>
      sse([
        { choices: [{ delta: { reasoning_content: 'The listener wants ' } }] },
        { choices: [{ delta: { reasoning_content: 'the weather.' } }] },
        { choices: [{ delta: { content: 'Let me check.' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'web_search', arguments: '{"que' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"rain"}' } }] }, finish_reason: 'tool_calls' }] },
      ]),
    );
    const seen: ModelActivity[] = [];
    const r = await modelStep(brain(), req, { activity: (a) => seen.push(a) });
    expect(bodies[0]).toMatchObject({ stream: true, tool_choice: 'auto' });
    for (const k of ['max_tokens', 'max_completion_tokens', 'reasoning_effort', 'reasoning']) expect(bodies[0]![k]).toBeUndefined();
    expect(r.toolCalls).toEqual([{ id: 'c1', name: 'web_search', args: { query: 'rain' } }]);
    expect(r.text).toBe('Let me check.');
    expect(r.thought?.text).toBe('The listener wants the weather.');
    expect(seen.map((a) => a.kind)).toEqual(['reasoning', 'reasoning', 'text', 'tool']);
  });

  it('a server that does not stream answers whole: read the same way', async () => {
    fakeServer(() => json({ choices: [{ message: { content: 'Sure.', reasoning_content: 'Easy one.' }, finish_reason: 'stop' }] }));
    const r = await modelStep(brain(), req);
    expect(r.text).toBe('Sure.');
    expect(r.thought?.text).toBe('Easy one.');
  });

  it('a server that refuses streaming is asked again without it', async () => {
    const bodies = fakeServer((b) => (b.stream ? json({ error: { message: 'stream is not supported' } }, 400) : json({ choices: [{ message: { content: 'Fine.' } }] })));
    expect((await modelStep(brain(), req)).text).toBe('Fine.');
    expect(bodies.map((b) => b.stream)).toEqual([true, false]);
  });

  it("the reply is held to its length at a sentence end (the stream is stopped); the reasoning never counts", async () => {
    const long = 'This is a sentence about the show. '.repeat(30);
    fakeServer(() => sse([{ choices: [{ delta: { reasoning_content: 'x'.repeat(5000) } }] }, ...long.match(/.{1,20}/g)!.map((p) => ({ choices: [{ delta: { content: p } }] }))]));
    const r = await modelStep(brain(), { ...req, tools: undefined });
    expect(r.text.length).toBeLessThanOrEqual(Math.round(50 * 4.5));
    expect(r.text.endsWith('.')).toBe(true);
    expect(r.thought?.text.length).toBe(5000);
  });

  it('OpenAI reasoning models: no token limit, usage asked for; hidden reasoning shows as reasoned time, not words', async () => {
    const gpt = brain({ preset: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', apiKey: 'k' });
    const bodies = fakeServer(() => sse([{ choices: [{ delta: { content: 'Done.' } }] }, { choices: [], usage: { completion_tokens_details: { reasoning_tokens: 64 } } }]));
    const r = await modelStep(gpt, req);
    expect(bodies[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(bodies[0]!.max_completion_tokens).toBeUndefined();
    expect(r.thought).toMatchObject({ text: '' });
    expect(typeof r.thought?.ms).toBe('number');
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
