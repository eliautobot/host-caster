// Contract sections 2c and 5: the per-device choice (always) and the provider's fallback when the device it runs on
// cannot be reached, for brains (generate, resolveBrain) and voices (speak).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, initDb, saveSettings, STARTER_HOSTS } from '../db';
import type { Brain, Host, VoiceProvider } from '../types';
import { speak } from '../voice/voice';
import { resolveBrain, FALLBACK_BRAIN } from './brains';
import { setThisDevice } from './choices';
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
