// Routing a provider request (contract section 2): the decision, the request that goes over the link (no key, any
// body as bytes), the words for every failure, the status it leaves, the direct try first on the LAN.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Brain } from '../types';
import { openaiChat } from './openai';
import { ApiError } from '../api/client';
import { decideRoute, LAN_FRESH_MS, linkPath, linkRequest, PLAN_CHAT_PATH, planChatThroughDevice, planRoute, resetRouteMemory, routed, RouteError, setModelLinks, type LinkRequest, type ModelLinks } from './route';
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

describe('planRoute (ChatGPT plan brains)', () => {
  const plan = (runsOn?: { deviceId: string } | null) => ({ kind: 'chatgpt', baseUrl: undefined, runsOn });
  it('placed on another computer: through the desktop app there, from a phone, a browser or another desktop app', () => {
    expect(planRoute(plan({ deviceId: 'pc' }), { me: 'phone', desktop: false, serverPlan: false })).toBe('device');
    expect(planRoute(plan({ deviceId: 'pc' }), { me: 'phone', desktop: false, serverPlan: true })).toBe('device');
    expect(planRoute(plan({ deviceId: 'pc' }), { me: 'laptop', desktop: true, serverPlan: false })).toBe('device');
  });
  it('on this computer, or not placed in a desktop app: its own helper', () => {
    expect(planRoute(plan({ deviceId: 'pc' }), { me: 'pc', desktop: true, serverPlan: false })).toBe('helper');
    expect(planRoute(plan(), { me: 'pc', desktop: true, serverPlan: true })).toBe('helper');
  });
  it('not placed on a phone: the server as before; placed, off Your devices: the server when it runs them', () => {
    expect(planRoute(plan(), { me: 'phone', desktop: false, serverPlan: true })).toBe('server');
    expect(planRoute(plan(null), { me: 'phone', desktop: false, serverPlan: false })).toBe('server');
    expect(planRoute(plan({ deviceId: 'pc' }), { desktop: false, serverPlan: true })).toBe('server');
    expect(planRoute(plan({ deviceId: 'pc' }), { desktop: false, serverPlan: false })).toBe('device');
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

  it('PC looks offline (stale presence, hub reconnecting): wakes the hub, waits for presence, then routes', async () => {
    online = false;
    const waits: string[] = [];
    setModelLinks({
      ...fake,
      waitOnline: async (id) => {
        waits.push(id);
        online = true;
        return true;
      },
    });
    answer = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'back' } }] }), { status: 200 });
    expect(await openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {}))).toBe('back');
    expect(waits).toEqual(['pc']);
    expect(seen).toHaveLength(1);
    // still offline after the wait: the RouteError, no second wait (waiting again tells nothing new)
    online = false;
    waits.length = 0;
    setModelLinks({ ...fake, waitOnline: async (id) => (waits.push(id), false) });
    await expect(openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {}))).rejects.toThrow('Studio PC is offline.');
    expect(waits).toEqual(['pc']);
    expect(seen).toHaveLength(1);
  });

  it('a link failure wakes the hub and tries once more before the RouteError (refusals are not tried again)', async () => {
    let wakes = 0;
    setModelLinks({ ...fake, wake: () => wakes++, waitOnline: async () => true });
    let fails = 1;
    answer = async () => {
      if (fails-- > 0) throw Object.assign(new Error('link lost'), { code: 'unreachable' });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'second time' } }] }), { status: 200 });
    };
    expect(await openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {}))).toBe('second time');
    expect([wakes, seen.length]).toEqual([1, 2]);
    expect(modelStatus('brain', 'b1')).toMatchObject({ state: 'ok', route: 'via-device' });
    // fails twice: one RouteError (the caller falls back)
    seen = [];
    fails = 2;
    const err = await openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RouteError);
    expect([wakes, seen.length]).toEqual([2, 2]);
    // the PC refused: no second try
    seen = [];
    answer = async () => {
      throw Object.assign(new Error('x'), { code: 'not_allowed' });
    };
    await expect(openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), {}))).rejects.toBeInstanceOf(RouteError);
    expect([wakes, seen.length]).toEqual([2, 1]);
    // the caller gave up: no second try
    seen = [];
    fails = 5;
    answer = async () => {
      ctl.abort();
      throw Object.assign(new Error('link lost'), { code: 'unreachable' });
    };
    const ctl = new AbortController();
    await expect(openaiChat(brain(), { system: 's', messages: [], maxTokens: 5 }, routed('brain', brain(), { signal: ctl.signal }))).rejects.toBeTruthy();
    expect(seen).toHaveLength(1);
  });

  it('a ChatGPT plan brain placed on the PC: the chat goes to its desktop app (no model, no key; tools as they are)', async () => {
    const plan = brain({ id: 'cg', name: 'ChatGPT', kind: 'chatgpt', preset: undefined, baseUrl: undefined, model: 'gpt-5', transport: 'server', runsOn: { deviceId: 'pc' } });
    const tools = [{ name: 'lookup', description: 'Look it up', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];
    answer = async () => new Response(JSON.stringify({ text: '', toolCalls: [{ id: 'c1', name: 'lookup', args: { q: 'x' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const r = await planChatThroughDevice<{ text: string; toolCalls: unknown[] }>(plan, { system: 's', messages: [{ role: 'user', content: 'hi' }], tools });
    expect(r.toolCalls).toEqual([{ id: 'c1', name: 'lookup', args: { q: 'x' } }]);
    expect(seen[0]!.deviceId).toBe('pc');
    expect(seen[0]!.req).toMatchObject({ method: 'POST', path: PLAN_CHAT_PATH, headers: { 'content-type': 'application/json' } });
    const sent = JSON.parse(new TextDecoder().decode(seen[0]!.req.body)) as Record<string, unknown>;
    expect(sent).toEqual({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools });
    expect(modelStatus('brain', 'cg')).toMatchObject({ route: 'via-device', state: 'ok', deviceName: 'Studio PC' });
    // the PC's helper answered with an error: its code and words (a usage limit, tools refused)
    answer = async () => new Response(JSON.stringify({ error: { code: 'usage_limit', message: 'You reached your ChatGPT usage limit' } }), { status: 429 });
    const err = await planChatThroughDevice(plan, { system: 's', messages: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 429, code: 'usage_limit', message: 'You reached your ChatGPT usage limit' });
    // ChatGPT plan brains turned off in the desktop app there: says which computer (the helper's words name a server)
    answer = async () => new Response(JSON.stringify({ error: { code: 'chatgpt_off', message: 'ChatGPT plan brains are turned off on this Host-Caster server' } }), { status: 404 });
    await expect(planChatThroughDevice(plan, { system: 's', messages: [] })).rejects.toThrow('ChatGPT plan brains are turned off in the Host-Caster desktop app on Studio PC (Settings, Desktop app, there).');
    // a PC that does not run it for the others (an older app, or its switch off)
    answer = async () => {
      throw Object.assign(new Error('x'), { code: 'not_allowed' });
    };
    await expect(planChatThroughDevice(plan, { system: 's', messages: [] })).rejects.toThrow(/Studio PC does not run your ChatGPT plan for your other devices/);
    // the PC is offline: says where the plan runs
    online = false;
    await expect(planChatThroughDevice(plan, { system: 's', messages: [] })).rejects.toThrow(
      'Your ChatGPT plan runs in the Host-Caster desktop app on Studio PC, which is offline. Open Host-Caster there to use the ChatGPT brain.',
    );
    expect(modelStatus('brain', 'cg')).toMatchObject({ state: 'device-offline' });
    // this device is not on Your devices
    setModelLinks({ ...fake, me: () => undefined });
    await expect(planChatThroughDevice(plan, { system: 's', messages: [] })).rejects.toThrow(/Connect this device in Settings, Your devices/);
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
