// A stand-in OpenAI-compatible model server for the brains e2e (e2e/brains.e2e.mjs), with the behaviours that make
// hosts go quiet in real life, one per model name:
//   thinker     a thinking model (Gemma 4, Qwen3 ...): it spends THINK tokens (and thinkMs) on reasoning first; streamed,
//               its reasoning comes a few words at a time as it thinks; whole, it counts against max_tokens
//   cold        a local model that is not loaded yet: its first answer takes COLD_MS (LM Studio / Ollama loading it)
//   o-reasoner  an OpenAI reasoning model: it reasons the same way but hides it (only keep-alives while it thinks)
//   plain       a model that just answers
// The app never asks a model not to think: a request with a reasoning switch is logged (switched) for the e2e to fail.
// Every model uses the hosts' tools: asked to add something to the list it calls list_add, then confirms.
//   startFakeLlm({ port, coldMs, think, thinkMs }) -> { base, stop, log }
import http from 'node:http';

export async function startFakeLlm({ port = 0, coldMs = 50_000, think = 300, thinkMs = 1200 } = {}) {
  const log = [];
  let coldLoaded = false;
  const reply = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') return reply(res, 204, {});
    if (req.url.endsWith('/models')) return reply(res, 200, { data: ['thinker', 'cold', 'o-reasoner', 'plain'].map((id) => ({ id, object: 'model' })) });
    if (!req.url.endsWith('/chat/completions')) return reply(res, 404, { error: { message: 'not found' } });
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}');
    const model = String(body.model);
    const budget = Number(body.max_completion_tokens ?? body.max_tokens ?? 4096);
    const effort = body.reasoning_effort;
    const switched = effort !== undefined || body.reasoning !== undefined;
    const entry = { at: Date.now(), model, budget, effort, switched, tools: Array.isArray(body.tools) ? body.tools.length : 0 };
    log.push(entry);
    if (model === 'cold' && !coldLoaded) {
      await new Promise((r) => setTimeout(r, coldMs));
      coldLoaded = true;
    }
    const thinks = model === 'thinker' || model === 'o-reasoner';
    const reasoning = thinks ? think : 0;
    entry.reasoning = reasoning;
    entry.stream = body.stream === true;
    entry.noLimit = body.max_tokens === undefined && body.max_completion_tokens === undefined;
    // streamed (like LM Studio, Ollama, OpenAI): the thinker's reasoning comes as it thinks, a few words at a time
    // over thinkMs (the o-reasoner hides its reasoning, like OpenAI: nothing comes while it thinks), then the answer
    const streaming = body.stream === true;
    let send = () => undefined;
    const THOUGHT = 'The listener is asking something. Let me think about what a radio host would say here, and keep it short.';
    if (streaming) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
      send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (thinks && thinkMs) {
        const words = THOUGHT.split(' ');
        for (const [i, w] of words.entries()) {
          await new Promise((r) => setTimeout(r, thinkMs / words.length));
          if (model === 'thinker') send({ choices: [{ delta: { reasoning_content: (i ? ' ' : '') + w } }] });
          else res.write(': still reasoning\n\n');
        }
      }
    } else if (thinks && thinkMs) await new Promise((r) => setTimeout(r, thinkMs));
    const usage = (completion) => ({ prompt_tokens: 50, completion_tokens: completion, total_tokens: 50 + completion, completion_tokens_details: { reasoning_tokens: reasoning } });
    if (!streaming && reasoning >= budget) {
      // it spent everything thinking: nothing left for the answer (what the real servers send)
      return reply(res, 200, { choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'Let me think about what a radio host would say...' }, finish_reason: 'length' }], usage: usage(budget) });
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const last = messages.at(-1) ?? {};
    const userText = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const text = typeof userText === 'string' ? userText : JSON.stringify(userText);
    const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? t.name);
    const msg = { role: 'assistant', content: '' };
    if (reasoning && !streaming) msg.reasoning_content = 'Thinking it through...';
    const add = /add (.+?) to my list/i.exec(text);
    const asksList = /what'?s on my list|what is on my list/i.test(text);
    if (last.role === 'tool') {
      // answer from what the tool gave back (a real model reads the result)
      const result = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
      const item = /renew the passport/i.exec(result)?.[0];
      msg.content = item ? `You have ${item} on your list.` : 'Done, it is on your list now.';
    } else if (asksList && toolNames.includes('my_list')) {
      msg.tool_calls = [{ id: `call_${Date.now()}`, type: 'function', function: { name: 'my_list', arguments: '{}' } }];
      msg.content = null;
    }
    else if (add && toolNames.includes('list_add')) {
      msg.tool_calls = [{ id: `call_${Date.now()}`, type: 'function', function: { name: 'list_add', arguments: JSON.stringify({ what: add[1] }) } }];
      msg.content = null;
    } else msg.content = 'Hey there, thanks for tuning in! Great to have you with us.';
    if (streaming) {
      if (msg.content) for (const w of msg.content.split(/(?<= )/)) send({ choices: [{ delta: { content: w } }] });
      if (msg.tool_calls) send({ choices: [{ delta: { tool_calls: msg.tool_calls.map((c, index) => ({ index, ...c })) } }] });
      send({ choices: [{ delta: {}, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: usage(reasoning + 20) });
      res.end('data: [DONE]\n\n');
      return;
    }
    reply(res, 200, { choices: [{ message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: usage(reasoning + 20) });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}/v1`,
    log,
    resetCold: () => (coldLoaded = false),
    stop: () => new Promise((r) => server.close(r)),
  };
}
