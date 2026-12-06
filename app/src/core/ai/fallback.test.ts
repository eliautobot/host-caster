// Contract sections 2c and 5: the per-device choice (always) and the provider's fallback when the device it runs on
// cannot be reached, for brains (generate, resolveBrain) and voices (speak).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, initDb, saveSettings, STARTER_HOSTS } from '../db';
import type { Brain, Host, VoiceProvider } from '../types';
import { speak } from '../voice/voice';
import { resolveBrain, FALLBACK_BRAIN } from './brains';
import { setThisDevice } from './choices';
import { api, setLastPlan, type BillingStatus } from '../api';
import { runAgent, toolMode, type KitTool } from '../agent/loop';
import type { ToolContext } from '../agent/tools';
import { modelStep } from '../agent/step';
import { generate } from './generate';
import { resetRouteMemory, RouteError, setModelLinks } from './route';
import { clearModelStatuses, modelStatus } from './status';

vi.mock('../player', () => ({ player: { playVoice: vi.fn() } }));

const T = 1000;
const pcBrain: Brain = { id: 'ollama', name: 'Ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'gemma3', transport: 'device', runsOn: { deviceId: 'pc' }, fallbackId: 'groq', createdAt: T, updatedAt: T };
const groq: Brain = { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'gk', model: 'llama', transport: 'device', createdAt: T, updatedAt: T };
const kokoro: VoiceProvider = { id: 'kokoro', name: 'Kokoro', kind: 'openai-compatible', baseUrl: 'http://localhost:8880/v1', model: 'kokoro', transport: 'device', runsOn: { deviceId: 'pc' }, createdAt: T, updatedAt: T };
const cloudVoice: VoiceProvider = { id: 'openai-v', name: 'OpenAI voices', kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', transport: 'device', createdAt: T, updatedAt: T };

let pcOnline = false;
const cloudCalls: string[] = [];

beforeEach(async () => {
  await db.delete();
  await initDb();
  await db.brains.bulkPut([pcBrain, groq]);
  await db.voices.bulkPut([kokoro, cloudVoice]);
  pcOnline = false;
  cloudCalls.length = 0;
  resetRouteMemory();
  clearModelStatuses();
  setThisDevice('phone');
  setModelLinks({
    me: () => 'phone',
    deviceName: () => 'Studio PC',
    online: () => pcOnline,
    fetch: async (_d, p) => new Response(p.kind === 'voice' ? new Uint8Array([9, 9, 9]) : JSON.stringify({ choices: [{ message: { content: 'from the PC' } }] })),
  });
  vi.stubGlobal('fetch', async (url: string) => {
    cloudCalls.push(String(url));
    if (String(url).includes('audio/speech')) return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'audio/mpeg' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'from Groq' } }] }));
  });
});

afterEach(() => {
  setModelLinks(undefined);
  setThisDevice(undefined);
  vi.unstubAllGlobals();
});

const req = { system: 's', messages: [{ role: 'user' as const, content: 'hi' }], maxTokens: 20 };

describe('fallback when the PC cannot be reached', () => {
  it('the brain: its fallback answers, the status says it fell back; PC back: the PC answers', async () => {
    expect(await generate(pcBrain, req)).toBe('from Groq');
    expect(cloudCalls[0]).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(modelStatus('brain', 'ollama')).toMatchObject({ state: 'device-offline', fellBack: true });
    pcOnline = true;
    expect(await generate(pcBrain, req)).toBe('from the PC');
    expect(modelStatus('brain', 'ollama')).toMatchObject({ state: 'ok', route: 'via-device' });
  });

  it('no fallback set: the RouteError reaches the radio (the scripted lines stand in)', async () => {
    await expect(generate({ ...pcBrain, fallbackId: undefined }, req)).rejects.toBeInstanceOf(RouteError);
  });

  it('a model error is not a reason to fall back', async () => {
    pcOnline = true;
    setModelLinks({ me: () => 'phone', deviceName: () => 'Studio PC', online: () => true, fetch: async () => new Response('{"error":{"message":"no such model"}}', { status: 404 }) });
    await expect(generate(pcBrain, req)).rejects.toThrow(/no such model/);
    expect(cloudCalls).toHaveLength(0);
  });

  it('the voice: its fallback speaks (with its own voice name); none: the RouteError (the device voice reads it)', async () => {
    const host: Host = { ...STARTER_HOSTS[0]!, id: 'h1', createdAt: T, updatedAt: T, voice: { ...STARTER_HOSTS[0]!.voice, voiceProviderId: 'kokoro', voiceId: 'af_heart' } };
    await expect(speak(host, 'Hello')).rejects.toBeInstanceOf(RouteError);
    await db.voices.put({ ...kokoro, fallbackId: 'openai-v' });
    const clip = await speak(host, 'Hello');
    expect(clip.kind).toBe('audio');
    expect(cloudCalls.at(-1)).toBe('https://api.openai.com/v1/audio/speech');
    await db.voices.put({ ...kokoro, fallbackId: 'device' });
    expect(await speak(host, 'Hello')).toMatchObject({ kind: 'device', voiceId: '' });
  });
});

describe('a backup the person cannot use right now is never asked', () => {
  const hcAI: Brain = { id: 'hc', name: 'Host-Caster AI', kind: 'hostcaster', model: 'hostcaster', transport: 'server', createdAt: T, updatedAt: T };
  const plus: Brain = { id: 'gpt', name: 'ChatGPT', kind: 'chatgpt', model: 'gpt-5', transport: 'server', createdAt: T, updatedAt: T };
  const plan = (brain: boolean, extra: Partial<BillingStatus> = {}): BillingStatus =>
    ({ enabled: true, freePlan: false, plan: brain ? 'brain' : 'voice', status: 'active', includes: { brain, voices: true }, cancelAtPeriodEnd: false, plans: [], meters: {}, ...extra }) as BillingStatus;
  const signIn = () => {
    api.session = { kind: 'web', user: { id: 'u1', name: 'Sam', email: 's@example.com' } } as typeof api.session;
    api.available = true;
    api.config = { edition: 'online' } as typeof api.config;
  };
  /** the device's own reason (no backup at all) */
  const reason = async () => ((await generate({ ...pcBrain, fallbackId: undefined }, req).catch((e: Error) => e)) as Error).message;

  beforeEach(async () => {
    await db.brains.bulkPut([hcAI, plus]);
  });
  afterEach(() => {
    api.session = undefined;
    api.available = false;
    api.config = undefined;
    setLastPlan(undefined);
  });

  it('Host-Caster AI signed out or not on the plan: the device reason first, then why the backup did not stand in', async () => {
    const offline = await reason();
    await db.brains.put({ ...pcBrain, fallbackId: 'hc' });
    const pc = { ...pcBrain, fallbackId: 'hc' };
    let err = (await generate(pc, req).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(RouteError);
    expect(err.message).toBe(`${offline.replace(/[.\s]+$/, '')}; Host-Caster AI needs you signed in to Host-Caster`);
    signIn();
    setLastPlan(plan(false));
    err = (await generate(pc, req).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(RouteError);
    expect(err.message).toMatch(/; Host-Caster AI is not on your plan$/);
    expect(err.message.startsWith(offline.replace(/[.\s]+$/, ''))).toBe(true);
    // the agent's model step skips it the same way
    err = (await modelStep(pc, { system: 's', messages: req.messages, maxTokens: 20 }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(RouteError);
    expect(err.message).toMatch(/; Host-Caster AI is not on your plan$/);
    expect(cloudCalls).toHaveLength(0);
  });

  it('Host-Caster AI on the plan stands in (through the server)', async () => {
    signIn();
    setLastPlan(plan(true));
    vi.stubGlobal('fetch', async (url: string) => {
      cloudCalls.push(String(url));
      return new Response(JSON.stringify({ text: 'from Host-Caster AI' }), { headers: { 'content-type': 'application/json' } });
    });
    expect(await generate({ ...pcBrain, fallbackId: 'hc' }, req)).toBe('from Host-Caster AI');
    expect(cloudCalls.at(-1)).toMatch(/\/api\/ai\/chat$/);
  });

  it('the ChatGPT plan signed out: skipped with its reason', async () => {
    const err = (await generate({ ...pcBrain, fallbackId: 'gpt' }, req).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(RouteError);
    expect(err.message).toMatch(/; Your ChatGPT plan needs you signed in to your Host-Caster server$/);
  });

  it('a backup that fails too: the device reason first, then the backup\'s', async () => {
    const offline = await reason();
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 }));
    const err = (await generate(pcBrain, req).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(RouteError);
    expect(err.message).toBe(`${offline.replace(/[.\s]+$/, '')}; Groq did not answer either (Invalid API key (HTTP 401))`);
  });

  it('a warm-up never spends a backup (noFallback)', async () => {
    await expect(generate(pcBrain, req, { noFallback: true })).rejects.toBeInstanceOf(RouteError);
    expect(cloudCalls).toHaveLength(0);
  });
});

describe('tools on a backup', () => {
  it('a backup that refuses tools: the JSON way is remembered for the backup, not for the brain whose device is out of reach', async () => {
    const asked: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      asked.push(body);
      if (body.tools) return new Response(JSON.stringify({ error: { message: 'llama does not support tools' } }), { status: 400 });
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"done": "from Groq, the JSON way"}' } }] }));
    });
    const kit: KitTool[] = [{ spec: { name: 'note', description: 'Write a note', parameters: { type: 'object', properties: {} } }, run: async () => ({ ok: true, content: 'ok', what: 'noted' }) }];
    const task = { brain: pcBrain, system: 'S', user: 'U', tools: [], kit, ctx: {} as ToolContext, maxSteps: 3, maxCalls: 2, deadline: Date.now() + 20_000, answer: 'text' as const };
    expect((await runAgent(task)).text).toBe('from Groq, the JSON way');
    expect(await toolMode(groq)).toBe('json');
    expect(await toolMode(pcBrain)).toBe('native');
    // next turn: the PC brain is still asked natively; its backup goes the JSON way without a request bound to fail
    asked.length = 0;
    expect((await runAgent({ ...task, deadline: Date.now() + 20_000 })).text).toBe('from Groq, the JSON way');
    expect(asked.filter((b) => b.tools)).toHaveLength(0);
    // the PC back: it is asked with tools again (it never refused)
    pcOnline = true;
    expect((await modelStep(pcBrain, { system: 'S', messages: [{ role: 'user', content: 'U' }], tools: [kit[0]!.spec], maxTokens: 50 })).text).toBe('from the PC');
  });
});

describe('per-device choices', () => {
  it('a host whose brain is the PC model uses another on this phone, always; "no AI" = the scripted lines', async () => {
    expect((await resolveBrain('ollama')).id).toBe('ollama');
    await saveSettings({ deviceChoices: { phone: { brains: { ollama: 'groq' } } } });
    expect((await resolveBrain('ollama')).id).toBe('groq');
    await saveSettings({ deviceChoices: { phone: { brains: { ollama: 'none' } } } });
    expect(await resolveBrain('ollama')).toBe(FALLBACK_BRAIN);
    // another device's choice does not apply here
    await saveSettings({ deviceChoices: { tablet: { brains: { ollama: 'groq' } } } });
    expect((await resolveBrain('ollama')).id).toBe('ollama');
  });

  it("a voice choice: this device's own voice, or another engine", async () => {
    const host: Host = { ...STARTER_HOSTS[0]!, id: 'h1', createdAt: T, updatedAt: T, voice: { ...STARTER_HOSTS[0]!.voice, voiceProviderId: 'kokoro', voiceId: 'af_heart' } };
    await saveSettings({ deviceChoices: { phone: { voices: { kokoro: 'device' } } } });
    expect(await speak(host, 'Hi')).toMatchObject({ kind: 'device', voiceId: '' });
    await saveSettings({ deviceChoices: { phone: { voices: { kokoro: 'openai-v' } } } });
    expect((await speak(host, 'Hi')).kind).toBe('audio');
    expect(cloudCalls.at(-1)).toBe('https://api.openai.com/v1/audio/speech');
  });
});

it('a saved ElevenLabs voice is station-specific, including when reached as a fallback', async () => {
  const [station] = await db.stations.toArray();
  const base = STARTER_HOSTS[0]!;
  const h: Host = { ...base, id: 'host', createdAt: T, updatedAt: T, voice: {...base.voice, voiceProviderId: 'el', voiceId: 'chosen'} };
  await db.voices.put({...cloudVoice, id:'el', kind:'elevenlabs', baseUrl:'https://example.invalid'});
  await db.stations.bulkPut([{...station!, id:'one', hostIds:['host','other']}, {...station!, id:'two', hostIds:['other','host']}]);
  const line = 'Say all of these words.';
  expect(await speak(h,line,{stationId:'two'})).toMatchObject({kind:'device', text:line, voiceId:''});
  expect(cloudCalls).toHaveLength(0);
  expect((await speak(h,line,{stationId:'one'})).kind).toBe('audio');
  expect(cloudCalls).toHaveLength(1);
  await db.voices.put({...kokoro, fallbackId:'el'});
  expect(await speak({...h, voice:{...h.voice,voiceProviderId:'kokoro'}},line,{stationId:'two'})).toMatchObject({kind:'device',text:line});
  expect(cloudCalls).toHaveLength(1);
});
