// Thinking models keep thinking (nothing asks them not to), and their thoughts never eat the reply: a model that may
// think gets room for its thoughts on top of the reply's length (local models, names that say so, models seen
// thinking, remembered per server and model). A fake chat-completions server plays LM Studio and a few clouds.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Brain } from '../types';
import { generate } from './generate';
import { isOpenAIReasoningModel, knownThinker, mayThink, nameThinks, noteThinker, REASONING_ALLOWANCE, resetThinkingMemory, showsThinking, thinksFirst, THINKS_TTL_MS } from './thinking';

const brain = (patch: Partial<Brain> = {}): Brain => ({
  id: 'b1', name: 'LM Studio', kind: 'openai', preset: 'lmstudio', baseUrl: 'http://192.168.1.20:1234/v1', model: 'gemma-4-26b', transport: 'device', createdAt: 0, updatedAt: 0, ...patch,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const req = { system: 'S', messages: [{ role: 'user' as const, content: 'U' }], maxTokens: 30 };

/** A fake server: `answer` sees each request body and its number (from 0). */
function fakeServer(answer: (body: Record<string, unknown>, n: number) => Response) {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    return answer(body, bodies.length - 1);
  }));
  return bodies;
}

/** LM Studio as measured: thinks unless reasoning_effort is "none"; its thoughts count against max_tokens. */
function lmStudio(thoughtTokens = 314) {
  return fakeServer((b) => {
    const budget = Number(b.max_tokens);
    if (b.reasoning_effort === 'none') return json({ choices: [{ message: { content: 'Good evening.' }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: 0 } } });
    if (budget < thoughtTokens + 10) return json({ choices: [{ message: { content: '', reasoning_content: 'Hmm...' }, finish_reason: 'length' }], usage: { completion_tokens_details: { reasoning_tokens: budget } } });
    return json({ choices: [{ message: { content: 'Good evening.', reasoning_content: 'Hmm...' }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: thoughtTokens } } });
  });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetThinkingMemory();
});

describe('thinking stays on', () => {
  it('no brain is ever asked not to think (no reasoning switch in any request)', async () => {
    const bodies = fakeServer(() => json({ choices: [{ message: { content: 'Hi.' }, finish_reason: 'stop' }] }));
    for (const b of [
      brain({ preset: 'ollama', baseUrl: 'http://localhost:11434/v1' }),
      brain({ preset: 'lmstudio' }),
      brain({ preset: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.1', apiKey: 'k' }),
      brain({ preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-5-mini', apiKey: 'k' }),
    ])
      await generate(b, req);
    expect(bodies.every((x) => x.reasoning_effort === undefined && x.reasoning === undefined)).toBe(true);
  });

  it('LM Studio thinks and answers in one request: the reply keeps its length, the thoughts get their own room', async () => {
    const bodies = lmStudio();
    expect(await generate(brain(), req)).toBe('Good evening.');
    expect(bodies.map((b) => b.max_tokens)).toEqual([30 + REASONING_ALLOWANCE]);
  });

  it('models that may think: local ones, names that say so, and ones seen thinking', async () => {
    expect(await mayThink(brain())).toBe(true);
    expect(await mayThink(brain({ preset: 'together', baseUrl: 'https://api.together.xyz/v1', model: 'deepseek-ai/DeepSeek-R1' }))).toBe(true);
    expect(['qwen3-32b', 'google/gemma-4-26b-a4b-qat', 'gpt-oss-120b', 'magistral-medium', 'claude-sonnet-thinking', 'openai/gpt-5-mini', 'o4-mini'].every(nameThinks)).toBe(true);
    expect(['llama-4-maverick', 'mixtral-8x7b', 'gpt-4o-mini', 'gemma-3-27b'].some(nameThinks)).toBe(false);
    const cloud = brain({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-4-maverick' });
    expect(await mayThink(cloud)).toBe(false);
    noteThinker(cloud);
    expect(await mayThink(cloud)).toBe(true);
  });

  it('brains that think before they answer (shown "Thinking…", given more time)', async () => {
    const b = (patch: Partial<Brain>): Brain => ({ id: 'x', name: 'X', kind: 'openai', model: 'm', transport: 'device', createdAt: 0, updatedAt: 0, ...patch });
    expect(await thinksFirst(b({ kind: 'hostcaster', model: 'hostcaster' }))).toBe(true);
    expect(await thinksFirst(b({ kind: 'chatgpt', model: 'gpt-6.1-sol' }))).toBe(true);
    expect(await thinksFirst(b({ preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-r1' }))).toBe(true);
    expect(await thinksFirst(b({ preset: 'lmstudio', baseUrl: 'http://192.168.1.20:1234/v1', model: 'google/gemma-4-26b' }))).toBe(true);
    // a local model that does not say it thinks: plain dots until it is seen thinking
    const llama = b({ preset: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' });
    expect(await thinksFirst(llama)).toBe(false);
    await noteThinker(llama);
    expect(await thinksFirst(llama)).toBe(true);
    expect(await thinksFirst(b({ kind: 'anthropic', model: 'claude-haiku-5-5' }))).toBe(false);
    expect(await thinksFirst(b({ kind: 'builtin' }))).toBe(false);
    expect(await thinksFirst(b({ kind: 'connector', model: 'reasoner' }))).toBe(false);
  });

  it('knows OpenAI reasoning models by name', () => {
    expect(['gpt-5', 'gpt-5-mini', 'gpt-5.1', 'gpt-6.1-sol', 'o1', 'o3-mini', 'openai/o4-mini'].every(isOpenAIReasoningModel)).toBe(true);
  });
});

describe('thinking never eats the reply', () => {
  it('the first empty answer cut at the budget is asked again with room, and the model is remembered as thinking', async () => {
    // a cloud that ignores the switch and thinks anyway, its thoughts hidden
    const cloud = brain({ preset: 'together', baseUrl: 'https://api.together.xyz/v1', model: 'llama-4-maverick' });
    const bodies = fakeServer((b) =>
      Number(b.max_tokens) <= 30 ? json({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }) : json({ choices: [{ message: { content: '<think>plan</think>Hello there.' }, finish_reason: 'stop' }] }),
    );
    expect(await generate(cloud, req)).toBe('Hello there.');
    expect(bodies.map((b) => b.max_tokens)).toEqual([30, 30 + REASONING_ALLOWANCE]);
    expect(await knownThinker(cloud)).toBe(true);
    // from now on the reply's length plus the allowance, right away (one request)
    expect(await generate(cloud, { ...req, maxTokens: 60 })).toBe('Hello there.');
    expect(bodies.slice(2).map((b) => b.max_tokens)).toEqual([60 + REASONING_ALLOWANCE]);
  });

  it('reasoning tokens in the usage, reasoning text or a <think> block mark a model as thinking', async () => {
    expect(showsThinking({ choices: [{ message: { content: 'Hi' } }], usage: { completion_tokens_details: { reasoning_tokens: 27 } } })).toBe(true);
    expect(showsThinking({ choices: [{ message: { content: 'Hi', reasoning: 'so...' } }] })).toBe(true);
    expect(showsThinking({ choices: [{ message: { content: '<think>a</think>Hi' } }] })).toBe(true);
    expect(showsThinking({ choices: [{ message: { content: 'Hi', reasoning_content: '' } }], usage: { completion_tokens_details: { reasoning_tokens: 0 } } })).toBe(false);

    const cloud = brain({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'mixtral-8x7b' });
    const bodies = fakeServer(() => json({ choices: [{ message: { content: 'Hi.' }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: 120 } } }));
    await generate(cloud, req);
    await generate(cloud, req);
    expect(bodies.map((b) => b.max_tokens)).toEqual([30, 30 + REASONING_ALLOWANCE]);
  });

  it('the verdict is kept on the device for a few days, then the model is checked again', async () => {
    const b = brain({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'mixtral-8x7b' });
    const t0 = Date.now();
    noteThinker(b, t0);
    await vi.waitFor(async () => {
      // a fresh start of the app (this session's memory gone): kv still knows
      vi.resetModules();
      const fresh = await import('./thinking');
      expect(await fresh.knownThinker(b, t0 + 1000)).toBe(true);
    });
    expect(await knownThinker(b, t0 + THINKS_TTL_MS + 1)).toBe(false);
  });

  it('a cut-off <think> block with no end tag is not an answer', async () => {
    const bodies = fakeServer((b) =>
      Number(b.max_tokens) <= 30 ? json({ choices: [{ message: { content: '<think>Let me consider the listener' }, finish_reason: 'length' }] }) : json({ choices: [{ message: { content: 'Evening!' }, finish_reason: 'stop' }] }),
    );
    expect(await generate(brain({ preset: 'together', baseUrl: 'https://api.together.xyz/v1', model: 'llama-4-maverick' }), req)).toBe('Evening!');
    expect(bodies).toHaveLength(2);
  });
});
