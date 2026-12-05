// Thinking stays on and is never capped (src/ai/thinking.js); answers stream (src/ai/stream.js): the reply apart from
// the <think> reasoning as the pieces come, tags split anywhere, SSE events however the server cuts them.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isLocal, stripThinking } from '../src/ai/thinking.js';
import { DONE, readChatStream, sseEvents, ThinkSplitter } from '../src/ai/stream.js';

/** pieces through a splitter -> the events it sent */
function split(pieces) {
  const out = [];
  const s = new ThinkSplitter((e) => out.push(e));
  for (const p of pieces) s.push(p);
  s.end();
  return out;
}
const joined = (events, t) => events.filter((e) => e.t === t).map((e) => e.d).join('');

async function* chunked(text, size) {
  for (let i = 0; i < text.length; i += size) yield Buffer.from(text.slice(i, i + size));
}
async function collect(gen) {
  const out = [];
  for await (const v of gen) out.push(v);
  return out;
}

describe('thinking on the server', () => {
  it('local servers by preset, or by a private address without one', () => {
    assert.equal(isLocal({ preset: 'lmstudio', baseUrl: 'https://example.com/v1' }), true);
    assert.equal(isLocal({ preset: 'openrouter', baseUrl: 'http://127.0.0.1:1234/v1' }), false);
    assert.equal(isLocal({ baseUrl: 'http://192.168.1.20:11434/v1' }), true);
    assert.equal(isLocal({ baseUrl: 'https://api.groq.com/openai/v1' }), false);
  });

  it('strips reasoning blocks from a whole answer (closed, opening-tag-less, cut off)', () => {
    assert.equal(stripThinking('<think>hmm</think>\n\nHello'), 'Hello');
    assert.equal(stripThinking('pondering...</think>Hi'), 'Hi');
    assert.equal(stripThinking('Answer<think>never closed'), 'Answer');
  });
});

describe('streamed answers', () => {
  it('splits <think> blocks from the reply, tags split across pieces', () => {
    const events = split(['<thi', 'nk>pondering', ' more</th', 'ink>\n\nHello', ' world']);
    assert.equal(joined(events, 'reasoning'), 'pondering more');
    assert.equal(joined(events, 'text'), 'Hello world');
    // reasoning first, then the reply; no tag text ever reaches either
    assert.ok(events.findIndex((e) => e.t === 'text') > events.findLastIndex((e) => e.t === 'reasoning'));
    assert.ok(!JSON.stringify(events).includes('think>'));
  });

  it('a </think> without <think>: a reset, and what came before is reasoning', () => {
    const events = split(['I should greet ', 'them.</th', 'ink>Hi!']);
    const reset = events.findIndex((e) => e.t === 'text' && e.reset);
    assert.ok(reset > 0, JSON.stringify(events));
    assert.equal(events.slice(0, reset).filter((e) => e.t === 'text').map((e) => e.d).join(''), 'I should greet them.');
    assert.equal(joined(events.slice(reset + 1), 'reasoning'), 'I should greet them.');
    assert.equal(joined(events.slice(reset + 1), 'text'), 'Hi!');
  });

  it('a block cut off at the end is reasoning; one byte at a time works too', () => {
    assert.deepEqual(split(['Answer <think>never', ' closed']), [{ t: 'text', d: 'Answer ' }, { t: 'reasoning', d: 'never' }, { t: 'reasoning', d: ' closed' }]);
    const text = '<think>a < b, </thin is not a tag</think>Result: x <thinking> stays';
    const events = split([...text]);
    assert.equal(joined(events, 'reasoning'), 'a < b, </thin is not a tag');
    assert.equal(joined(events, 'text'), 'Result: x <thinking> stays');
  });

  it('reads SSE however it is cut: comments, CRLF, [DONE], multi-line data', async () => {
    const wire = ': keep-alive\r\n\r\ndata: {"a":1}\r\n\r\nevent: x\ndata: {"b":\ndata: 2}\n\ndata:{"c":3}\n\ndata: [DONE]\n\n';
    for (const size of [1, 3, 7, 1000]) assert.deepEqual(await collect(sseEvents(chunked(wire, size))), [{ a: 1 }, { b: 2 }, { c: 3 }, DONE], `size ${size}`);
  });

  it('puts tool calls together from their pieces, one tool event per call', async () => {
    const chunks = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'web_search', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"q' } }, { index: 1, id: 'call_b', function: { name: 'calendar', arguments: '{}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '":"x"}' } }] }, finish_reason: 'tool_calls' }] },
    ];
    async function* events() {
      yield* chunks;
      yield DONE;
    }
    const emitted = [];
    const r = await readChatStream(events(), (e) => emitted.push(e), { tools: true });
    assert.deepEqual(emitted, [{ t: 'tool', name: 'web_search' }, { t: 'tool', name: 'calendar' }]);
    assert.deepEqual(r.toolCalls, [{ id: 'call_a', name: 'web_search', args: { q: 'x' } }, { id: 'call_b', name: 'calendar', args: {} }]);
    assert.equal(r.finish, 'tool_calls');
  });
});
