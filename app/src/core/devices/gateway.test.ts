// The gateway on the device a model runs on: who and what it answers (contract section 3), limits, streaming.
import { afterEach, describe, expect, it } from 'vitest';
import { PLAN_CHAT_PATH } from '../ai/place';
import { GatewayRefusal, GENERATE_IDLE_MS, IDLE_MS, MAX_FETCHES_PER_PEER, ModelGateway, gatewayTarget, planTarget, type GatewayProvider, type GatewaySource, type PlanHelperChat } from './gateway';
import type { LinkManager } from './link/links';
import { fetchThroughDevice } from './modelFetch';
import { memoryPair } from './link/memory';
import type { FetchBody } from './link/protocol';
import { Link } from './link/session';

const ME = 'dev-pc';
const ollama: GatewayProvider = { id: 'b1', kind: 'openai', baseUrl: 'http://localhost:11434/v1', apiKey: 'sk-local', runsOn: { deviceId: ME } };
const kokoro: GatewayProvider = { id: 'v1', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:8880/v1', runsOn: { deviceId: ME } };
const req = (patch: Partial<FetchBody> = {}): FetchBody => ({
  provider: { kind: 'brain', id: 'b1' },
  method: 'POST',
  path: 'chat/completions',
  headers: { 'content-type': 'application/json' },
  size: 0,
  window: 1 << 20,
  ...patch,
});

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof GatewayRefusal) return err.code;
    throw err;
  }
  return 'none';
};

describe('gatewayTarget', () => {
  it("builds the URL from the provider's own address and adds its key", () => {
    const t = gatewayTarget(req({ headers: { 'content-type': 'application/json', authorization: 'Bearer stolen', 'x-forwarded-for': '1.2.3.4' } }), ollama, ME);
    expect(t).toEqual({ url: 'http://localhost:11434/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sk-local' } });
    expect(gatewayTarget(req({ method: 'GET', path: 'models', headers: {} }), ollama, ME).url).toBe('http://localhost:11434/v1/models');
    // Ollama's own list, from the origin
    expect(gatewayTarget(req({ method: 'GET', path: '/api/tags', headers: {} }), ollama, ME).url).toBe('http://localhost:11434/api/tags');
    expect(gatewayTarget(req({ provider: { kind: 'voice', id: 'v1' }, path: 'audio/speech' }), kokoro, ME).url).toBe('http://127.0.0.1:8880/v1/audio/speech');
    expect(gatewayTarget(req({ provider: { kind: 'voice', id: 'v1' }, path: 'audio/speech' }), kokoro, ME).headers.authorization).toBeUndefined();
    const claude = { id: 'b9', kind: 'anthropic', baseUrl: 'http://10.0.0.5:4000', apiKey: 'k', runsOn: { deviceId: ME } };
    expect(gatewayTarget(req({ path: 'v1/models?limit=100', method: 'GET' }), claude, ME)).toMatchObject({ url: 'http://10.0.0.5:4000/v1/models?limit=100', headers: { 'x-api-key': 'k', 'anthropic-version': '2023-06-01' } });
  });

  it('only providers placed on this device, with a local address', () => {
    expect(refusal(() => gatewayTarget(req(), undefined, ME))).toBe('not_found');
    expect(refusal(() => gatewayTarget(req(), { ...ollama, runsOn: { deviceId: 'dev-other' } }, ME))).toBe('not_found');
    expect(refusal(() => gatewayTarget(req(), { ...ollama, runsOn: null }, ME))).toBe('not_found');
    expect(refusal(() => gatewayTarget(req(), ollama, undefined))).toBe('not_found');
    // a cloud address placed here by hand: never proxied
    expect(refusal(() => gatewayTarget(req(), { ...ollama, baseUrl: 'https://api.openai.com/v1' }, ME))).toBe('not_allowed');
  });

  it('only the paths and methods its kind uses: nothing else, no traversal, no extra query', () => {
    for (const path of ['audio/speech', 'files', '../admin', 'chat/completions/../../x', '/etc/passwd', 'http://evil.example/v1/chat/completions', '//evil.example/x', 'models?url=x', 'chat/completions?stream=true'])
      expect(refusal(() => gatewayTarget(req({ path }), ollama, ME))).toBe('bad_request');
    expect(refusal(() => gatewayTarget(req({ method: 'GET' }), ollama, ME))).toBe('bad_request');
    expect(refusal(() => gatewayTarget(req({ provider: { kind: 'voice', id: 'v1' }, path: 'chat/completions' }), kokoro, ME))).toBe('bad_request');
    expect(refusal(() => gatewayTarget(req({ provider: { kind: 'stt', id: 'v1' }, path: 'audio/speech' }), kokoro, ME))).toBe('bad_request');
    expect(gatewayTarget(req({ provider: { kind: 'stt', id: 'v1' }, path: 'audio/transcriptions' }), kokoro, ME).url).toBe('http://127.0.0.1:8880/v1/audio/transcriptions');
  });
});

const links: Link[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close('test-end');
});

function setup(src: Partial<GatewaySource> & Pick<GatewaySource, 'fetch'>, providers: GatewayProvider[] = [ollama]) {
  const gw = new ModelGateway({
    me: () => ME,
    enabled: () => true,
    provider: async (_kind, id) => providers.find((p) => p.id === id),
    ...src,
  });
  const [ta, tb] = memoryPair();
  const player = new Link({ me: 'dev-phone', peer: ME, role: 'player', transport: ta, serves: false });
  const server = new Link({ me: ME, peer: 'dev-phone', role: 'server', transport: tb, serves: false, models: true, fetch: gw.respond });
  links.push(player, server);
  return { gw, player, server };
}

function call(player: Link, r: Partial<FetchBody> = {}, body?: Uint8Array): Promise<{ status?: number; text: string; code?: string; message?: string }> {
  return new Promise((resolve) => {
    let status: number | undefined;
    let text = '';
    const h = player.fetch({ ...req(r) }, body, {
      resp: (x) => (status = x.status),
      data: (b) => {
        text += new TextDecoder().decode(b);
        h.consumed(b.length);
      },
      end: () => resolve({ status, text }),
      error: (code, message) => resolve({ status, text, code, message }),
    });
  });
}

describe('ModelGateway', () => {
  it('calls the model and streams its answer back', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const { player } = setup({
      fetch: async (url, init) => {
        seen.push({ url, init });
        return new Response('{"choices":[{"message":{"content":"hi"}}]}', { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'x=1' } });
      },
    });
    await player.ready;
    const r = await call(player, { headers: { 'content-type': 'application/json', authorization: 'Bearer nope' } }, new TextEncoder().encode('{"model":"m"}'));
    expect(r).toEqual({ status: 200, text: '{"choices":[{"message":{"content":"hi"}}]}' });
    expect(seen[0]!.url).toBe('http://localhost:11434/v1/chat/completions');
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer sk-local');
    expect(new TextDecoder().decode(seen[0]!.init.body as Uint8Array)).toBe('{"model":"m"}');
  });

  it('a model error is an answer (status), an unreachable model is upstream_failed', async () => {
    let mode: 'error' | 'down' | 'proxy' = 'error';
    const { player } = setup({
      fetch: async () => {
        if (mode === 'down') throw new TypeError('fetch failed');
        if (mode === 'proxy') return new Response('{"error":{"message":"Could not reach localhost:11434 (ECONNREFUSED)"}}', { status: 502, headers: { 'x-hc-proxy-error': '1' } });
        return new Response('{"error":{"message":"model not found"}}', { status: 404 });
      },
    });
    await player.ready;
    expect(await call(player)).toMatchObject({ status: 404, text: '{"error":{"message":"model not found"}}' });
    mode = 'down';
    expect(await call(player)).toMatchObject({ code: 'upstream_failed', message: 'This device could not reach localhost:11434' });
    mode = 'proxy';
    expect(await call(player)).toMatchObject({ code: 'upstream_failed', message: 'Could not reach localhost:11434 (ECONNREFUSED)' });
  });

  it('refuses when the switch is off, for a device that is not approved, and over 4 at once', async () => {
    let enabled = false;
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const { player, gw } = setup({
      enabled: () => enabled,
      fetch: async () => {
        await hold;
        return new Response('ok');
      },
    });
    await player.ready;
    expect(await call(player)).toMatchObject({ code: 'not_allowed' });
    enabled = true;
    const running = Array.from({ length: MAX_FETCHES_PER_PEER }, () => call(player));
    await new Promise((r) => setTimeout(r, 20));
    expect(gw.active).toBe(MAX_FETCHES_PER_PEER);
    expect(await call(player)).toMatchObject({ code: 'busy' });
    release();
    expect((await Promise.all(running)).every((r) => r.status === 200 && r.text === 'ok')).toBe(true);
    expect(gw.active).toBe(0);

    const other = setup({ approved: () => false, fetch: async () => new Response('x') });
    await other.player.ready;
    expect(await call(other.player)).toMatchObject({ code: 'not_allowed' });
    await new Promise((r) => setTimeout(r, 250));
    expect(other.player.closed).toBe(true);
  });

  it('stops answers over the size limit and models that go quiet', async () => {
    const big = setup({ maxAnswer: 1000, fetch: async () => new Response('x'.repeat(5000)) });
    await big.player.ready;
    expect(await call(big.player)).toMatchObject({ status: 200, code: 'too_large' });
    const quiet = setup({
      generateIdleMs: 50,
      fetch: (_url, init) =>
        new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
    });
    await quiet.player.ready;
    expect(await call(quiet.player)).toMatchObject({ code: 'timeout' });
  });

  it('a chat may wait for a model that loads cold (150 s); a model list keeps its shorter limit (60 s)', async () => {
    expect(GENERATE_IDLE_MS).toBe(150_000);
    expect(IDLE_MS).toBe(60_000);
    // scaled down: the list limit 60 ms, the generation limit 400 ms, a model that takes 150 ms to say anything
    const slow = setup({
      idleMs: 60,
      generateIdleMs: 400,
      fetch: (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          const t = setTimeout(() => resolve(new Response('{"ok":true}', { status: 200 })), 150);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    await slow.player.ready;
    expect(await call(slow.player)).toEqual({ status: 200, text: '{"ok":true}' });
    expect(await call(slow.player, { method: 'GET', path: 'models' })).toMatchObject({ code: 'timeout' });
  });

  it('the requesting device waits as long as the PC does (no limit of its own); its cancel stops the call on the PC', async () => {
    let aborted = false;
    let answerIn = 250;
    const { player } = setup({
      fetch: (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          let answered = false;
          const t = setTimeout(() => {
            answered = true;
            resolve(new Response('{"late":true}', { status: 200 }));
          }, answerIn);
          init.signal?.addEventListener('abort', () => {
            // the gateway also lets go of a call that answered (its clean-up): only a call still waiting counts
            if (answered) return;
            aborted = true;
            clearTimeout(t);
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    await player.ready;
    const links = { ensure: async () => player } as unknown as LinkManager;
    const linkReq = { method: 'POST' as const, path: 'chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{}') };
    const res = await fetchThroughDevice(links, ME, { kind: 'brain', id: 'b1' }, linkReq);
    expect(await res.text()).toBe('{"late":true}');
    expect(aborted).toBe(false);
    // the caller gives up while the PC still waits for the model: the PC's call to the model is cancelled too
    answerIn = 10_000;
    const ctl = new AbortController();
    const pending = fetchThroughDevice(links, ME, { kind: 'brain', id: 'b1' }, linkReq, ctl.signal);
    await new Promise((r) => setTimeout(r, 30));
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((r) => setTimeout(r, 30));
    expect(aborted).toBe(true);
  });

  it('a cancel stops the call to the model', async () => {
    let aborted = false;
    const { player } = setup({
      fetch: (_url, init) =>
        new Promise<Response>((_, reject) =>
          init.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          }),
        ),
    });
    await player.ready;
    const h = player.fetch(req(), undefined, { resp: () => undefined, data: () => undefined, end: () => undefined, error: () => undefined });
    await new Promise((r) => setTimeout(r, 20));
    h.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(aborted).toBe(true);
  });
});

describe('ChatGPT plan brains through the desktop app', () => {
  const plan: GatewayProvider = { id: 'cg', kind: 'chatgpt', model: 'gpt-5-on-pc', runsOn: { deviceId: ME } };
  const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
  const planReq = (patch: Partial<FetchBody> = {}) => req({ provider: { kind: 'brain', id: 'cg' }, path: PLAN_CHAT_PATH, ...patch });
  const tools = [{ name: 'lookup', description: 'Look it up', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];

  it('only the chat goes on, with the model of this computer’s record', () => {
    expect(planTarget(planReq(), plan, ME, enc({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools, json: true, model: 'gpt-evil', force: true, brain: { kind: 'x' } }))).toEqual({
      brain: { kind: 'chatgpt', model: 'gpt-5-on-pc' },
      system: 's',
      messages: [{ role: 'user', content: 'hi' }],
      tools,
      json: true,
    });
    expect(refusal(() => planTarget(planReq(), { ...plan, runsOn: { deviceId: 'other' } }, ME, enc({ messages: [] })))).toBe('not_found');
    expect(refusal(() => planTarget(planReq(), { ...plan, kind: 'openai' }, ME, enc({ messages: [] })))).toBe('not_found');
    expect(refusal(() => planTarget(planReq({ provider: { kind: 'voice', id: 'cg' } }), plan, ME, enc({ messages: [] })))).toBe('not_found');
    expect(refusal(() => planTarget(planReq({ method: 'GET' }), plan, ME, enc({ messages: [] })))).toBe('bad_request');
    expect(refusal(() => planTarget(planReq({ path: 'chat/completions' }), plan, ME, enc({ messages: [] })))).toBe('bad_request');
    expect(refusal(() => planTarget(planReq(), plan, ME, new TextEncoder().encode('not json')))).toBe('bad_request');
    expect(refusal(() => planTarget(planReq(), plan, ME, enc({ messages: 'hi' })))).toBe('bad_request');
    expect(refusal(() => planTarget(planReq(), plan, ME, enc({ messages: [], tools: 'all' })))).toBe('bad_request');
    // a local model's route never reaches a plan brain, nor a plan request a local model
    expect(refusal(() => gatewayTarget(req({ provider: { kind: 'brain', id: 'cg' } }), plan, ME))).toBe('not_allowed');
  });

  it('runs it in the helper and sends its answer back (tools and errors as they are); a device without the helper refuses', async () => {
    const seen: PlanHelperChat[] = [];
    let answer = () => new Response(JSON.stringify({ text: '', toolCalls: [{ id: 'c1', name: 'lookup', args: { q: 'x' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const { player } = setup(
      {
        fetch: async () => {
          throw new Error('a plan chat never goes to a model address');
        },
        planChat: async (chat) => {
          seen.push(chat);
          return answer();
        },
      },
      [ollama, plan],
    );
    await player.ready;
    const r = await call(player, { provider: { kind: 'brain', id: 'cg' }, path: PLAN_CHAT_PATH }, enc({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools }));
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ text: '', toolCalls: [{ id: 'c1', name: 'lookup', args: { q: 'x' } }] });
    expect(seen).toEqual([{ brain: { kind: 'chatgpt', model: 'gpt-5-on-pc' }, system: 's', messages: [{ role: 'user', content: 'hi' }], tools }]);
    answer = () => new Response(JSON.stringify({ error: { code: 'chatgpt_not_connected', message: 'Your ChatGPT account is not connected.' } }), { status: 409 });
    expect(await call(player, { provider: { kind: 'brain', id: 'cg' }, path: PLAN_CHAT_PATH }, enc({ messages: [] }))).toMatchObject({ status: 409, text: expect.stringContaining('chatgpt_not_connected') });

    const phone = setup({ fetch: async () => new Response('x') }, [plan]);
    await phone.player.ready;
    expect(await call(phone.player, { provider: { kind: 'brain', id: 'cg' }, path: PLAN_CHAT_PATH }, enc({ messages: [] }))).toMatchObject({ code: 'not_allowed' });
  });
});
