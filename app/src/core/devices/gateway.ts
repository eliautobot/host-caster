// Your devices: the gateway on the device a model runs on (the serving side of FETCH, contract .work/pc-models.md 3).
// It answers only: an approved device of the account; while "Let my other devices use the models on this computer" is
// on; a provider in THIS device's own synced records placed on this device (runsOn) with a local address; a path its
// kind uses, with the method it uses. The URL is built from the provider's own base URL (never from the request) and
// the key is added here (the request never carries one). At most 4 at once per device (busy), a body up to 25 MB, an
// answer up to 50 MB. A chat, speech or transcription may wait GENERATE_IDLE_MS for the model's first byte (answers
// are not streamed, and a model that loads cold takes a while); a model list IDLE_MS; then it ends (timeout). The
// requesting device has no limit of its own (its caller's applies), and its cancel stops the call here. Not an open
// proxy.
// ChatGPT plan brains (desktop app only, planChat): a FETCH to PLAN_CHAT_PATH for a ChatGPT plan brain of this
// device's own records placed on this computer goes to the local helper as one chat (system, messages, tools, json)
// with the record's own model; nothing else of the request goes on, and the same limits apply.
import { joinUrl } from '../ai/http';
import { isLocalAddress } from '../ai/local';
import { canRunOn, PLAN_CHAT_PATH, type ModelKind } from '../ai/place';
import type { RunsOn } from '../types';
import type { FetchBody, LinkErrorCode } from './link/protocol';
import { LinkAbort, type FetchResponder, type Outgoing } from './link/session';

export const MAX_FETCHES_PER_PEER = 4;
export const MAX_ANSWER_BYTES = 50 * 1024 * 1024;
/** a model list (GET) without a byte from the model this long ends (timeout) */
export const IDLE_MS = 60_000;
/** a chat, speech or transcription (POST): the model may load cold first and answers in one piece at the end */
export const GENERATE_IDLE_MS = 150_000;
const REFUSE_CLOSE_MS = 200;
/** the desktop helper's own failure (it could not reach the address), core/native PROXY_ERROR_HEADER */
const PROXY_ERROR_HEADER = 'x-hc-proxy-error';

/** What the gateway needs of a brain, voice or speech-to-text provider record on this device. */
export interface GatewayProvider {
  id: string;
  kind: string;
  baseUrl?: string;
  apiKey?: string;
  runsOn?: RunsOn | null;
  /** a ChatGPT plan brain's model (this computer's record decides it, never the request) */
  model?: string;
}

/** A ChatGPT plan chat as this desktop app's helper takes it (desktop/main/helper/server.js POST /api/ai/chat). */
export interface PlanHelperChat {
  brain: { kind: 'chatgpt'; model: string };
  system: string;
  messages: unknown[];
  tools?: unknown[];
  json?: boolean;
}

export interface GatewaySource {
  /** this device's id (Your devices) */
  me(): string | undefined;
  /** "Let my other devices use the models on this computer" */
  enabled(): boolean;
  /** `device` is an approved device of the account right now */
  approved?(device: string): boolean;
  /** a provider of this device's own records */
  provider(kind: ModelKind, id: string): Promise<GatewayProvider | undefined>;
  /** this device's fetch for providers (desktop helper, native HTTP) */
  fetch(url: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response>;
  /** a ChatGPT plan chat in this desktop app's local helper; undefined: this device runs none for the others */
  planChat?(chat: PlanHelperChat, signal: AbortSignal): Promise<Response>;
  /** model lists (default IDLE_MS) */
  idleMs?: number;
  /** chats, speech, transcriptions (default GENERATE_IDLE_MS) */
  generateIdleMs?: number;
  maxAnswer?: number;
}

export class GatewayRefusal extends Error {
  constructor(
    readonly code: LinkErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface Allowed {
  method: 'GET' | 'POST';
  /** relative to the base URL, or from the origin when it starts with '/' */
  path: string;
}

const OPENAI_BRAIN: Allowed[] = [
  { method: 'POST', path: 'chat/completions' },
  { method: 'GET', path: 'models' },
  // Ollama's and LM Studio's own model lists (from the server's origin)
  { method: 'GET', path: '/api/tags' },
  { method: 'GET', path: '/api/v0/models' },
];
const ANTHROPIC_BRAIN: Allowed[] = [
  { method: 'POST', path: 'v1/messages' },
  { method: 'GET', path: 'v1/models' },
];
const VOICE: Allowed[] = [
  { method: 'POST', path: 'audio/speech' },
  { method: 'GET', path: 'audio/voices' },
  { method: 'GET', path: 'models' },
];
const STT: Allowed[] = [
  { method: 'POST', path: 'audio/transcriptions' },
  { method: 'GET', path: 'models' },
];

/** the paths a provider's kind uses */
export function allowedPaths(kind: ModelKind, providerKind: string): Allowed[] {
  if (kind === 'brain') return providerKind === 'anthropic' ? ANTHROPIC_BRAIN : providerKind === 'openai' ? OPENAI_BRAIN : [];
  if (kind === 'voice') return providerKind === 'openai' || providerKind === 'openai-compatible' ? VOICE : [];
  return providerKind === 'openai' || providerKind === 'openai-compatible' ? STT : [];
}

/** query parameters a request may carry ('?limit=100' on Anthropic's model list) */
const QUERY_OK = new Set(['limit']);
const REQUEST_HEADERS = new Set(['content-type', 'accept']);
const ANSWER_HEADERS = ['content-type', 'retry-after', 'x-request-id', 'request-id'];

/** The provider's own URL, method and headers for a FETCH, or a GatewayRefusal. Pure. */
export function gatewayTarget(
  request: Pick<FetchBody, 'provider' | 'method' | 'path' | 'headers'>,
  p: GatewayProvider | undefined,
  me: string | undefined,
): { url: string; method: 'GET' | 'POST'; headers: Record<string, string> } {
  const kind = request.provider.kind;
  if (!p || !me || p.runsOn?.deviceId !== me) throw new GatewayRefusal('not_found', 'That model is not set up to run on this device');
  if (!canRunOn(kind, p) || !isLocalAddress(p.baseUrl)) throw new GatewayRefusal('not_allowed', 'This device only reaches models on its own computer or network for you');
  const [path = '', query] = request.path.split('?', 2) as [string, string | undefined];
  const rule = allowedPaths(kind, p.kind).find((a) => a.path === path);
  if (!rule) throw new GatewayRefusal('bad_request', 'That is not a request this model takes');
  if (rule.method !== request.method) throw new GatewayRefusal('bad_request', `${request.method} is not how this model takes that request`);
  let search = '';
  if (query) {
    const params = new URLSearchParams(query);
    for (const [k, v] of params) if (!QUERY_OK.has(k) || !/^\d{1,4}$/.test(v)) throw new GatewayRefusal('bad_request', 'That request has parameters this device does not pass on');
    search = `?${params.toString()}`;
  }
  const base = p.baseUrl!.trim();
  const url = (path.startsWith('/') ? new URL(base).origin + path : joinUrl(base, path)) + search;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(request.headers)) if (REQUEST_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
  // the key is this device's, added here
  if (p.kind === 'anthropic') {
    if (p.apiKey) headers['x-api-key'] = p.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (p.apiKey) headers.authorization = `Bearer ${p.apiKey}`;
  return { url, method: rule.method, headers };
}

const badPlan = () => new GatewayRefusal('bad_request', 'That is not a chat this brain takes');

/**
 * The helper chat for a FETCH to a ChatGPT plan brain, or a GatewayRefusal. Pure. Only a brain of this device's own
 * records placed on this device; only the chat (system, messages, tools, json) goes on, with the record's own model.
 */
export function planTarget(
  request: Pick<FetchBody, 'provider' | 'method' | 'path'>,
  p: GatewayProvider | undefined,
  me: string | undefined,
  body: Uint8Array,
): PlanHelperChat {
  if (request.provider.kind !== 'brain' || !p || !me || p.kind !== 'chatgpt' || p.runsOn?.deviceId !== me) {
    throw new GatewayRefusal('not_found', 'That brain is not set up to run on this computer');
  }
  if (request.method !== 'POST' || request.path !== PLAN_CHAT_PATH) throw new GatewayRefusal('bad_request', 'That is not a request this brain takes');
  if (!p.model) throw new GatewayRefusal('not_found', 'That brain has no model picked on this computer');
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw badPlan();
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw badPlan();
  const { system, messages, tools, json } = j as Record<string, unknown>;
  if ((system !== undefined && typeof system !== 'string') || !Array.isArray(messages) || (tools !== undefined && !Array.isArray(tools))) throw badPlan();
  return {
    brain: { kind: 'chatgpt', model: p.model },
    system: typeof system === 'string' ? system : '',
    messages,
    ...(tools ? { tools } : {}),
    ...(json === true ? { json: true } : {}),
  };
}

export class ModelGateway {
  private perPeer = new Map<string, number>();
  private total = 0;
  private listeners = new Set<(active: number) => void>();

  constructor(private src: GatewaySource) {}

  /** model requests being answered right now */
  get active(): number {
    return this.total;
  }

  onActive(cb: (active: number) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private count(peer: string, d: number) {
    const n = (this.perPeer.get(peer) ?? 0) + d;
    if (n > 0) this.perPeer.set(peer, n);
    else this.perPeer.delete(peer);
    this.total += d;
    for (const cb of this.listeners) cb(this.total);
  }

  readonly respond: FetchResponder = (request, body, out, link) => {
    if (this.src.approved && !this.src.approved(link.peer)) {
      out.error('not_allowed', 'This device does not answer that device');
      setTimeout(() => link.close('not-approved'), REFUSE_CLOSE_MS);
      return;
    }
    if (!this.src.enabled()) return out.error('not_allowed', 'This device does not let your other devices use its models');
    if ((this.perPeer.get(link.peer) ?? 0) >= MAX_FETCHES_PER_PEER) return out.error('busy', 'This device is answering too many model requests at once');
    this.count(link.peer, 1);
    void this.run(request, body, out).finally(() => this.count(link.peer, -1));
  };

  private async run(request: FetchBody, body: Uint8Array, out: Outgoing): Promise<void> {
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    out.signal.addEventListener('abort', stop);
    // a generation may wait for a model that loads cold; a list answers quickly or not at all
    const idleMs = request.method === 'POST' ? (this.src.generateIdleMs ?? GENERATE_IDLE_MS) : (this.src.idleMs ?? IDLE_MS);
    let idle: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        timedOut = true;
        ctl.abort();
      }, idleMs);
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const p = await this.src.provider(request.provider.kind, request.provider.id);
      const me = this.src.me();
      let call: () => Promise<Response>;
      /** what could not be reached, for the words of a failure */
      let where: string;
      if (request.path === PLAN_CHAT_PATH || p?.kind === 'chatgpt') {
        const planChat = this.src.planChat;
        if (!planChat) throw new GatewayRefusal('not_allowed', 'This device does not run ChatGPT plan brains for your other devices');
        const chat = planTarget(request, p, me, body);
        call = () => planChat(chat, ctl.signal);
        where = 'the Host-Caster helper on this computer';
      } else {
        const target = gatewayTarget(request, p, me);
        call = () =>
          this.src.fetch(target.url, {
            method: target.method,
            headers: target.headers,
            body: target.method === 'POST' ? (body as Uint8Array<ArrayBuffer>) : undefined,
            signal: ctl.signal,
          });
        where = new URL(target.url).host;
      }
      if (out.signal.aborted) return;
      arm();
      let res: Response;
      try {
        res = await call();
      } catch {
        if (out.signal.aborted) return;
        if (timedOut) throw new GatewayRefusal('timeout', 'The model did not answer in time');
        throw new GatewayRefusal('upstream_failed', `This device could not reach ${where}`);
      }
      if (res.headers.get(PROXY_ERROR_HEADER)) {
        const j = (await res.json().catch(() => undefined)) as { error?: { message?: string } } | undefined;
        throw new GatewayRefusal('upstream_failed', j?.error?.message ?? `This device could not reach ${where}`);
      }
      const headers: Record<string, string> = {};
      for (const k of ANSWER_HEADERS) {
        const v = res.headers.get(k);
        if (v) headers[k] = v.slice(0, 2000);
      }
      out.respond({ status: res.status, headers });
      arm();
      if (res.body) {
        reader = res.body.getReader();
        const max = this.src.maxAnswer ?? MAX_ANSWER_BYTES;
        let sent = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          arm();
          sent += value.length;
          if (sent > max) throw new GatewayRefusal('too_large', 'The answer is too large to send to another device');
          await out.write(value);
        }
      }
      out.end();
    } catch (err) {
      if (err instanceof LinkAbort || out.signal.aborted) return;
      if (err instanceof GatewayRefusal) out.error(err.code, err.message);
      else if (timedOut) out.error('timeout', 'The model stopped answering');
      else out.error('upstream_failed', `The model's answer broke off: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(idle);
      out.signal.removeEventListener('abort', stop);
      if (reader) void reader.cancel().catch(() => undefined);
      ctl.abort();
    }
  }
}
