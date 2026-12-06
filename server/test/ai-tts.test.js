import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startFakeProviders } from './fake-providers.js';
import { localUser, makeApp } from './helpers.js';

async function setup(t, env = { ALLOW_PRIVATE_FETCH: 'true' }) {
  const fake = await startFakeProviders(t);
  const { app } = await makeApp(t, env);
  const u = await localUser(app);
  const brains = [
    { id: 'oa', name: 'Fake OpenAI', kind: 'openai', preset: 'openai', baseUrl: `${fake.base}/openai/v1`, model: 'small', transport: 'server', apiKey: 'sk-good' },
    { id: 'new', name: 'New model', kind: 'openai', baseUrl: `${fake.base}/openai/v1`, model: 'new-model', transport: 'server', apiKey: 'sk-good' },
    { id: 'bad', name: 'Bad key', kind: 'openai', baseUrl: `${fake.base}/openai/v1`, model: 'small', transport: 'server', apiKey: 'sk-bad' },
    { id: 'cl', name: 'Claude', kind: 'anthropic', baseUrl: `${fake.base}/anthropic`, model: 'claude-x', transport: 'server', apiKey: 'sk-ant-good' },
  ];
  const voices = [
    { id: 'ko', name: 'Kokoro', kind: 'openai-compatible', baseUrl: `${fake.base}/tts/v1`, model: 'kokoro', transport: 'server' },
    { id: 'el', name: 'ElevenLabs', kind: 'elevenlabs', baseUrl: `${fake.base}/eleven`, transport: 'server', apiKey: 'el-good' },
  ];
  const res = await u.call('PUT', '/api/sync', { rev: 0, doc: { hosts: [{id:'host'}, {id:'co'}], stations: [{id:'fm',hostIds:['host','co']}], playlists: [], brains, voices } });
  assert.equal(res.statusCode, 200);
  return { app, fake, ...u };
}

const chat = (brainId, extra = {}) => ({ brainId, system: 'You are a host.', messages: [{ role: 'user', content: 'Hi' }], maxTokens: 50, ...extra });

test('AI proxy: OpenAI-compatible chat with the key from secrets, JSON mode, no token cap, max_completion_tokens retry for the ping', async (t) => {
  const { call, fake } = await setup(t);
  const sentBodies = () => fake.log.filter((r) => r.path === '/openai/v1/chat/completions').map((r) => JSON.parse(r.body));
  const res = await call('POST', '/api/ai/chat', chat('oa'));
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().text, 'ok:system:2');
  const sent = fake.log.find((r) => r.path === '/openai/v1/chat/completions');
  assert.equal(sent.headers.authorization, 'Bearer sk-good');
  // the reply's length is the app's business: nothing caps the model (or its thinking)
  assert.equal(JSON.parse(sent.body).max_tokens, undefined);
  assert.equal(JSON.parse(sent.body).max_completion_tokens, undefined);
  assert.equal(JSON.parse(sent.body).stream, false);

  assert.equal((await call('POST', '/api/ai/chat', chat('oa', { json: true }))).json().text, '{"lines":[]}');

  // a newer model: asked without a cap, it just answers
  const plain = await call('POST', '/api/ai/chat', chat('new'));
  assert.equal(plain.statusCode, 200, plain.body);
  assert.equal(sentBodies().at(-1).max_tokens, undefined);
  // the warm-up ping keeps its exact tiny budget, as max_completion_tokens when the model wants that
  const before = sentBodies().length;
  const ping = await call('POST', '/api/ai/chat', chat('new', { ping: true, maxTokens: 8 }));
  assert.equal(ping.statusCode, 200, ping.body);
  assert.deepEqual(sentBodies().slice(before).map((b) => [b.max_tokens, b.max_completion_tokens]), [[8, undefined], [undefined, 8]]);
});

test('AI proxy: local servers get no JSON mode (Ollama loops on it), thinking left on and stripped, loop retried', async (t) => {
  const { call, fake } = await setup(t);
  const sentBody = () => JSON.parse(fake.log.filter((r) => r.path === '/openai/v1/chat/completions').at(-1).body);
  await call('PUT', '/api/secrets/brain:ol', { value: 'sk-good' });
  const ollama = { id: 'ol', kind: 'openai', preset: 'ollama', baseUrl: `${fake.base}/openai/v1`, model: 'small' };
  const res = await call('POST', '/api/ai/chat', { ...chat(undefined, { json: true }), brain: ollama });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(sentBody().response_format, undefined);
  assert.equal(sentBody().reasoning_effort, undefined);
  assert.equal(sentBody().max_tokens, undefined);
  assert.equal(sentBody().stream, false);

  const thinker = await call('POST', '/api/ai/chat', { ...chat(undefined), brain: { ...ollama, model: 'thinker' } });
  assert.equal(thinker.json().text, 'Hello there');

  // a cloud brain that loops in JSON mode: once more without it
  await call('PUT', '/api/secrets/brain:lp', { value: 'sk-good' });
  const loopy = await call('POST', '/api/ai/chat', { ...chat(undefined, { json: true }), brain: { id: 'lp', kind: 'openai', preset: 'openrouter', baseUrl: `${fake.base}/openai/v1`, model: 'loopy' } });
  assert.equal(loopy.statusCode, 200, loopy.body);
  assert.equal(sentBody().response_format, undefined);
});

test('AI proxy: thinking models keep thinking, never capped: one request, no token budget, no reasoning fields', async (t) => {
  const { call, fake } = await setup(t);
  const sent = () => fake.log.filter((r) => r.path === '/openai/v1/chat/completions').map((r) => JSON.parse(r.body));
  const budget = (b) => b.max_completion_tokens ?? b.max_tokens;
  // a local server's thinking model: nothing asks it not to think, nothing cuts its thoughts short
  await call('PUT', '/api/secrets/brain:lm', { value: 'sk-good' });
  const lm = { id: 'lm', kind: 'openai', preset: 'lmstudio', baseUrl: `${fake.base}/openai/v1`, model: 'deep-thinker' };
  const first = await call('POST', '/api/ai/chat', { ...chat(undefined), brain: lm });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().text, 'Thought it through');
  assert.deepEqual(sent().map((b) => [b.reasoning_effort, b.reasoning, budget(b)]), [[undefined, undefined, undefined]]);

  // a cloud model whose name does not say it thinks, but does: it answers in one request, whatever maxTokens says
  await call('PUT', '/api/secrets/brain:my', { value: 'sk-good' });
  const mystery = { id: 'my', kind: 'openai', preset: 'openrouter', baseUrl: `${fake.base}/openai/v1`, model: 'mystery-7b' };
  const second = await call('POST', '/api/ai/chat', { ...chat(undefined, { maxTokens: 80 }), brain: mystery });
  assert.equal(second.json().text, 'Thought it through');
  assert.deepEqual(sent().slice(1).map((b) => [b.reasoning, budget(b)]), [[undefined, undefined]]);

  // an OpenAI reasoning model reasons at its own default
  await call('PUT', '/api/secrets/brain:g5', { value: 'sk-good' });
  const g5 = { id: 'g5', kind: 'openai', preset: 'openai', baseUrl: `${fake.base}/openai/v1`, model: 'gpt-5-mini' };
  assert.equal((await call('POST', '/api/ai/chat', { ...chat(undefined), brain: g5 })).statusCode, 200);
  assert.equal(sent().at(-1).reasoning_effort, undefined);
  assert.equal(budget(sent().at(-1)), undefined);
  // (asked for the whole answer: no stream_options)
  assert.equal(sent().at(-1).stream_options, undefined);
});

test('AI proxy: too many or too large tools answer tools_too_large (the app asks the JSON way)', async (t) => {
  const { call, fake } = await setup(t);
  const before = fake.log.length;
  const tool = (i, size = 10) => ({ name: `t${i}`, description: 'x', parameters: { type: 'object', properties: { q: { type: 'string', description: 'y'.repeat(size) } } } });
  const many = await call('POST', '/api/ai/chat', chat('oa', { tools: Array.from({ length: 65 }, (_, i) => tool(i)) }));
  assert.equal(many.statusCode, 400);
  assert.equal(many.json().error.code, 'tools_too_large');
  const big = await call('POST', '/api/ai/chat', chat('oa', { tools: [tool(1, 5000)] }));
  assert.equal(big.json().error.code, 'tools_too_large');
  const together = await call('POST', '/api/ai/chat', chat('oa', { tools: Array.from({ length: 40 }, (_, i) => tool(i, 1900)) }));
  assert.equal(together.json().error.code, 'tools_too_large');
  // not a list at all is a broken request, not a size
  assert.equal((await call('POST', '/api/ai/chat', chat('oa', { tools: 'all' }))).json().error.code, 'invalid_request');
  assert.equal(fake.log.length, before, 'no provider call');
});

test('AI proxy: when the app hangs up, the server stops the provider call and tries no more (real HTTP)', async (t) => {
  const { app, fake, cookie, call } = await setup(t);
  await call('PUT', '/api/secrets/brain:sl', { value: 'sk-good' });
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  fake.state.chatClosed = 0;
  const sent = () => fake.log.filter((r) => r.path === '/openai/v1/chat/completions').length;
  const before = sent();
  const ctl = new AbortController();
  const req = fetch(`${base}/api/ai/chat`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-hostcaster': '1' },
    body: JSON.stringify({ ...chat(undefined), brain: { id: 'sl', kind: 'openai', preset: 'groq', baseUrl: `${fake.base}/openai/v1`, model: 'slow' } }),
    signal: ctl.signal,
  }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 200));
  ctl.abort();
  await req;
  for (let i = 0; i < 40 && fake.state.chatClosed < 1; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fake.state.chatClosed, 1, 'the provider call was dropped');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sent() - before, 1, 'no other try');
});

test('AI proxy: upstream key errors are 400 upstream_auth (never 401), unknown brain 404', async (t) => {
  const { call } = await setup(t);
  const bad = await call('POST', '/api/ai/chat', chat('bad'));
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().error.code, 'upstream_auth');
  assert.match(bad.json().error.message, /Incorrect API key/);
  const missing = await call('POST', '/api/ai/chat', chat('nope'));
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'brain_not_found');
  const empty = await call('POST', '/api/ai/chat', chat('oa', { messages: [] }));
  assert.equal(empty.statusCode, 400);
});

test('AI proxy: inline brain (not synced yet) uses its secretRef; Anthropic Messages; model lists', async (t) => {
  const { call, fake } = await setup(t);
  await call('PUT', '/api/secrets/brain:fresh', { value: 'sk-good' });
  const inline = await call('POST', '/api/ai/chat', {
    ...chat(undefined),
    brain: { id: 'fresh', kind: 'openai', baseUrl: `${fake.base}/openai/v1`, model: 'm', apiKey: 'sk-IGNORED' },
  });
  assert.equal(inline.statusCode, 200);
  assert.equal(fake.log.filter((r) => r.path === '/openai/v1/chat/completions').at(-1).headers.authorization, 'Bearer sk-good');

  const claude = await call('POST', '/api/ai/chat', chat('cl', { messages: [{ role: 'assistant', content: 'hey' }] }));
  assert.equal(claude.json().text, 'claude:user:true');
  const sent = fake.log.find((r) => r.path === '/anthropic/v1/messages');
  assert.equal(sent.headers['anthropic-version'], '2023-06-01');

  assert.deepEqual((await call('POST', '/api/ai/models', { brainId: 'oa' })).json().models, ['alpha', 'zeta']);
  assert.deepEqual((await call('POST', '/api/ai/models', { brainId: 'cl' })).json().models, ['claude-x']);
});

test('AI proxy refuses private addresses unless the operator allows them', async (t) => {
  const { call } = await setup(t, {});
  const res = await call('POST', '/api/ai/chat', chat('oa'));
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'blocked_address');
  const { call: call2 } = await setup(t, { FETCH_ALLOW: '127.0.0.0/8' });
  assert.equal((await call2('POST', '/api/ai/chat', chat('oa'))).statusCode, 200);
});

test('TTS proxy: OpenAI-compatible audio (drops unsupported fields), ElevenLabs, voice lists', async (t) => {
  const { call, fake } = await setup(t);
  const res = await call('POST', '/api/tts', { voiceProviderId: 'ko', voiceId: 'af_heart', text: 'Hello there', speed: 1.1, instructions: 'warm' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['content-type'], 'audio/mpeg');
  assert.equal(res.body, 'ID3-af_heart-kokoro');
  const speech = JSON.parse(fake.log.filter((r) => r.path === '/tts/v1/audio/speech').at(-1).body);
  assert.equal(speech.speed, 1.1);

  const elReq = { voiceProviderId: 'el', voiceId: 'v1', text: 'Hi', stationId: 'fm' };
  assert.equal((await call('POST', '/api/tts', {...elReq, hostId:'co'})).json().error.code, 'lead_voice_only');
  assert.ok(!fake.log.some(r => r.path.startsWith('/eleven/v1/text-to-speech')));
  const el = await call('POST', '/api/tts', {...elReq, hostId:'host'});
  assert.equal(el.body, 'EL-v1');
  assert.equal(fake.log.find((r) => r.path.startsWith('/eleven/v1/text-to-speech')).query.output_format, 'mp3_44100_128');

  assert.deepEqual((await call('POST', '/api/tts/voices', { voiceProviderId: 'ko' })).json().voices.map((v) => v.id), ['af_heart', 'am_adam']);
  assert.equal((await call('POST', '/api/tts/voices', { voiceProviderId: 'el' })).json().voices[0].name, 'Rachel');
  assert.equal((await call('POST', '/api/tts', { voiceProviderId: 'ko', text: '' })).statusCode, 400);
  assert.equal((await call('POST', '/api/tts', { voiceProviderId: 'zz', text: 'x' })).json().error.code, 'voice_not_found');
});
