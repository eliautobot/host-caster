// Streamed model answers (stream.ts): reasoning and reply told apart as they come (tags split across pieces, a model
// whose output starts inside its reasoning), tool calls put together, the reply held to its length at a sentence end,
// and the stall watchdog: a cloud provider that sends nothing ends, a model on the home network never does.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Brain } from '../types';
import { openaiStreamed } from './openai';
import { cutAtSentence, readChatCompletion, StallError, ThinkSplitter, watched, type ModelActivity } from './stream';

const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ choices: [{ delta, ...extra }] });

/** an SSE response whose pieces arrive one by one (each `gapMs` apart), with keep-alive comments if asked */
function sseResponse(chunks: unknown[], gapMs = 0, opts: { comments?: boolean } = {}): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(ctl) {
      for (const c of chunks) {
        if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
        if (opts.comments) ctl.enqueue(enc.encode(': keep-alive\n\n'));
        ctl.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
      }
      ctl.enqueue(enc.encode('data: [DONE]\n\n'));
      ctl.close();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('reasoning and reply, as they come', () => {
  it('<think> tags split across pieces: the inside is reasoning, the rest the reply', () => {
    const seen: ModelActivity[] = [];
    const s = new ThinkSplitter((a) => seen.push(a));
    for (const p of ['Hi! <th', 'ink>Who is ', 'this?</thi', 'nk> Good to ', 'hear you.']) s.push(p);
    s.end();
    const text = seen.filter((a) => a.kind === 'text').map((a) => (a as { text: string }).text).join('');
    const reasoning = seen.filter((a) => a.kind === 'reasoning').map((a) => (a as { text: string }).text).join('');
    expect(text).toBe('Hi!  Good to hear you.');
    expect(reasoning).toBe('Who is this?');
  });

  it('output that began inside the reasoning (no <think>, only </think>): what came first was reasoning, the reply is reset', () => {
    const seen: ModelActivity[] = [];
    const s = new ThinkSplitter((a) => seen.push(a));
    for (const p of ['The listener ', 'wants jazz.</think>', 'Jazz it is!']) s.push(p);
    s.end();
    expect(seen).toContainEqual({ kind: 'text', text: '', reset: true });
    expect(seen.filter((a) => a.kind === 'reasoning').map((a) => (a as { text: string }).text).join('')).toBe('The listener wants jazz.');
    expect(seen.at(-1)).toEqual({ kind: 'text', text: 'Jazz it is!' });
  });

  it('reads a streamed completion: reasoning, reply, tool call pieces, keep-alive comments, usage', async () => {
    const seen: ModelActivity[] = [];
    let touched = 0;
    const r = await readChatCompletion(
      sseResponse(
        [
          chunk({ reasoning: 'Calendar question.' }),
          chunk({ content: 'Checking.' }),
          chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'calendar_day', arguments: '{"day":' } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '"today"}' } }] }, { finish_reason: 'tool_calls' }),
          { choices: [], usage: { completion_tokens_details: { reasoning_tokens: 12 } } },
        ],
        0,
        { comments: true },
      ),
      { onActivity: (a) => seen.push(a), stop: () => undefined },
      () => touched++,
    );
    expect(r).toMatchObject({ text: 'Checking.', reasoning: 'Calendar question.', reasoningTokens: 12, finish: 'tool_calls' });
    expect(r.toolCalls).toEqual([{ id: 'c1', name: 'calendar_day', arguments: '{"day":"today"}' }]);
    expect(seen.map((a) => a.kind)).toEqual(['reasoning', 'text', 'tool']);
    expect(typeof r.thoughtMs).toBe('number');
    expect(touched).toBeGreaterThan(0);
  });

  it('the reply is held to its length at a sentence end and the stream stopped; reasoning never counts', async () => {
    let stopped = false;
    const pieces = [chunk({ reasoning_content: 'r'.repeat(3000) }), ...'One. Two three four. Five six seven eight nine ten.'.split(' ').map((w) => chunk({ content: `${w} ` }))];
    const r = await readChatCompletion(sseResponse(pieces), { replyChars: 25, stop: () => (stopped = true) });
    expect(r.text).toBe('One. Two three four.');
    expect(r.cut).toBe(true);
    expect(stopped).toBe(true);
    expect(r.reasoning).toHaveLength(3000);
  });

  it('cuts at the last sentence end inside the length, else at a word', () => {
    expect(cutAtSentence('Short.', 100)).toBe('Short.');
    expect(cutAtSentence('First one here. Second one is longer than that.', 30)).toBe('First one here.');
    expect(cutAtSentence('no sentence end anywhere in this long line of words', 20)).toBe('no sentence end');
  });
});

describe('no fixed time limits: only a stall watchdog for cloud providers', () => {
  it('watched: data keeps it alive, silence for the idle window ends it with a StallError', async () => {
    const alive = await watched(80, undefined, 'The model', async (_s, touch) => {
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 50));
        touch();
      }
      return 'done';
    });
    expect(alive).toBe('done');
    await expect(
      watched(60, undefined, 'The model', (signal) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason)))),
    ).rejects.toBeInstanceOf(StallError);
  });

  const brain = (patch: Partial<Brain>): Brain => ({ id: 'x', name: 'X', kind: 'openai', model: 'm', transport: 'device', createdAt: 0, updatedAt: 0, ...patch });

  it('a model on the home network may stay silent as long as it needs (no watchdog); a cloud one that goes silent ends', async () => {
    vi.useFakeTimers();
    // a server that answers only after 10 minutes of silence (a slow machine loading a big model)
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 10 * 60_000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(init.signal!.reason);
        });
      });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Finally here.' } }] }), { headers: { 'Content-Type': 'application/json' } });
    }));
    const local = openaiStreamed(brain({ preset: 'lmstudio', baseUrl: 'http://192.168.1.20:1234/v1' }), { messages: [] }, {});
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 10);
    expect((await local).text).toBe('Finally here.');

    const cloud = openaiStreamed(brain({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', name: 'Groq' }), { messages: [] }, {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(120_000 + 10);
    const err = await cloud;
    expect(err).toBeInstanceOf(StallError);
    expect((err as Error).message).toMatch(/Groq sent nothing for 120 s/);
  });
});
