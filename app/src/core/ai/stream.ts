// Streamed model answers, like any agent harness: what the model does, as it does it. Its reasoning when it shows it
// (reasoning / reasoning_content pieces, or <think>...</think> in the content), the reply as it is written, the tools
// it calls. Nothing here guesses: a model that thinks without showing it streams nothing until its answer.
//
// No fixed time limits. A cloud provider that sends nothing at all (no data, no keep-alive) for CLOUD_IDLE_MS has
// stalled and the request ends (an idle watchdog, as agent apps use). A model on this device or the home network has
// no limit: a slow machine may take minutes to load a model and read a long prompt; the person can always stop it.
// Thinking is never capped: no max_tokens goes with a request. Only the visible reply is held to its length: the
// stream is stopped once the reply (not the reasoning) runs past it, at a sentence end.
import { ProviderError } from './http';

/** What the model is doing right now. */
export type ModelActivity =
  /** a piece of its reasoning */
  | { kind: 'reasoning'; text: string }
  /** a piece of its reply; reset: what came as reply so far was reasoning after all (it was sent as reasoning) */
  | { kind: 'text'; text: string; reset?: boolean }
  /** it called a tool */
  | { kind: 'tool'; name: string };
export type OnActivity = (a: ModelActivity) => void;

/** no data at all from a cloud provider for this long: stalled */
export const CLOUD_IDLE_MS = 120_000;
/** no line from the Host-Caster server for this long (it writes a keep-alive every 15 s while it waits): gone */
export const SERVER_IDLE_MS = 60_000;

/** The provider sent nothing for the idle window. */
export class StallError extends ProviderError {
  override name = 'StallError';
}

/** A tool call as it came (arguments still JSON text). */
export interface RawToolCall {
  id?: string;
  name: string;
  arguments: string;
}

/** What a streamed chat completion gave. */
export interface StreamedChat {
  /** the reply, without reasoning */
  text: string;
  /** the reasoning it showed ('' when none, or hidden) */
  reasoning: string;
  /** reasoning tokens the provider counted (OpenAI reports them even when it hides the reasoning) */
  reasoningTokens: number;
  toolCalls: RawToolCall[];
  finish?: string;
  model?: string;
  /** ms it spent reasoning: first reasoning piece to the first reply or tool piece (hidden reasoning: from the start) */
  thoughtMs?: number;
  /** the reply ran past its length and was stopped at a sentence end */
  cut?: boolean;
}

/** Splits content into reply and <think> reasoning as it streams (tags may be split across pieces). */
export class ThinkSplitter {
  private buf = '';
  private inThink = false;
  private sawOpen = false;
  /** reply text so far (for a late '</think>' without '<think>': it was reasoning) */
  private reply = '';
  constructor(private readonly emit: (a: ModelActivity) => void) {}

  push(piece: string): void {
    this.buf += piece;
    for (;;) {
      if (this.inThink) {
        const i = this.buf.indexOf('</think>');
        if (i >= 0) {
          this.reason(this.buf.slice(0, i));
          this.buf = this.buf.slice(i + 8);
          this.inThink = false;
          continue;
        }
        const keep = partialTail(this.buf, '</think>');
        this.reason(this.buf.slice(0, this.buf.length - keep));
        this.buf = this.buf.slice(this.buf.length - keep);
        return;
      }
      const open = this.buf.indexOf('<think>');
      const close = this.buf.indexOf('</think>');
      if (close >= 0 && (open < 0 || close < open) && !this.sawOpen) {
        // the model's output began inside its reasoning (the template opened <think> for it): all of it was reasoning
        const before = this.reply + this.buf.slice(0, close);
        this.reply = '';
        this.emit({ kind: 'text', text: '', reset: true });
        this.reason(before);
        this.buf = this.buf.slice(close + 8);
        this.sawOpen = true;
        continue;
      }
      if (open >= 0) {
        this.say(this.buf.slice(0, open));
        this.buf = this.buf.slice(open + 7);
        this.inThink = true;
        this.sawOpen = true;
        continue;
      }
      const keep = Math.max(partialTail(this.buf, '<think>'), this.sawOpen ? 0 : partialTail(this.buf, '</think>'));
      this.say(this.buf.slice(0, this.buf.length - keep));
      this.buf = this.buf.slice(this.buf.length - keep);
      return;
    }
  }

  /** The stream ended: what was held back for a possible tag goes out. */
  end(): void {
    if (this.buf) {
      if (this.inThink) this.reason(this.buf);
      else this.say(this.buf);
    }
    this.buf = '';
  }

  private say(t: string) {
    if (!t) return;
    this.reply += t;
    this.emit({ kind: 'text', text: t });
  }

  private reason(t: string) {
    if (t) this.emit({ kind: 'reasoning', text: t });
  }
}

/** How many characters at the end of `s` could be the start of `tag` (held back until the next piece). */
function partialTail(s: string, tag: string): number {
  for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) if (tag.startsWith(s.slice(s.length - n))) return n;
  return 0;
}

/**
 * The reply cut at its length: at the last sentence end inside it (else the last word). `stopped`: the stream was
 * stopped mid-sentence, so a text inside the length is still cut back to its last sentence end.
 */
export function cutAtSentence(text: string, chars: number, stopped = false): string {
  if (text.length <= chars && !stopped) return text.trim();
  const head = text.slice(0, chars);
  const m = /[\s\S]*[.!?…](["')\]]*)(\s|$)/.exec(head);
  if (m && m[0].trim().length >= chars * 0.4) return m[0].trim();
  return head.replace(/\s+\S*$/, '').trim();
}

/** A rough reply length in characters for a token budget (a token is about 4 characters of English). */
export const replyChars = (tokens: number) => Math.round(tokens * 4.5);

interface ChunkChoice {
  delta?: {
    content?: string | null;
    reasoning?: string | null;
    reasoning_content?: string | null;
    tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
  };
  message?: {
    content?: string | null;
    reasoning?: string | null;
    reasoning_content?: string | null;
    tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
  };
  finish_reason?: string | null;
}
interface Chunk {
  model?: string;
  choices?: ChunkChoice[];
  usage?: { completion_tokens_details?: { reasoning_tokens?: number } | null } | null;
  error?: { message?: string } | string;
}

export interface ReadOptions {
  onActivity?: OnActivity;
  /** the reply's length in characters: past it the stream is stopped (tool calls are never cut) */
  replyChars?: number;
  /** stops the request (the reply is long enough, or a stall) */
  stop: () => void;
  /** when the request was sent (for hidden reasoning's time) */
  startedAt?: number;
}

/**
 * Reads an OpenAI-compatible chat completion: a server-sent event stream as it comes, or (a server that does not
 * stream, or a transport that hands the body over whole) the whole answer at once. The caller's idle watchdog wraps it.
 */
export async function readChatCompletion(res: Response, opts: ReadOptions, touch: () => void = () => undefined): Promise<StreamedChat> {
  const t0 = opts.startedAt ?? Date.now();
  const out: StreamedChat = { text: '', reasoning: '', reasoningTokens: 0, toolCalls: [] };
  let firstReasonAt: number | undefined;
  let firstOutAt: number | undefined;
  const calls: (RawToolCall & { announced?: boolean })[] = [];
  const emit = (a: ModelActivity) => {
    if (a.kind === 'reasoning') {
      out.reasoning += a.text;
      firstReasonAt ??= Date.now();
    } else if (a.kind === 'text') {
      if (a.reset) out.text = '';
      else {
        out.text += a.text;
        if (a.text.trim()) firstOutAt ??= Date.now();
      }
    }
    opts.onActivity?.(a);
  };
  const split = new ThinkSplitter(emit);
  let stopped = false;
  let whole = false;
  const apply = (c: Chunk) => {
    if (c.error) throw new ProviderError(typeof c.error === 'string' ? c.error : c.error.message ?? 'The model stopped with an error');
    if (c.model) out.model = c.model;
    const rt = Number(c.usage?.completion_tokens_details?.reasoning_tokens ?? 0);
    if (rt > out.reasoningTokens) out.reasoningTokens = rt;
    const ch = c.choices?.[0];
    if (!ch) return;
    const d = ch.delta ?? ch.message ?? {};
    const r = d.reasoning ?? d.reasoning_content;
    if (typeof r === 'string' && r) emit({ kind: 'reasoning', text: r });
    if (typeof d.content === 'string' && d.content) split.push(d.content);
    for (const [k, tc] of (d.tool_calls ?? []).entries()) {
      const i = 'index' in tc && typeof tc.index === 'number' ? tc.index : k;
      const call = (calls[i] ??= { name: '', arguments: '' });
      if (tc.id) call.id = tc.id;
      if (tc.function?.name) call.name += tc.function.name;
      if (tc.function?.arguments) call.arguments += tc.function.arguments;
      if (call.name && !call.announced) {
        call.announced = true;
        firstOutAt ??= Date.now();
        opts.onActivity?.({ kind: 'tool', name: call.name });
      }
    }
    if (ch.finish_reason) out.finish = ch.finish_reason;
    // the reply is long enough (never while a tool call is being written)
    if (opts.replyChars && !calls.length && out.text.length > opts.replyChars && !stopped) {
      stopped = true;
      out.cut = true;
    }
  };

  const type = res.headers.get('content-type') ?? '';
  if (!/event-stream/i.test(type) && res.body) {
    // the whole answer at once (a server that does not stream): when its reasoning happened is not known
    const raw = await res.text();
    touch();
    whole = true;
    let j: Chunk;
    try {
      j = JSON.parse(raw) as Chunk;
    } catch {
      // some send SSE without the content type
      return finish(parseSse(raw));
    }
    apply(j);
    return finish();
  }
  if (!res.body) {
    whole = true;
    return finish(parseSse(await res.text()));
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      touch();
      pending += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl).replace(/\r$/, '');
        pending = pending.slice(nl + 1);
        const c = sseData(line);
        if (c === 'done') {
          pending = '';
          break;
        }
        if (c) apply(c);
        if (stopped) break;
      }
      if (stopped) break;
    }
    if (!stopped && pending.trim()) {
      const c = sseData(pending.trim());
      if (c && c !== 'done') apply(c);
    }
  } finally {
    if (stopped) {
      opts.stop();
      reader.cancel().catch(() => undefined);
    }
  }
  return finish();

  function parseSse(raw: string) {
    for (const line of raw.split(/\r?\n/)) {
      const c = sseData(line);
      if (c === 'done') break;
      if (c) apply(c);
      if (stopped) break;
    }
    return undefined;
  }

  function finish(_?: unknown): StreamedChat {
    split.end();
    out.toolCalls = calls.filter((c) => c && c.name).map(({ announced: _a, ...c }) => c);
    out.text = out.text.trim();
    if (out.cut && opts.replyChars) out.text = cutAtSentence(out.text, opts.replyChars, true);
    out.reasoning = out.reasoning.trim();
    if (whole) out.thoughtMs = undefined;
    else if (firstReasonAt) out.thoughtMs = (firstOutAt ?? Date.now()) - firstReasonAt;
    else if (out.reasoningTokens > 0) out.thoughtMs = (firstOutAt ?? Date.now()) - t0;
    return out;
  }
}

/** One SSE line: its JSON chunk, 'done' for [DONE], undefined for anything else (comments, event names, blanks). */
function sseData(line: string): Chunk | 'done' | undefined {
  if (!line.startsWith('data:')) return undefined;
  const d = line.slice(5).trim();
  if (!d) return undefined;
  if (d === '[DONE]') return 'done';
  try {
    return JSON.parse(d) as Chunk;
  } catch {
    return undefined;
  }
}

/**
 * Runs `run` with an idle watchdog: `touch()` marks data arriving; `idleMs` without any ends it with a StallError and
 * aborts its signal. No idleMs: no watchdog (only the caller's signal stops it).
 */
export async function watched<T>(
  idleMs: number | undefined,
  signal: AbortSignal | undefined,
  what: string,
  run: (signal: AbortSignal, touch: () => void, stop: () => void) => Promise<T>,
): Promise<T> {
  const ctl = new AbortController();
  const stopOuter = () => ctl.abort(signal?.reason);
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError');
  signal?.addEventListener('abort', stopOuter, { once: true });
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (!idleMs) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      ctl.abort(new StallError(`${what} sent nothing for ${Math.round(idleMs / 1000)} s`));
    }, idleMs);
  };
  arm();
  try {
    return await run(ctl.signal, arm, () => ctl.abort(new DOMException('Long enough', 'AbortError')));
  } catch (err) {
    if (stalled) throw new StallError(`${what} sent nothing for ${Math.round((idleMs ?? 0) / 1000)} s`);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', stopOuter);
  }
}
