// Routing a provider request (contract section 2): the decision, the request that goes over the link (no key, any
// body as bytes), the words for every failure, the status it leaves, the direct try first on the LAN.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Brain } from '../types';
import { openaiChat } from './openai';
import { decideRoute, LAN_FRESH_MS, linkPath, linkRequest, resetRouteMemory, routed, RouteError, setModelLinks, type LinkRequest, type ModelLinks } from './route';
import { clearModelStatuses, modelStatus } from './status';

const brain = (patch: Partial<Brain> = {}): Brain => ({
  id: 'b1',
  name: 'Ollama',
  kind: 'openai',
  preset: 'ollama',
  baseUrl: 'http://localhost:11434/v1',
  model: 'gemma3',
  transport: 'device',
  runsOn: { deviceId: 'pc' },
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

describe('decideRoute', () => {
  const now = 1_000_000_000;
  it('cloud and unplaced providers go as before; placed here: direct', () => {
    expect(decideRoute('brain', brain({ baseUrl: 'https://api.openai.com/v1' }), { me: 'phone', now })).toEqual({ kind: 'default' });
    expect(decideRoute('brain', brain({ runsOn: undefined }), { me: 'phone', now })).toEqual({ kind: 'default' });
    expect(decideRoute('brain', brain({ runsOn: null }), { me: 'phone', now })).toEqual({ kind: 'default' });
    expect(decideRoute('brain', brain(), { me: 'pc', now })).toEqual({ kind: 'here' });
  });
  it('placed on another device: through it; a direct try first only for a LAN address answered here lately', () => {
    expect(decideRoute('brain', brain(), { me: 'phone', now })).toEqual({ kind: 'via', deviceId: 'pc', tryDirect: false });
    // localhost on another device: never direct, however fresh
    expect(decideRoute('brain', brain(), { me: 'phone', now, lanOkAt: now - 1000 })).toMatchObject({ tryDirect: false });
    const lanBrain = brain({ baseUrl: 'http://192.168.1.20:11434/v1' });
    expect(decideRoute('brain', lanBrain, { me: 'phone', now, lanOkAt: now - 1000 })).toMatchObject({ kind: 'via', tryDirect: true });
    expect(decideRoute('brain', lanBrain, { me: 'phone', now, lanOkAt: now - LAN_FRESH_MS - 1 })).toMatchObject({ tryDirect: false });
    expect(decideRoute('brain', lanBrain, { me: 'phone', now })).toMatchObject({ tryDirect: false });
  });
  it('this device not on Your devices: only direct can work', () => {
    expect(decideRoute('brain', brain(), { now })).toEqual({ kind: 'not-connected', deviceId: 'pc' });
  });
});

describe('the request over the link', () => {
  it('paths relative to the base, or from the origin', () => {
    expect(linkPath('http://localhost:11434/v1/chat/completions', 'http://localhost:11434/v1/')).toBe('chat/completions');
    expect(linkPath('http://localhost:11434/api/tags', 'http://localhost:11434/v1')).toBe('/api/tags');
    expect(() => linkPath('http://other:1/v1/x', 'http://localhost:11434/v1')).toThrow();
  });
  it('never carries a key; JSON and multipart bodies go as bytes', async () => {
    const r = await linkRequest('http://localhost:11434/v1/chat/completions', 'http://localhost:11434/v1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-secret', 'xi-api-key': 'x', 'x-api-key': 'y' },
      body: '{"a":1}',
    });
    expect(r).toEqual({ method: 'POST', path: 'chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"a":1}') });
    const form = new FormData();
    form.append('model', 'whisper-1');
    form.append('file', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }), 'speech.webm');
    const m = await linkRequest('http://localhost:8000/v1/audio/transcriptions', 'http://localhost:8000/v1', { method: 'POST', body: form });
    expect(m.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(new TextDecoder().decode(m.body)).toContain('name="file"; filename="speech.webm"');
  });
});

describe('routed calls', () => {
  let seen: { deviceId: string; req: LinkRequest }[] = [];
  let answer: () => Promise<Response> = async () => new Response('{}');
  let online = true;
  const fake: ModelLinks = {
    me: () => 'phone',
    deviceName: (id) => (id === 'pc' ? 'Studio PC' : undefined),
    online: () => online,
    fetch: async (deviceId, _p, req) => {
      seen.push({ deviceId, req });
      return answer();
    },
  };
  beforeEach(() => {
    seen = [];
    online = true;
    resetRouteMemory();
    clearModelStatuses();
    setModelLinks(fake);
  });
  afterEach(() => {
    setModelLinks(undefined);
    vi.unstubAllGlobals();
  });

  it('a brain on the PC answers on the phone through the link, and the status says so', async () => {
    answer = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Hello from the PC' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const text = await openaiChat(brain({ apiKey: 'sk-phone-copy' }), { system: 's', messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }, routed('brain', brain(), {}));
    expect(text).toBe('Hello from the PC');
    expect(seen[0]!.deviceId).toBe('pc');
    expect(seen[0]!.req.path).toBe('chat/completions');
    expect(JSON.stringify(seen[0]!.req.headers)).not.toContain('sk-');
    expect(modelStatus('brain', 'b1')).toMatchObject({ route: 'via-device', state: 'ok', deviceId: 'pc', deviceName: 'Studio PC' });
  });

  it('PC offline: a RouteError in plain words, status device-offline', async () => {
    online = false;
    const err = await openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RouteError);
    expect((err as RouteError).state).toBe('device-offline');
    expect((err as Error).message).toBe('Studio PC is offline. Open Host-Caster there to use the Ollama brain.');
    expect(modelStatus('brain', 'b1')).toMatchObject({ route: 'via-device', state: 'device-offline', deviceName: 'Studio PC' });
    expect(seen).toHaveLength(0);
  });

  it('the PC refuses or cannot reach the model: unreachable with the reason', async () => {
    answer = async () => {
      throw Object.assign(new Error('x'), { code: 'not_allowed' });
    };
    await expect(openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {}))).rejects.toThrow(/does not let your other devices use its models/);
    expect(modelStatus('brain', 'b1')).toMatchObject({ state: 'unreachable' });
    answer = async () => {
      throw Object.assign(new Error('x'), { code: 'upstream_failed' });
    };
    await expect(openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {}))).rejects.toThrow('Studio PC could not reach the Ollama brain. Check that it is running there.');
    answer = async () => new Response('{"error":{"message":"model \\"gemma3\\" not found"}}', { status: 404 });
    await expect(openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {}))).rejects.toThrow(/not found/);
    expect(modelStatus('brain', 'b1')).toMatchObject({ state: 'model-error', route: 'via-device' });
  });

  it('a LAN model this device reached lately is tried directly first; away from it, through the PC', async () => {
    const lanBrain = brain({ baseUrl: 'http://192.168.1.20:11434/v1' });
    let lanUp = true;
    const direct: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      direct.push(String(url));
      if (!lanUp) throw new TypeError('fetch failed');
      if (String(url).endsWith('/models')) return new Response('{"data":[]}');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'direct' } }] }));
    });
    answer = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'via pc' } }] }));
    // not seen here yet: through the PC
    expect(await openaiChat(lanBrain, { system: 's', messages: [], maxTokens: 5 }, routed('brain', lanBrain, {}))).toBe('via pc');
    // this device reached it itself (the cheap check, a direct call): direct from now on
    const here = brain({ ...lanBrain, runsOn: null });
    expect(await openaiChat(here, { system: 's', messages: [], maxTokens: 5 }, routed('brain', here, {}))).toBe('direct');
    expect(await openaiChat(lanBrain, { system: 's', messages: [], maxTokens: 5 }, routed('brain', lanBrain, {}))).toBe('direct');
    expect(modelStatus('brain', 'b1')).toMatchObject({ route: 'direct', state: 'ok' });
    // left the house: the direct try fails (the last check is still fresh), the PC answers the same call
    lanUp = false;
    const before = seen.length;
    expect(await openaiChat(lanBrain, { system: 's', messages: [], maxTokens: 5 }, routed('brain', lanBrain, {}))).toBe('via pc');
    expect(seen.length).toBe(before + 1);
    expect(modelStatus('brain', 'b1')).toMatchObject({ route: 'via-device', state: 'ok' });
    // the next call checks the address again (quick, it fails) and goes through the PC
    expect(await openaiChat(lanBrain, { system: 's', messages: [], maxTokens: 5 }, routed('brain', lanBrain, {}))).toBe('via pc');
  });

  it('this device not on Your devices: says how to use a model placed on another device', async () => {
    setModelLinks({ ...fake, me: () => undefined });
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    await expect(openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {}))).rejects.toThrow(
      'Ollama runs on Studio PC. Connect this device in Settings, Your devices, to use it from here.',
    );
  });

  it('cloud providers are not touched', () => {
    const cloud = brain({ baseUrl: 'https://api.openai.com/v1', runsOn: { deviceId: 'pc' } });
    expect(routed('brain', cloud, { timeoutMs: 5 }).via).toBeUndefined();
  });
});
