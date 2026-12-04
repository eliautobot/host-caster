// A local model that has to load first (LM Studio, Ollama: 30 to 120 s for a big model): the chat or call wakes it
// without a backup, the turn waits longer and says the model is waking up, and a turn that still runs out of time
// says the model is loading while the warm-up keeps going. A fake LM Studio answers the warm-up when told to.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Brain, Station } from '../types';

const turns: { deadline: number; at: number }[] = [];
let turnAnswer: () => Promise<{ text: string; effects: never[] }> = async () => ({ text: 'Hey Sam, good to hear from you.', effects: [] });
vi.mock('../agent/kit/turn', () => ({
  agentTurn: vi.fn(async (input: { deadline: number }) => {
    turns.push({ deadline: input.deadline, at: Date.now() });
    return turnAnswer();
  }),
}));
vi.mock('../context/context', async () => ({ buildContext: async () => (await import('../radio/fixtures')).packet(), summarize: () => undefined }));
vi.mock('../memory', async (orig) => ({ ...(await orig<typeof import('../memory')>()), learnFromWords: async () => undefined, noteSaid: async () => undefined }));

const { db } = await import('../db');
const { hosts, station: fixtureStation } = await import('../radio/fixtures');
const { hostsBrain, THINKING_TEXT_DEADLINE_MS } = await import('./brain');
const { AgentTimeout } = await import('../agent/loop');
const { COLD_START_MS, resetWarmth, WARM_IDLE_MS } = await import('../ai/warmth');
const { warming } = await import('../ai/warm');
const { WAKING_LINE, WAKING_NOTICE } = await import('./phrases');

const lm: Brain = { id: 'lm', name: 'LM Studio', kind: 'openai', preset: 'lmstudio', baseUrl: 'http://192.168.1.20:1234/v1', model: 'mistral-small-24b', transport: 'device', createdAt: 0, updatedAt: 0 };
const cloud: Brain = { id: 'groq', name: 'Groq', kind: 'openai', preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'k', model: 'llama', transport: 'device', createdAt: 0, updatedAt: 0 };

/** the fake LM Studio: every request waits until the model is loaded (load()) */
let load: () => void = () => undefined;
let loaded: Promise<void>;
const requests: { body: Record<string, unknown>; signal?: AbortSignal | null }[] = [];

async function setup(brain: Brain) {
  await db.brains.put(brain);
  const lineup = hosts(2).map((h) => ({ ...h, brainId: brain.id }));
  await db.hosts.bulkPut(lineup);
  const st = { ...fixtureStation(), id: 'st-cold', hostIds: lineup.map((h) => h.id) } as Station;
  await db.stations.put(st);
  return hostsBrain(st, 'text', { focus: async () => undefined });
}

beforeEach(() => {
  resetWarmth();
  turns.length = 0;
  requests.length = 0;
  turnAnswer = async () => ({ text: 'Hey Sam, good to hear from you.', effects: [] });
  loaded = new Promise<void>((r) => (load = r));
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    requests.push({ body: JSON.parse(String(init.body)) as Record<string, unknown>, signal: init.signal });
    await loaded;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Ready.' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const signal = () => new AbortController().signal;

describe('a local model waking up', () => {
  it('the hosts start waking it at once (no backup), and the first turn waits longer and says so', async () => {
    const brain = await setup(lm);
    // the warm-up: one tiny request, this brain only (thinking left on: the budget is just a ping's)
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.body).toMatchObject({ model: 'mistral-small-24b', max_tokens: 8 });
    expect(requests[0]!.body.reasoning_effort).toBeUndefined();
    expect(warming(lm)).toBe(true);
    const waking: string[] = [];
    const t0 = Date.now();
    const r = await brain.reply('hi there', [], { signal: signal(), onLookup: () => undefined, onWaking: (w) => waking.push(w) });
    expect(r.lines[0]!.text).toMatch(/good to hear from you/);
    expect(waking).toEqual(['Waking up mistral-small-24b…']);
    expect(turns[0]!.deadline - t0).toBeGreaterThanOrEqual(COLD_START_MS - 1000);
    // one warm-up only, however often it is asked for
    brain.warm();
    expect(requests).toHaveLength(1);
    load();
    await vi.waitFor(() => expect(warming(lm)).toBe(false));
    // loaded: the next turn has the usual budget and no "waking up"
    const t1 = Date.now();
    await brain.reply('and the weather?', [], { signal: signal(), onLookup: () => undefined, onWaking: (w) => waking.push(w) });
    expect(waking).toHaveLength(1);
    expect(turns[1]!.deadline - t1).toBeLessThan(30_000);
  });

  it('a turn that runs out of time while the model loads: a clear message, and the warm-up keeps going', async () => {
    const brain = await setup(lm);
    turnAnswer = async () => {
      throw new AgentTimeout('Out of time');
    };
    const r = await brain.reply('hi there', [], { signal: signal(), onLookup: () => undefined });
    expect(r.lines.map((l) => l.text)).toEqual([WAKING_LINE]);
    expect(r.notice).toBe(WAKING_NOTICE);
    expect(requests[0]!.signal?.aborted).toBe(false);
    expect(warming(lm)).toBe(true);
    load();
    await vi.waitFor(() => expect(warming(lm)).toBe(false));
  });

  it('the loaded record runs out after a while without answers (the server unloads idle models)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const brain = await setup(lm);
    load();
    await vi.waitFor(() => expect(warming(lm)).toBe(false));
    const waking: string[] = [];
    await brain.reply('hello', [], { signal: signal(), onLookup: () => undefined, onWaking: (w) => waking.push(w) });
    expect(waking).toHaveLength(0);
    vi.setSystemTime(Date.now() + WARM_IDLE_MS + 1000);
    // idle too long: the next turn may wait for a load again, and wakes the model
    await brain.reply('still there?', [], { signal: signal(), onLookup: () => undefined, onWaking: (w) => waking.push(w) });
    expect(waking).toHaveLength(1);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
  });

  it('a brain that thinks first: shown thinking, and the turn gets time for its thoughts; one that does not: neither', async () => {
    const qwen: Brain = { ...cloud, id: 'or', preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'qwen/qwen3-235b-a22b' };
    const brain = await setup(qwen);
    const thinking: number[] = [];
    const t0 = Date.now();
    await brain.reply('what do you think?', [], { signal: signal(), onLookup: () => undefined, onThinking: (since) => thinking.push(since) });
    expect(thinking).toHaveLength(1);
    expect(thinking[0]!).toBeGreaterThanOrEqual(t0);
    expect(turns[0]!.deadline - t0).toBeGreaterThanOrEqual(THINKING_TEXT_DEADLINE_MS - 1000);
    const plain = await setup(cloud);
    const t1 = Date.now();
    await plain.reply('hi', [], { signal: signal(), onLookup: () => undefined, onThinking: (since) => thinking.push(since) });
    expect(thinking).toHaveLength(1);
    expect(turns[1]!.deadline - t1).toBeLessThan(30_000);
  });

  it('a cloud brain is never woken and never waits longer', async () => {
    const brain = await setup(cloud);
    const waking: string[] = [];
    const t0 = Date.now();
    await brain.reply('hi', [], { signal: signal(), onLookup: () => undefined, onWaking: (w) => waking.push(w) });
    expect(requests).toHaveLength(0);
    expect(waking).toEqual([]);
    expect(turns[0]!.deadline - t0).toBeLessThan(30_000);
  });
});
