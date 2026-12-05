// POST /api/ai/chat with stream: true: the answer as NDJSON lines while the model writes it (ai/stream.js), against
// the fake OpenAI-compatible server's streaming models (fake-providers.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { network, timing } from '../src/ai/stream.js';
import { startFakeProviders } from './fake-providers.js';
import { localUser, makeApp } from './helpers.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t, env = { ALLOW_PRIVATE_FETCH: 'true' }) {
  const fake = await startFakeProviders(t);
  const made = await makeApp(t, env);
  const u = await localUser(made.app);
  /** an inline brain on the fake (its key in the user's secrets) */
  const brain = async (id, model, preset = 'openrouter', extra = {}) => {
    await u.call('PUT', `/api/secrets/brain:${id}`, { value: extra.key ?? 'sk-good' });
    return { id, name: `Brain ${id}`, kind: 'openai', preset, baseUrl: `${fake.base}/openai/v1`, model };
  };
  const ask = (b, extra = {}) =>
    u.call('POST', '/api/ai/chat', { brain: b, system: 'You are a host.', messages: [{ role: 'user', content: 'Hi' }], maxTokens: 50, stream: true, ...extra });
  const sent = () => fake.log.filter((r) => r.path === '/openai/v1/chat/completions').map((r) => JSON.parse(r.body));
  return { ...made, ...u, fake, brain, ask, sent };
}

/** the NDJSON lines of an answer */
const linesOf = (res) =>
  res.body
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const pieces = (lines, t) => lines.filter((l) => l.t === t).map((l) => l.d).join('');

/** shorter windows for one test (the module's timing is shared by the process) */
function shorten(t, values) {
  const before = { ...timing };
  Object.assign(timing, values);
  t.after(() => Object.assign(timing, before));
}

test('stream: reasoning pieces, then the reply pieces, then done (thinking stripped, no token cap)', async (t) => {
  const { ask, brain, sent } = await setup(t);
  const res = await ask(await brain('st', 'streamer'));
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['content-type'], 'application/x-ndjson; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
  const lines = linesOf(res);
  assert.deepEqual(
    lines.filter((l) => l.t !== 'ping').map((l) => [l.t, l.d]),
    [
      ['reasoning', 'Let me think. '],
      ['reasoning', 'They said hi.'],
      ['text', 'Hello'],
      ['text', ' there!'],
      ['done', undefined],
    ],
  );
  const done = lines.at(-1);
  assert.equal(done.text, 'Hello there!');
  assert.deepEqual(done.toolCalls, []);
  assert.equal(done.model, 'streamer');
  assert.equal(done.reasoningTokens, 12);
  assert.equal(typeof done.thoughtMs, 'number');
  assert.ok(done.thoughtMs >= 0);
  // the request: streamed, nothing caps the model or its thinking; stream_options only for OpenAI's own API
  const body = sent().at(-1);
  assert.equal(body.stream, true);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.max_completion_tokens, undefined);
  assert.equal(body.stream_options, undefined);
});

test('stream: OpenRouter-style delta.reasoning; thoughtMs from the first reasoning piece to the reply', async (t) => {
  const { ask, brain } = await setup(t);
  const lines = linesOf(await ask(await brain('or', 'or-reasoner')));
  assert.equal(pieces(lines, 'reasoning'), 'Hmm, a greeting.');
  assert.equal(pieces(lines, 'text'), 'Yes.');
  const done = lines.at(-1);
  assert.equal(done.t, 'done');
  assert.equal(done.reasoningTokens, 0);
  assert.ok(done.thoughtMs >= 40, `thoughtMs ${done.thoughtMs}`);
});

test('stream: <think> tags split across chunks; a late </think> resets the reply to reasoning', async (t) => {
  const { ask, brain } = await setup(t);
  const tags = linesOf(await ask(await brain('tt', 'thinktags', 'ollama')));
  assert.equal(pieces(tags, 'reasoning'), 'pondering more');
  assert.equal(pieces(tags, 'text'), 'Hello world');
  assert.equal(tags.at(-1).text, 'Hello world');
  assert.ok(!JSON.stringify(tags).includes('think>'), 'no tag reaches the app');

  const late = linesOf(await ask(await brain('lt', 'latethink', 'ollama')));
  const reset = late.findIndex((l) => l.t === 'text' && l.reset === true);
  assert.ok(reset > 0, JSON.stringify(late));
  assert.equal(late[reset].d, '');
  assert.equal(pieces(late.slice(reset + 1), 'reasoning'), 'I should greet them.');
  assert.equal(pieces(late.slice(reset + 1), 'text'), 'Hi!');
  assert.equal(late.at(-1).text, 'Hi!');
});

test('stream: a tool call streamed in pieces gives one tool line and the call in done', async (t) => {
  const { ask, brain } = await setup(t);
  const tools = [{ name: 'web_search', description: 'Search the web', parameters: { type: 'object', properties: { query: { type: 'string' } } } }];
  const b = await brain('tl', 'tooler');
  const lines = linesOf(await ask(b, { tools }));
  assert.deepEqual(lines.filter((l) => l.t === 'tool'), [{ t: 'tool', name: 'web_search' }]);
  const done = lines.at(-1);
  assert.equal(done.t, 'done');
  assert.deepEqual(done.toolCalls, [{ id: 'call_1', name: 'web_search', args: { query: 'budget' } }]);
  // the lookup's result goes back; the answer streams
  const next = linesOf(
    await ask(b, {
      tools,
      messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: '', toolCalls: done.toolCalls }, { role: 'tool', toolCallId: 'call_1', name: 'web_search', content: 'flat budgets' }],
    }),
  );
  assert.equal(next.at(-1).text, 'found:call_1:flat budgets');
  assert.equal(pieces(next, 'text'), 'found:call_1:flat budgets');
});

test('stream: ping lines while the provider is silent (a model on the home network: no idle limit)', async (t) => {
  shorten(t, { pingMs: 40, cloudIdleMs: 100 });
  const { ask, brain, fake } = await setup(t);
  fake.state.quietMs = 330;
  const lines = linesOf(await ask(await brain('qt', 'quiet', 'ollama')));
  const pings = lines.filter((l) => l.t === 'ping').length;
  assert.ok(pings >= 4, `pings: ${pings}`);
  assert.equal(lines.findIndex((l) => l.t === 'text'), pings, 'the pings came first');
  assert.equal(lines.at(-1).text, 'Late but here.');
});

test('stream: a cloud provider silent past the idle window ends with a timeout line; keep-alive comments count', async (t) => {
  shorten(t, { cloudIdleMs: 150, pingMs: 60 });
  const isPrivate = network.isPrivate;
  network.isPrivate = () => false; // the fake on 127.0.0.1 stands in for a cloud provider
  t.after(() => {
    network.isPrivate = isPrivate;
  });
  const { ask, brain, fake } = await setup(t);
  fake.state.silentMs = 2000;
  fake.state.chatClosed = 0;
  const t0 = Date.now();
  const stalled = linesOf(await ask(await brain('sl', 'silent')));
  const end = stalled.at(-1);
  assert.equal(end.t, 'error');
  assert.equal(end.code, 'timeout');
  assert.equal(end.status, 504);
  assert.match(end.message, /stopped answering/);
  assert.ok(Date.now() - t0 < 1500, 'given up after the idle window, not at the provider pace');
  for (let i = 0; i < 20 && fake.state.chatClosed < 1; i++) await wait(25);
  assert.equal(fake.state.chatClosed, 1, 'the provider request was dropped');

  // comments every 50 ms for 400 ms: alive the whole time
  const alive = linesOf(await ask(await brain('cm', 'comments')));
  assert.equal(alive.at(-1).t, 'done', JSON.stringify(alive.at(-1)));
  assert.equal(alive.at(-1).text, 'Kept alive.');

  // the same silence from an address on the home network is waited out (only the app going away ends it): the
  // address decides, not the brain's preset
  network.isPrivate = isPrivate;
  fake.state.silentMs = 400;
  const local = linesOf(await ask(await brain('ls', 'silent', 'custom')));
  assert.equal(local.at(-1).text, 'Too late.');
});

test('stream: failures after the 200 are error lines; failures before it stay JSON errors', async (t) => {
  const { ask, brain, call } = await setup(t);
  // the provider refuses the key: an error line with the JSON mode's code and words
  const bad = await ask(await brain('bk', 'small', 'openrouter', { key: 'sk-bad' }));
  assert.equal(bad.statusCode, 200);
  const badEnd = linesOf(bad).at(-1);
  assert.deepEqual([badEnd.t, badEnd.status, badEnd.code], ['error', 400, 'upstream_auth']);
  assert.match(badEnd.message, /Incorrect API key/);
  // an error in the middle of the stream, and a connection that breaks
  const mid = linesOf(await ask(await brain('mf', 'midfail')));
  assert.equal(pieces(mid, 'text'), 'Part');
  assert.deepEqual([mid.at(-1).t, mid.at(-1).code], ['error', 'upstream_error']);
  assert.match(mid.at(-1).message, /Provider overloaded/);
  const cut = linesOf(await ask(await brain('ct', 'cut')));
  assert.deepEqual([cut.at(-1).t, cut.at(-1).code], ['error', 'upstream_error']);
  // a model without tools: tools_unsupported, as a line
  const noTools = linesOf(await ask(await brain('nt', 'notools'), { tools: [{ name: 'web_search', description: 'x' }] }));
  assert.deepEqual([noTools.at(-1).t, noTools.at(-1).code], ['error', 'tools_unsupported']);

  // before the 200: a normal JSON error with its status
  const missing = await call('POST', '/api/ai/chat', { brainId: 'nope', system: 's', messages: [{ role: 'user', content: 'x' }], stream: true });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'brain_not_found');
  const many = await ask(await brain('mn', 'small'), { tools: Array.from({ length: 65 }, (_, i) => ({ name: `t${i}`, description: 'x' })) });
  assert.equal(many.statusCode, 400);
  assert.equal(many.json().error.code, 'tools_too_large');
  const empty = await ask(await brain('em', 'small'), { messages: [] });
  assert.equal(empty.statusCode, 400);
});

test('stream: the address check comes before the 200 (a private address the operator did not allow)', async (t) => {
  const { ask, brain } = await setup(t, {});
  const res = await ask(await brain('pv', 'streamer'));
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'blocked_address');
});

test('stream: a server that ignores stream answers JSON; one that refuses it is asked once more without', async (t) => {
  const { ask, brain, sent } = await setup(t);
  const whole = linesOf(await ask(await brain('jo', 'jsononly')));
  assert.deepEqual(whole.map((l) => l.t), ['done']);
  assert.equal(whole[0].text, 'Whole answer.');
  const before = sent().length;
  const refused = linesOf(await ask(await brain('ns', 'nostream')));
  assert.equal(refused.at(-1).t, 'done', JSON.stringify(refused));
  assert.equal(refused.at(-1).text, 'Not streamed.');
  assert.deepEqual(sent().slice(before).map((b) => b.stream), [true, false]);
});

test("stream: OpenAI's own API is asked for usage; hidden reasoning tokens give thoughtMs from the start", async (t) => {
  const { ask, brain, sent } = await setup(t);
  const lines = linesOf(await ask(await brain('oa', 'hidden', 'openai')));
  assert.deepEqual(sent().at(-1).stream_options, { include_usage: true });
  const done = lines.at(-1);
  assert.equal(done.text, 'Done thinking.');
  assert.equal(done.reasoningTokens, 300);
  assert.equal(done.usage.completion_tokens, 310);
  assert.ok(done.thoughtMs >= 100, `thoughtMs ${done.thoughtMs}`);
  assert.equal(pieces(lines, 'reasoning'), '', 'nothing made up: it showed no reasoning');
});

test('stream: the warm-up ping keeps its tiny budget; Anthropic answers in the done line', async (t) => {
  const { ask, brain, sent, call, fake } = await setup(t);
  const ping = linesOf(await ask(await brain('pg', 'small'), { ping: true, maxTokens: 8 }));
  assert.equal(ping.at(-1).text, 'ok:system:2');
  assert.equal(sent().at(-1).max_tokens, 8);

  await call('PUT', '/api/secrets/brain:cl', { value: 'sk-ant-good' });
  const claude = await ask({ id: 'cl', name: 'Claude', kind: 'anthropic', baseUrl: `${fake.base}/anthropic`, model: 'claude-x' });
  const lines = linesOf(claude);
  assert.deepEqual(lines.map((l) => l.t), ['done']);
  assert.equal(lines[0].text, 'claude:user:true');
  // Anthropic requires a length: the request's
  assert.equal(JSON.parse(fake.log.filter((r) => r.path === '/anthropic/v1/messages').at(-1).body).max_tokens, 50);
});

test('stream: when the app stops reading (it has enough, or the person stopped it), the provider call stops (real HTTP)', async (t) => {
  const { app, fake, cookie, brain } = await setup(t);
  const b = await brain('ss', 'slowstream');
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  fake.state.chatClosed = 0;
  fake.state.chatDelayMs = 5000;
  const ctl = new AbortController();
  const res = await fetch(`${base}/api/ai/chat`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-hostcaster': '1' },
    body: JSON.stringify({ brain: b, system: 's', messages: [{ role: 'user', content: 'Hi' }], stream: true }),
    signal: ctl.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  let got = '';
  while (!got.includes('First words')) {
    const { value, done } = await reader.read();
    if (done) break;
    got += new TextDecoder().decode(value);
  }
  assert.deepEqual(JSON.parse(got.trim().split('\n').at(-1)), { t: 'text', d: 'First words' });
  ctl.abort();
  await reader.cancel().catch(() => undefined);
  for (let i = 0; i < 40 && fake.state.chatClosed < 1; i++) await wait(25);
  assert.equal(fake.state.chatClosed, 1, 'the provider call was dropped');

  // the 200 reaches the app at once, before the model's first word (it knows the server took the request)
  fake.state.quietMs = 600;
  const t0 = Date.now();
  const quiet = await fetch(`${base}/api/ai/chat`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-hostcaster': '1' },
    body: JSON.stringify({ brain: await brain('qh', 'quiet', 'ollama'), system: 's', messages: [{ role: 'user', content: 'Hi' }], stream: true }),
  });
  assert.equal(quiet.status, 200);
  assert.ok(Date.now() - t0 < 400, `headers after ${Date.now() - t0} ms`);
  assert.equal(quiet.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  const all = (await quiet.text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(all.at(-1).text, 'Late but here.');
});
