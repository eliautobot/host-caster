// A local model that has to load first (LM Studio, Ollama: a minute or more for a big model on a slow machine): the
// chat or call wakes it without a backup, a turn has no time limit, and "Loading <model>…" shows only when the model's
// own server says it is not loaded (nothing is guessed). A failed turn says what really happened. A fake LM Studio
// answers the warm-up when told to and says whether the model is loaded.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Brain, Station } from '../types';

const turns: { deadline?: number; at: number }[] = [];
let turnAnswer: () => Promise<{ text: string; effects: never[] }> = async () => ({ text: 'Hey Sam, good to hear from you.', effects: [] });
vi.mock('../agent/kit/turn', () => ({
  agentTurn: vi.fn(async (input: { deadline?: number }) => {
    turns.push({ deadline: input.deadline, at: Date.now() });
    return turnAnswer();
  }),
}));
vi.mock('../context/context', async () => ({ buildContext: async () => (await import('../radio/fixtures')).packet(), summarize: () => undefined }));
vi.mock('../memory', async (orig) => ({ ...(await orig<typeof import('../memory')>()), learnFromWords: async () => undefined, noteSaid: async () => undefined }));

const { db } = await import('../db');
const { hosts, station: fixtureStation } = await import('../radio/fixtures');
const { hostsBrain } = await import('./brain');
const { resetWarmth, WARM_IDLE_MS } = await import('../ai/warmth');
const { warming } = await import('../ai/warm');
const { AI_DOWN_LINE } = await import('./phrases');

const lm: Brain = { id: 'lm', name: 'LM Studio', kind: 'openai', preset: 'lmstudio', baseUrl: 'http://192.168.1.20:1234/v1', model: 'mistral-small-24b', transport: 'device', createdAt: 0, updatedAt: 0 };
const cloud: Brain = { id: 'groq', name: 'Groq', kind: 'openai', preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'k', model: 'llama', transport: 'device', createdAt: 0, updatedAt: 0 };

/** the fake LM Studio: every chat waits until the model is loaded (load()); its model state says so meanwhile */
let load: () => void = () => undefined;
let isLoaded = false;
let loaded: Promise<void>;
/** what LM Studio's model state answers: its real state, or nothing (an older server: 404) */
let stateKnown = true;
const requests: { body: Record<string, unknown>; signal?: AbortSignal | null }[] = [];

async function setup(brain: Brain, mode: 'text' | 'voice' = 'text') {
  await db.brains.put(brain);
  const lineup = hosts(2).map((h) => ({ ...h, brainId: brain.id }));
  await db.hosts.bulkPut(lineup);
  const st = { ...fixtureStation(), id: 'st-cold', hostIds: lineup.map((h) => h.id) } as Station;
  await db.stations.put(st);
  return hostsBrain(st, mode, { focus: async () => undefined });
}

beforeEach(() => {
  resetWarmth();
  turns.length = 0;
  requests.length = 0;
  isLoaded = false;
  stateKnown = true;
  turnAnswer = async () => ({ text: 'Hey Sam, good to hear from you.', effects: [] });
  loaded = new Promise<void>((r) => (load = r));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    if (String(url).includes('/api/v0/models/')) {
      if (!stateKnown) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ state: isLoaded ? 'loaded' : 'not-loaded' }), { headers: { 'content-type': 'application/json' } });
    }
    requests.push({ body: JSON.parse(String(init.body)) as Record<string, unknown>, signal: init.signal });
    await loaded;
    isLoaded = true;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Ready.' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const signal = () => new AbortController().signal;

describe('a local model waking up', () => {
  it('the hosts start waking it at once (no backup); the turn has no time limit, and "Loading" shows because its server says so', async () => {
    const brain = await setup(lm);
    // the warm-up: one tiny request, this brain only
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.body).toMatchObject({ model: 'mistral-small-24b', max_tokens: 8 });
    expect(requests[0]!.body.reasoning_effort).toBeUndefined();
    expect(warming(lm)).toBe(true);
    const loading: string[] = [];
    const r = await brain.reply('hi there', [], { signal: signal(), onLookup: () => undefined, onLoading: (t) => loading.push(t) });
    expect(r.lines[0]!.text).toMatch(/good to hear from you/);
    // no deadline at all: the model takes as long as it needs
    expect(turns[0]!.deadline).toBeUndefined();
    await vi.waitFor(() => expect(loading).toEqual(['Loading mistral-small-24b…']));
    // one warm-up only, however often it is asked for
    brain.warm();
    expect(requests).toHaveLength(1);
    load();
    await vi.waitFor(() => expect(warming(lm)).toBe(false));
    // loaded (its server says so): nothing about loading
    await brain.reply('and the weather?', [], { signal: signal(), onLookup: () => undefined, onLoading: (t) => loading.push(t) });
    await new Promise((r) => setTimeout(r, 30));
    expect(loading).toHaveLength(1);
  });

  it('a server that does not say whether the model is loaded: nothing is claimed', async () => {
    stateKnown = false;
    const brain = await setup(lm);
    const loading: string[] = [];
    await brain.reply('hi', [], { signal: signal(), onLookup: () => undefined, onLoading: (t) => loading.push(t) });
    await new Promise((r) => setTimeout(r, 30));
    expect(loading).toEqual([]);
    load();
  });

  it('a turn that fails: what really happened is the notice; a chat gets no made-up host line, a call an honest one', async () => {
    turnAnswer = async () => {
      throw new Error('LM Studio could not be reached');
    };
    const chat = await setup(lm, 'text');
    const r = await chat.reply('hi there', [], { signal: signal(), onLookup: () => undefined });
    expect(r.lines).toEqual([]);
    expect(r.notice).toMatch(/did not answer \(LM Studio could not be reached\)/);
    const call = await setup(lm, 'voice');
    const v = await call.reply('hi there', [], { signal: signal(), onLookup: () => undefined });
    expect(v.lines.map((l) => l.text)).toEqual([AI_DOWN_LINE]);
    // the warm-up is not stopped by a turn that failed
    expect(requests.every((q) => !q.signal?.aborted)).toBe(true);
    load();
    await vi.waitFor(() => expect(warming(lm)).toBe(false));
  });

  it('the loaded record runs out after a while without answers (the server unloads idle models): woken again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const brain = await setup(lm);
    load();
    await vi.waitFor(() => expect(warming(lm)).toBe(false));
    await brain.reply('hello', [], { signal: signal(), onLookup: () => undefined });
    expect(requests).toHaveLength(1);
    vi.setSystemTime(Date.now() + WARM_IDLE_MS + 1000);
    brain.warm();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
  });

  it('a cloud brain is never woken, never asked whether it is loaded, and has no time limit either', async () => {
    const brain = await setup(cloud);
    const loading: string[] = [];
    await brain.reply('hi', [], { signal: signal(), onLookup: () => undefined, onLoading: (t) => loading.push(t) });
    expect(requests).toHaveLength(0);
    expect(loading).toEqual([]);
    expect(turns[0]!.deadline).toBeUndefined();
  });
});
