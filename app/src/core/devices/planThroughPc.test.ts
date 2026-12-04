// A ChatGPT plan brain used on a phone through the desktop app on the PC it is placed on: the phone's hosts (modelStep
// with tools, generate with JSON) reach the PC's gateway over a Your devices link (a memory transport here), the PC
// runs the chat in its local helper (a stand-in for desktop/main/helper POST /api/ai/chat) with its own record's model;
// the PC offline gives the plain route error, a cancel on the phone stops the helper call on the PC.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generate } from '../ai/generate';
import { RouteError, setModelLinks } from '../ai/route';
import { clearModelStatuses, modelStatus } from '../ai/status';
import { modelStep } from '../agent/step';
import type { Brain, ToolSpec } from '../types';
import { ModelGateway, type GatewayProvider, type PlanHelperChat } from './gateway';
import type { LinkManager } from './link/links';
import { memoryPair } from './link/memory';
import { Link } from './link/session';
import { fetchThroughDevice } from './modelFetch';

const PC = 'dev-pc';
const PHONE = 'dev-phone';

/** the phone's synced copy of the brain (its model may be behind; the PC's record decides) */
const onPhone: Brain = { id: 'cg', name: 'ChatGPT', kind: 'chatgpt', model: 'gpt-old', transport: 'server', runsOn: { deviceId: PC }, createdAt: 0, updatedAt: 0 };
const onPc: GatewayProvider = { id: 'cg', kind: 'chatgpt', model: 'gpt-5', runsOn: { deviceId: PC } };
const lookup: ToolSpec = { name: 'lookup', description: 'Look something up', parameters: { type: 'object', properties: { query: { type: 'string' } } } };

describe('a ChatGPT plan brain on the phone through the PC', () => {
  let helperCalls: PlanHelperChat[];
  let helperAborted: number;
  let helperDelayMs: number;
  let online: boolean;
  let links: Link[];

  /** the desktop helper's chat: a tool call first when tools come and no result yet, then an answer quoting it */
  const helper = (chat: PlanHelperChat, signal: AbortSignal): Promise<Response> =>
    new Promise((resolve, reject) => {
      helperCalls.push(chat);
      const t = setTimeout(() => {
        const msgs = chat.messages as { role: string; content: string }[];
        const result = msgs.find((m) => m.role === 'tool');
        const body = chat.tools?.length && !result
          ? { text: '', toolCalls: [{ id: 'call_1', name: (chat.tools[0] as ToolSpec).name, args: { query: 'q4' } }] }
          : { text: result ? `found ${result.content}` : chat.json ? '{"line":"hello from the PC"}' : `hello from ${chat.brain.model}` };
        resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
      }, helperDelayMs);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        helperAborted++;
        reject(new DOMException('aborted', 'AbortError'));
      });
    });

  beforeEach(async () => {
    helperCalls = [];
    helperAborted = 0;
    helperDelayMs = 5;
    online = true;
    clearModelStatuses();
    const gateway = new ModelGateway({
      me: () => PC,
      enabled: () => true,
      approved: (id) => id === PHONE,
      provider: async (kind, id) => (kind === 'brain' && id === onPc.id ? onPc : undefined),
      fetch: async () => {
        throw new Error('a plan chat never goes to a model address');
      },
      planChat: helper,
    });
    const [ta, tb] = memoryPair();
    const player = new Link({ me: PHONE, peer: PC, role: 'player', transport: ta, serves: false });
    const server = new Link({ me: PC, peer: PHONE, role: 'server', transport: tb, serves: false, models: true, fetch: gateway.respond });
    links = [player, server];
    await player.ready;
    const manager = { ensure: async () => player } as unknown as LinkManager;
    setModelLinks({
      me: () => PHONE,
      deviceName: (id) => (id === PC ? 'Windows PC' : undefined),
      online: () => online,
      waitOnline: async () => online,
      wake: () => undefined,
      fetch: (deviceId, provider, req, signal) => fetchThroughDevice(manager, deviceId, provider, req, signal),
    });
  });

  afterEach(() => {
    setModelLinks(undefined);
    for (const l of links) l.close('done');
  });

  it("the hosts' tool calls go through unchanged, with the PC's model", async () => {
    const first = await modelStep(onPhone, { system: 'You are a radio host.', messages: [{ role: 'user', content: 'What were the q4 numbers?' }], tools: [lookup], maxTokens: 200 });
    expect(first.toolCalls).toEqual([{ id: 'call_1', name: 'lookup', args: { query: 'q4' } }]);
    expect(helperCalls[0]).toEqual({
      brain: { kind: 'chatgpt', model: 'gpt-5' },
      system: 'You are a radio host.',
      messages: [{ role: 'user', content: 'What were the q4 numbers?' }],
      tools: [lookup],
    });
    const second = await modelStep(onPhone, {
      system: 'You are a radio host.',
      messages: [
        { role: 'user', content: 'What were the q4 numbers?' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: 'call_1', name: 'lookup', content: 'sales up 4%' },
      ],
      tools: [lookup],
      maxTokens: 200,
    });
    expect(second).toEqual({ text: 'found sales up 4%', toolCalls: [] });
    expect(modelStatus('brain', 'cg')).toMatchObject({ route: 'via-device', state: 'ok', deviceName: 'Windows PC' });
  });

  it('a break (generate, JSON) is written by the plan on the PC', async () => {
    expect(await generate(onPhone, { system: 's', messages: [{ role: 'user', content: 'a line' }], json: true, maxTokens: 50 })).toBe('{"line":"hello from the PC"}');
    expect(helperCalls[0]).toMatchObject({ brain: { model: 'gpt-5' }, json: true });
    expect(await generate(onPhone, { system: 's', messages: [{ role: 'user', content: 'a line' }], maxTokens: 50 })).toBe('hello from gpt-5');
  });

  it('the PC offline: says where the plan runs (a RouteError, so the fallback brain or the scripted lines stand in)', async () => {
    online = false;
    const err = await generate(onPhone, { system: 's', messages: [], maxTokens: 5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RouteError);
    expect((err as Error).message).toBe('Your ChatGPT plan runs in the Host-Caster desktop app on Windows PC, which is offline. Open Host-Caster there to use the ChatGPT brain.');
    expect(helperCalls).toHaveLength(0);
  });

  it('a request the phone gives up is cancelled on the PC too', async () => {
    helperDelayMs = 10_000;
    const ctl = new AbortController();
    const pending = modelStep(onPhone, { system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [lookup], maxTokens: 50 }, { signal: ctl.signal });
    await new Promise((r) => setTimeout(r, 40));
    expect(helperCalls).toHaveLength(1);
    ctl.abort();
    await expect(pending).rejects.toBeTruthy();
    await new Promise((r) => setTimeout(r, 40));
    expect(helperAborted).toBe(1);
  });
});
