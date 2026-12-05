// Streamed model answers, like any agent harness: the reply as it is written, the model's reasoning when it streams
// some, the tools it calls. Nothing here guesses or caps: a model that thinks without showing it streams nothing until
// its answer, and no token limit is put on its thinking.
//
// No fixed time limits either. A cloud provider that sends nothing at all (no data, no keep-alive comment) for
// timing.cloudIdleMs has stalled and the request ends (an idle watchdog, as agent apps use). A model on a private or
// loopback address has no limit: a slow home machine may take minutes to load a model and read a long prompt, and
// only the app going away (the person stopped it, or it has enough) ends it.
//
// POST /api/ai/chat with stream: true answers NDJSON, one object per line:
//   {"t":"reasoning","d":"..."}            a piece of the model's reasoning (only when it streams some)
//   {"t":"text","d":"..."}                 a piece of the reply (never the <think> part)
//   {"t":"text","d":"","reset":true}       what came as reply so far was reasoning after all (it follows as reasoning)
//   {"t":"tool","name":"..."}              the model calls a tool (once per call, as soon as its name is known)
//   {"t":"ping"}                           the server is alive while the provider is quiet (timing.pingMs)
//   {"t":"done","text","toolCalls","model","usage","reasoningTokens","thoughtMs"}   last line on success
//   {"t":"error","status","code","message"}                                        last line on a failure
import http from 'node:http';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { HttpError } from '../errors.js';
import { checkUrl, classify } from '../net/egress.js';
import { fromOpenAIToolCalls } from './wire.js';

/**
 * cloudIdleMs: a cloud provider silent this long (not one byte) has stalled; pingMs: while nothing else was written,
 * the app gets a ping this often. Tests shorten both.
 */
export const timing = { cloudIdleMs: 120_000, pingMs: 15_000 };
/** A model server on a private or loopback address (no idle limit). Tests stand a loopback fake in for a cloud. */
export const network = { isPrivate: (address) => classify(address) === 'private' };

const UA = 'Host-Caster/1 (personal radio server)';
/** an error answer is read this far (its message is all that matters) */
export const MAX_ERROR_BODY = 64 * 1024;
/** a whole (not streamed) answer */
export const MAX_JSON_BODY = 4 * 1024 * 1024;
/** one SSE line, and the reply text kept for the done line */
const MAX_LINE = 1024 * 1024;
const MAX_TEXT = 2 * 1024 * 1024;

/** The app stopped waiting (whenGone): the provider request ends at once. */
export const clientGone = () => new HttpError(499, 'client_gone', 'The request was cancelled');
const seconds = (ms) => `${Math.round(ms / 1000)} seconds`;
/** A stream that stalled: no data at all from the provider for the idle window. */
export const stalled = (who, ms = timing.cloudIdleMs) => new HttpError(504, 'timeout', `${who} stopped answering (nothing came for ${seconds(ms)}). Try again.`);

function decoder(encoding) {
  switch ((encoding ?? '').toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return createGunzip();
    case 'deflate':
      return createInflate();
    case 'br':
      return createBrotliDecompress();
    default:
      return undefined;
  }
}

/** Reads an answer's chunks into one Buffer, at most `max` bytes. */
export async function readAll(chunks, max) {
  const parts = [];
  let size = 0;
  for await (const c of chunks) {
    size += c.length;
    if (size > max) throw new HttpError(502, 'too_large', 'The response was too large');
    parts.push(Buffer.from(c));
  }
  return Buffer.concat(parts);
}

/**
 * The idle watchdog: `onStall` once nothing arrived for `ms` (0 = never). `kick()` on every byte that comes.
 */
function watchdog(ms, onStall) {
  let timer;
  return {
    kick() {
      clearTimeout(timer);
      if (ms > 0) timer = setTimeout(onStall, ms);
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

/**
 * A request to a URL a user supplied (their own model server), its answer readable as it arrives. The address is
 * validated and pinned like userRequest (net/http.js): pass the checkUrl() result as `target` to skip a second lookup.
 * Resolves once the answer's headers are in.
 *
 * idleMs: not one byte for this long ends the request with `stall()` (default: a 504 timeout). A private or loopback
 * address, or `local` (a local server by its preset), gets no idle limit at all. `signal`: the app went away (whenGone):
 * the request ends at once with a 499 client_gone.
 *
 * @returns {Promise<{ status: number, type: string, chunks: () => AsyncGenerator<Buffer>, read: (max: number) => Promise<Buffer>, discard: () => void }>}
 */
export async function dialUser(ctx, url, { method = 'POST', headers = {}, body, idleMs = timing.cloudIdleMs, local = false, signal, stall, target } = {}) {
  const t = target ?? (await checkUrl(url, ctx.egress, ctx.resolver));
  if (!t.address) throw new HttpError(500, 'internal', 'refusing to dial without a validated address');
  if (signal?.aborted) throw clientGone();
  const lib = t.url.protocol === 'https:' ? https : http;
  const pinnedLookup = (_host, opts, cb) => {
    if (opts?.all) cb(null, [{ address: t.address, family: t.family }]);
    else cb(null, t.address, t.family);
  };
  const unlimited = local || network.isPrivate(t.address);
  let failure;
  let req;
  const dog = watchdog(unlimited ? 0 : idleMs, () => stop(stall ? stall() : new HttpError(504, 'upstream_timeout', 'The server took too long to answer')));
  const onGone = () => stop(clientGone());
  function stop(err) {
    failure ??= err;
    dog.stop();
    req?.destroy(failure);
  }
  const cleanup = () => {
    dog.stop();
    signal?.removeEventListener('abort', onGone);
  };
  return new Promise((resolve, reject) => {
    req = lib.request(
      t.url,
      {
        method,
        // identity: pieces arrive as the provider sends them (a compressed stream may still come, and is decoded)
        headers: { 'user-agent': UA, 'accept-encoding': 'identity', ...headers },
        lookup: pinnedLookup,
        agent: false,
      },
      (res) => {
        dog.kick();
        const dec = decoder(res.headers['content-encoding']);
        const stream = dec ? res.pipe(dec) : res;
        if (dec) {
          res.on('error', (err) => dec.destroy(err));
          res.on('close', () => {
            if (!res.readableEnded) dec.destroy(failure ?? new Error('aborted'));
          });
        }
        const broke = (err) =>
          failure ?? (err instanceof HttpError ? err : new HttpError(502, 'upstream_error', `The connection to ${t.url.host} broke (${err?.code ?? err?.message ?? 'closed'})`));
        let used = false;
        async function* chunks() {
          if (used) throw new Error('the answer was read already');
          used = true;
          try {
            for await (const c of stream) {
              dog.kick();
              yield c;
            }
            if (failure) throw failure;
          } catch (err) {
            throw broke(err);
          } finally {
            cleanup();
            // read to the end, or given up: the connection is not reused (agent: false)
            req.destroy();
          }
        }
        resolve({
          status: res.statusCode ?? 0,
          type: String(res.headers['content-type'] ?? '').toLowerCase(),
          chunks,
          read: (max) => readAll(chunks(), max),
          discard: () => {
            cleanup();
            req.destroy();
          },
        });
      },
    );
    req.on('error', (err) => {
      cleanup();
      reject(failure ?? (err instanceof HttpError ? err : new HttpError(502, 'upstream_unreachable', `Could not reach ${t.url.host}: ${err.code ?? err.message}`)));
    });
    signal?.addEventListener('abort', onGone, { once: true });
    dog.kick();
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * fetch() to an operator-declared provider (OpenRouter, ChatGPT), its answer readable as it arrives, with the same idle
 * watchdog (every byte keeps it alive) instead of a total time limit.
 * stall(): the error for a stall; unreachable(err): the error when the provider cannot be reached; broke(err): when
 * the answer breaks off while it streams (default: unreachable).
 */
export async function idleFetch(url, init, { idleMs = timing.cloudIdleMs, signal, stall, unreachable, broke = unreachable }) {
  if (signal?.aborted) throw clientGone();
  const ctl = new AbortController();
  let stalledOut = false;
  const dog = watchdog(idleMs, () => {
    stalledOut = true;
    ctl.abort();
  });
  const onGone = () => ctl.abort();
  signal?.addEventListener('abort', onGone, { once: true });
  const cleanup = () => {
    dog.stop();
    signal?.removeEventListener('abort', onGone);
  };
  const why = (err) => (stalledOut ? stall() : signal?.aborted ? clientGone() : err instanceof HttpError ? err : undefined);
  dog.kick();
  let res;
  try {
    res = await fetch(url, { ...init, signal: ctl.signal });
  } catch (err) {
    cleanup();
    throw why(err) ?? unreachable(err);
  }
  dog.kick();
  let used = false;
  async function* chunks() {
    if (used) throw new Error('the answer was read already');
    used = true;
    try {
      if (res.body) {
        for await (const c of res.body) {
          dog.kick();
          yield c;
        }
      }
      if (stalledOut || signal?.aborted) throw why();
    } catch (err) {
      throw why(err) ?? broke(err);
    } finally {
      cleanup();
      ctl.abort();
    }
  }
  return {
    status: res.status,
    ok: res.ok,
    type: String(res.headers.get('content-type') ?? '').toLowerCase(),
    headers: res.headers,
    chunks,
    read: (max) => readAll(chunks(), max),
    text: async (max = MAX_ERROR_BODY) => (await readAll(chunks(), max).catch(() => Buffer.alloc(0))).toString('utf8'),
    discard: () => {
      cleanup();
      ctl.abort();
    },
  };
}

/** An event stream (or a body that is not JSON at all: a stream with a missing content type). */
export const isEventStream = (type) => type.includes('text/event-stream') || (!type.includes('json') && !type.includes('text/html'));

/** The end of an OpenAI-style stream ("data: [DONE]"). */
export const DONE = Symbol('done');

/**
 * Server-sent events from an answer's chunks: yields each data payload parsed (JSON), or DONE for "[DONE]". Comments
 * (": keep-alive") and other fields only kept the connection alive. One data line is one event when it is complete
 * JSON; multi-line data is joined up to the blank line that ends the event.
 */
export async function* sseEvents(chunks) {
  const text = new TextDecoder();
  let buf = '';
  let pending = [];
  /** the event so far: DONE, its JSON, or undefined while it is not complete JSON */
  const parsed = () => {
    const data = pending.join('\n');
    if (data === '[DONE]') return DONE;
    const c = data.trimStart()[0];
    if (c !== '{' && c !== '[') return undefined;
    try {
      return JSON.parse(data);
    } catch {
      return undefined;
    }
  };
  const line = function* (raw) {
    const l = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!l) {
      // the end of an event (anything not JSON in it, a server's own status text, has nothing to read)
      const v = pending.length ? parsed() : undefined;
      pending = [];
      if (v !== undefined) yield v;
      return;
    }
    if (!l.startsWith('data:')) return;
    pending.push(l.slice(5).replace(/^ /, ''));
    const v = parsed();
    if (v !== undefined) {
      pending = [];
      yield v;
    }
  };
  for await (const c of chunks) {
    buf += text.decode(c, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 1);
      yield* line(raw);
    }
    if (buf.length > MAX_LINE) throw new HttpError(502, 'upstream_error', 'The model sent a broken stream');
  }
  buf += text.decode();
  if (buf) yield* line(buf);
  yield* line('');
}

const OPEN = '<think>';
const CLOSE = '</think>';

/** How many characters at the end of `s` could be the start of `tag` (case-insensitive). */
function partialTail(s, tag) {
  for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) if (s.slice(-n).toLowerCase() === tag.slice(0, n)) return n;
  return 0;
}

/**
 * Splits content into reply and <think> reasoning as it streams (tags may be split across pieces). A '</think>' with
 * no '<think>' before it means what came so far was reasoning: a reset, then that text as reasoning. Whitespace before
 * the reply's first word is not sent (the done line's text is trimmed the same way).
 */
export class ThinkSplitter {
  /** @param {(e: object) => void} emit */
  constructor(emit) {
    this.emit = emit;
    this.buf = '';
    this.inThink = false;
    /** a tag was seen: from then on a stray '</think>' is just text */
    this.settled = false;
    /** reply text so far, sent or not (for a late '</think>') */
    this.reply = '';
    this.started = false;
    this.sent = false;
  }

  push(piece) {
    this.buf += piece;
    for (;;) {
      if (this.inThink) {
        const close = /<\/think>/i.exec(this.buf);
        if (close) {
          this.reason(this.buf.slice(0, close.index));
          this.buf = this.buf.slice(close.index + CLOSE.length);
          this.inThink = false;
          continue;
        }
        const keep = partialTail(this.buf, CLOSE);
        this.reason(this.buf.slice(0, this.buf.length - keep));
        this.buf = this.buf.slice(this.buf.length - keep);
        return;
      }
      const open = /<think>/i.exec(this.buf);
      const close = this.settled ? null : /<\/think>/i.exec(this.buf);
      if (close && (!open || close.index < open.index)) {
        // it was thinking all along, without the opening tag
        const before = this.reply + this.buf.slice(0, close.index);
        if (this.sent) this.emit({ t: 'text', d: '', reset: true });
        this.reply = '';
        this.started = false;
        this.sent = false;
        this.settled = true;
        this.reason(before);
        this.buf = this.buf.slice(close.index + CLOSE.length);
        continue;
      }
      if (open) {
        this.text(this.buf.slice(0, open.index));
        this.buf = this.buf.slice(open.index + OPEN.length);
        this.inThink = true;
        this.settled = true;
        continue;
      }
      const keep = Math.max(partialTail(this.buf, OPEN), this.settled ? 0 : partialTail(this.buf, CLOSE));
      this.text(this.buf.slice(0, this.buf.length - keep));
      this.buf = this.buf.slice(this.buf.length - keep);
      return;
    }
  }

  /** The content ended: an open think block was reasoning (cut off), anything else is reply. */
  end() {
    const rest = this.buf;
    this.buf = '';
    if (this.inThink) this.reason(rest);
    else this.text(rest);
  }

  text(s) {
    if (!s) return;
    this.reply += s;
    if (!this.started) {
      s = s.replace(/^\s+/, '');
      if (!s) return;
      this.started = true;
    }
    this.sent = true;
    this.emit({ t: 'text', d: s });
  }

  reason(s) {
    if (s) this.emit({ t: 'reasoning', d: s });
  }
}

/** Reasoning tokens a provider counted (chat completions, Responses API, or a flat field). */
export function reasoningTokensOf(usage) {
  const n = Number(usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Reads an OpenAI-compatible chat completion stream (chunks with choices[0].delta): reasoning (delta.reasoning or
 * delta.reasoning_content), content split from <think> blocks, tool calls put together from their pieces. `emit`
 * gets the NDJSON events as they come; `tools`: tools were offered (only then are tool calls read).
 * @returns {Promise<{ content: string, reasoned: boolean, toolCalls: { id: string, name: string, args: object }[],
 *   finish?: string, model?: string, usage?: object, id?: string }>}
 */
export async function readChatStream(events, emit, { tools = false, who = 'The model', onChunk } = {}) {
  const split = new ThinkSplitter(emit);
  const out = { content: '', reasoned: false, finish: undefined, model: undefined, usage: undefined, id: undefined };
  const calls = [];
  for await (const ev of events) {
    if (ev === DONE) break;
    if (!ev || typeof ev !== 'object') continue;
    if (ev.error) {
      const msg = typeof ev.error === 'string' ? ev.error : (ev.error.message ?? JSON.stringify(ev.error));
      throw new HttpError(502, 'upstream_error', `${who}: ${String(msg).slice(0, 300)}`);
    }
    out.id ??= typeof ev.id === 'string' ? ev.id : undefined;
    out.model ??= typeof ev.model === 'string' ? ev.model : undefined;
    if (ev.usage && typeof ev.usage === 'object') out.usage = ev.usage;
    onChunk?.(ev);
    const choice = Array.isArray(ev.choices) ? ev.choices[0] : undefined;
    if (!choice) continue;
    const d = choice.delta ?? choice.message ?? {};
    const r = d.reasoning ?? d.reasoning_content;
    if (typeof r === 'string' && r) {
      out.reasoned = true;
      emit({ t: 'reasoning', d: r });
    }
    if (typeof d.content === 'string' && d.content) {
      out.content += d.content;
      if (out.content.length > MAX_TEXT) throw new HttpError(502, 'upstream_error', `${who} answered with far too much text`);
      split.push(d.content);
    }
    if (tools && Array.isArray(d.tool_calls)) {
      const fresh = () => (calls[calls.length] = { id: '', name: '', arguments: '' });
      const several = d.tool_calls.length > 1;
      d.tool_calls.forEach((tc) => {
        if (!tc || typeof tc !== 'object') return;
        // a piece belongs to the call at its index; a server without indexes: by id, else a new call per entry when
        // one chunk has several, else the last call
        let call;
        if (Number.isInteger(tc.index) && tc.index >= 0 && tc.index < 64) call = calls[tc.index] ??= { id: '', name: '', arguments: '' };
        else if (tc.id) call = calls.find((c) => c?.id === String(tc.id)) ?? fresh();
        else call = (!several && calls.findLast((c) => c)) || fresh();
        if (tc.id) call.id = String(tc.id);
        const name = tc.function?.name;
        if (typeof name === 'string' && name) {
          if (!call.name) {
            call.name = name;
            emit({ t: 'tool', name });
          } else if (name !== call.name) call.name += name;
        }
        const args = tc.function?.arguments;
        if (typeof args === 'string') call.arguments += args;
        else if (args && typeof args === 'object') call.arguments = JSON.stringify(args);
      });
    }
    if (choice.finish_reason) out.finish = choice.finish_reason;
  }
  split.end();
  const toolCalls = fromOpenAIToolCalls({ tool_calls: calls.filter(Boolean).map((c) => ({ id: c.id, function: { name: c.name, arguments: c.arguments } })) });
  return { ...out, toolCalls };
}

/** The words for an answer with no reply and no tool call. */
export function emptyAnswer(who, { thought, finish }) {
  if (finish === 'length') return `${who} ran out of room before it answered (its context is full). Try a shorter conversation, or pick another model.`;
  if (thought) return `${who} thought but gave no answer. Try again, or pick another model.`;
  return `${who} returned an empty answer`;
}

/**
 * The NDJSON answer of POST /api/ai/chat in stream mode. Nothing is sent until open() (validation errors before it
 * stay normal JSON error answers); then 200, a line per event, a ping while nothing else was written, and one done or
 * error line at the end.
 * @param {import('fastify').FastifyReply} reply
 */
export function ndjsonReply(reply, { pingMs = timing.pingMs } = {}) {
  const out = new PassThrough();
  let opened = false;
  let ended = false;
  let timer;
  let t0 = Date.now();
  let firstReasonAt;
  let firstOutAt;
  const arm = () => {
    clearTimeout(timer);
    if (!ended) timer = setTimeout(() => write({ t: 'ping' }), pingMs);
  };
  // the app went away: fastify destroys this stream; a late write must not throw
  out.on('error', () => undefined);
  function write(obj) {
    if (!opened || ended || out.destroyed || reply.raw.destroyed) return;
    out.write(`${JSON.stringify(obj)}\n`);
    arm();
  }
  function finish() {
    ended = true;
    clearTimeout(timer);
    out.end();
  }
  return {
    get opened() {
      return opened;
    },
    /** 200 and the headers go out now (the app knows the request was taken) */
    open() {
      if (opened) return;
      opened = true;
      t0 = Date.now();
      reply.raw.once('pipe', () => {
        if (!reply.raw.headersSent && !reply.raw.destroyed) reply.raw.flushHeaders();
      });
      reply.code(200).header('content-type', 'application/x-ndjson; charset=utf-8').header('cache-control', 'no-store');
      reply.send(out);
      arm();
    },
    /** one event from the model ({ t: 'reasoning' | 'text' | 'tool', ... }) */
    event(e) {
      const now = Date.now();
      if (e.t === 'reasoning' && e.d) firstReasonAt ??= now;
      else if (e.t === 'text' && e.reset) {
        // what looked like the reply was reasoning: it started when that text did
        firstReasonAt ??= firstOutAt;
        firstOutAt = undefined;
      } else if ((e.t === 'text' && e.d) || e.t === 'tool') firstOutAt ??= now;
      write(e);
    },
    /** the last line on success */
    done(result) {
      const now = Date.now();
      const reasoningTokens = result.reasoningTokens ?? reasoningTokensOf(result.usage);
      const thoughtMs = firstReasonAt !== undefined ? (firstOutAt ?? now) - firstReasonAt : reasoningTokens > 0 ? (firstOutAt ?? now) - t0 : undefined;
      write({
        t: 'done',
        text: result.text ?? '',
        toolCalls: result.toolCalls ?? [],
        model: result.model,
        ...(result.usage ? { usage: result.usage } : {}),
        reasoningTokens,
        ...(thoughtMs !== undefined ? { thoughtMs: Math.max(0, thoughtMs) } : {}),
      });
      finish();
    },
    /** the last line on a failure after the 200 (same codes and words as the JSON answers) */
    fail(err) {
      const known = err instanceof HttpError;
      const status = known && err.statusCode >= 400 ? err.statusCode : 500;
      write({ ...(known && err.extra ? err.extra : {}), t: 'error', status, code: known ? String(err.code).toLowerCase() : 'internal', message: known ? err.message : 'Something went wrong' });
      finish();
    },
  };
}
