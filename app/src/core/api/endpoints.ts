// Typed server endpoints (owner: server agent). Every call needs a signed-in session unless noted;
// callers check `api.available` / `api.session` first and fall back to local data.
import { db } from '../db/db';
import { kvGet, kvSet } from '../db/kv';
import type { AgentMessage, Brain, CalendarEvent, ChatMessage, EmailSummary, InboxItem, ServerTrack, ToolCall, ToolSpec, VoiceProvider } from '../types';
import { api, ApiError, request } from './client';
import { SERVER_IDLE_MS, watched, type OnActivity } from '../ai/stream';

export interface AiProxyRequest {
  brainId: string;
  system: string;
  messages: (ChatMessage | AgentMessage)[];
  /** the hosts' lookups (core/agent); the answer may then carry toolCalls */
  tools?: ToolSpec[];
  json?: boolean;
  maxTokens: number;
  temperature?: number;
  /** ChatGPT plan brains: ask even while paused after a usage-limit answer (the Test button) */
  force?: boolean;
}

const needSession = (what: string) => {
  if (!api.session) throw new ApiError(401, 'not_signed_in', `Sign in to your Host-Caster server to use ${what}`);
};

/**
 * The server looks the brain/voice up in the synced doc. A record created a moment ago may not be synced yet (or is
 * still a draft in its sheet: Test, Load models), so the config goes along inline (never the key: that is uploaded
 * to the server's secrets first). `given` is the record as the caller has it; otherwise it is read from this device.
 */
async function inlineProvider(kind: 'brain' | 'voice', id: string, given?: Brain | VoiceProvider) {
  const rec = given ?? (kind === 'brain' ? await db.brains.get(id) : await db.voices.get(id));
  if (!rec) return undefined;
  const secretRef = rec.secretRef || `${kind}:${rec.id}`;
  if (rec.apiKey) {
    const sentKey = `sync:sent:${secretRef}`;
    const prev = (await kvGet<string>(sentKey))?.value;
    if (prev !== rec.apiKey.slice(-6) + rec.apiKey.length) {
      await request('PUT', `/api/secrets/${encodeURIComponent(secretRef)}`, { value: rec.apiKey });
      await kvSet(sentKey, rec.apiKey.slice(-6) + rec.apiKey.length);
    }
  }
  const { apiKey: _k, ...rest } = rec as typeof rec & { apiKey?: string };
  return { ...rest, secretRef };
}

/**
 * One more try after a hiccup on the way (the connection dropped, the server or its provider had a bad moment), when
 * the caller still waits: a host's line or reply then keeps its own voice and AI instead of the device's stand-in.
 * Not after a time-out (the wait is used up) or a refusal that will not change.
 */
export async function onceMore<T>(fn: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const again = err instanceof ApiError && (err.code === 'offline' || err.status === 502 || err.status === 503 || err.status === 504);
    if (!again || signal?.aborted) throw err;
    await new Promise((r) => setTimeout(r, RETRY_AFTER_MS));
    if (signal?.aborted) throw err;
    return fn();
  }
}
const RETRY_AFTER_MS = 400;

/** A streamed answer from the server, whole (core/ai/stream.ts StreamedChat, the server's side of it). */
export interface AiStreamed {
  text: string;
  model?: string;
  toolCalls?: ToolCall[];
  reasoning: string;
  reasoningTokens?: number;
  thoughtMs?: number;
}

/**
 * Reads the server's streamed answer (application/x-ndjson, server/src/routes/ai.js): one JSON object per line,
 * {t: reasoning|text|tool|ping|done|error}. An older server answers JSON in one piece: that is read too.
 */
export async function readServerStream(res: Response, activity: OnActivity | undefined, touch: () => void, onData: () => void = () => undefined): Promise<AiStreamed> {
  const type = res.headers.get('content-type') ?? '';
  if (!/ndjson/i.test(type)) {
    const j = (await res.json()) as { text?: string; model?: string; toolCalls?: ToolCall[] };
    return { text: j.text ?? '', model: j.model, toolCalls: j.toolCalls, reasoning: '' };
  }
  let reasoning = '';
  let done: AiStreamed | undefined;
  const line = (raw: string) => {
    if (!raw.trim()) return;
    let m: { t?: string; d?: string; reset?: boolean; name?: string; status?: number; code?: string; message?: string } & Partial<AiStreamed>;
    try {
      m = JSON.parse(raw) as typeof m;
    } catch {
      return;
    }
    if (m.t === 'reasoning' && m.d) {
      reasoning += m.d;
      onData();
      activity?.({ kind: 'reasoning', text: m.d });
    } else if (m.t === 'text') {
      onData();
      activity?.({ kind: 'text', text: m.d ?? '', ...(m.reset ? { reset: true } : {}) });
    } else if (m.t === 'tool' && m.name) {
      onData();
      activity?.({ kind: 'tool', name: m.name });
    } else if (m.t === 'done') {
      done = { text: m.text ?? '', model: m.model, toolCalls: m.toolCalls, reasoning, reasoningTokens: m.reasoningTokens, thoughtMs: m.thoughtMs };
    } else if (m.t === 'error') {
      throw new ApiError(m.status ?? 502, m.code ?? 'upstream_error', m.message ?? 'The model stopped with an error');
    }
  };
  if (!res.body) {
    for (const l of (await res.text()).split('\n')) line(l);
  } else {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let pending = '';
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      touch();
      pending += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf('\n')) >= 0) {
        line(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
    }
    line(pending);
  }
  if (!done) throw new ApiError(502, 'upstream_error', 'The answer stopped before it was complete');
  return done;
}

export const aiProxy = {
  /** One answer in one piece (the radio's breaks). No limit of its own: the caller's signal ends it. */
  async chat(req: AiProxyRequest, opts: { signal?: AbortSignal; brain?: Brain } = {}) {
    needSession('this brain');
    const brain = await inlineProvider('brain', req.brainId, opts.brain);
    return onceMore(() => request<{ text: string; model?: string; toolCalls?: ToolCall[] }>('POST', '/api/ai/chat', { ...req, brain }, { timeoutMs: 0, signal: opts.signal }), opts.signal);
  },
  /**
   * One answer, streamed: what the model does goes to `activity` as it happens. The server writes a keep-alive line
   * while the model is silent, so a server that sends nothing for SERVER_IDLE_MS is gone; there is no other limit.
   */
  async chatStream(req: AiProxyRequest, opts: { signal?: AbortSignal; brain?: Brain; activity?: OnActivity } = {}): Promise<AiStreamed> {
    needSession('this brain');
    const brain = await inlineProvider('brain', req.brainId, opts.brain);
    let streamed = false;
    const once = () =>
      watched(SERVER_IDLE_MS, opts.signal, 'The Host-Caster server', async (signal, touch) => {
        const res = await request<Response>('POST', '/api/ai/chat', { ...req, brain, stream: true }, { raw: true, timeoutMs: 0, signal, stream: true });
        touch();
        return readServerStream(res, opts.activity, touch, () => (streamed = true));
      });
    try {
      return await once();
    } catch (err) {
      // a server that could not be reached or a hiccup before anything came: once more, like chat()
      const again = !streamed && err instanceof ApiError && (err.code === 'offline' || err.status === 502 || err.status === 503 || err.status === 504);
      if (!again || opts.signal?.aborted) throw err;
      await new Promise((r) => setTimeout(r, RETRY_AFTER_MS));
      if (opts.signal?.aborted) throw err;
      return once();
    }
  },
  async models(brainId: string, given?: Brain) {
    needSession('this brain');
    const brain = await inlineProvider('brain', brainId, given);
    return request<{ models: string[] }>('POST', '/api/ai/models', { brainId, brain });
  },
};

export const ttsProxy = {
  async speak(
    req: { standardOnly?: boolean; stationId?: string; hostId?: string; voiceProviderId: string; voiceId: string; text: string; speed?: number; instructions?: string },
    opts: { signal?: AbortSignal; provider?: VoiceProvider } = {},
  ): Promise<Blob> {
    needSession('this voice');
    const voice = await inlineProvider('voice', req.voiceProviderId, opts.provider);
    const res = await onceMore(() => request<Response>('POST', '/api/tts', { ...req, voice }, { raw: true, timeoutMs: 100_000, signal: opts.signal }), opts.signal);
    return res.blob();
  },
  async voices(voiceProviderId: string, given?: VoiceProvider) {
    needSession('this voice');
    const voice = await inlineProvider('voice', voiceProviderId, given);
    return request<{
      voices: { id: string; name: string; provider?: string; gender?: string; language?: string; languages?: string[]; premium?: boolean; replaces?: unknown[]; standIn?: { id?: unknown; name?: unknown } }[];
    }>('POST', '/api/tts/voices', {
      voiceProviderId,
      voice,
    });
  },
};

export interface GoogleCalendarEvent extends CalendarEvent {
  /** all-day events: the local date (YYYY-MM-DD) */
  startDate?: string;
  endDate?: string;
  calendar?: string;
}

export interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
}

export const integrations = {
  /** Google Calendar, next `hours` hours, every visible calendar. */
  calendar: (hours = 36) => request<{ events: GoogleCalendarEvent[]; calendars: number; timeZone?: string; partial?: boolean }>('GET', `/api/google/calendar?hours=${hours}`),
  /** What changed since the last check (heads-ups while the radio plays): cheap, every few minutes. */
  watch: (q: { since?: number; historyId?: string; hours?: number }) =>
    request<{ calendar?: { changed: unknown[]; checkedAt: number }; gmail?: { historyId: string; messages: unknown[] } }>(
      'GET',
      `/api/google/watch?${new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]))}`,
    ),
  /** Gmail unread, important first. */
  email: (max = 10) => request<{ messages: EmailSummary[]; unread: number }>('GET', `/api/google/gmail?max=${max}`),
  /** ICS / RSS through the server (no CORS). */
  fetchText: (url: string) => request<{ text: string; contentType?: string; url?: string }>('POST', '/api/fetch-text', { url }),
  googleStatus: () => request<{ connected: boolean; email?: string; scopes: string[] }>('GET', '/api/google/status'),
  imap: {
    get: () => request<({ configured: false } | ({ configured: true } & ImapSettings))>('GET', '/api/imap'),
    test: (s: Partial<ImapSettings> & { password?: string }) => request<{ ok: true; unread: number }>('POST', '/api/imap/test', s),
    save: (s: ImapSettings & { password?: string }) => request<{ configured: true; unread: number } & ImapSettings>('PUT', '/api/imap', s),
    remove: () => request<void>('DELETE', '/api/imap'),
    summary: (max = 10) => request<{ messages: EmailSummary[]; unread: number }>('GET', `/api/imap/summary?max=${max}`),
  },
};

const ONE_SHOT: InboxItem['kind'][] = ['segment', 'song_request', 'life_event'];

export const inbox = {
  /**
   * Items AI apps sent since the last poll. One-shot items (segments, song requests, life events) are marked
   * delivered on the server once this device has them; notes stay until they expire so every device can use them.
   */
  async poll(): Promise<{ items: InboxItem[] }> {
    const res = await request<{ items: InboxItem[] }>('GET', '/api/inbox');
    const ids = res.items.filter((i) => ONE_SHOT.includes(i.kind)).map((i) => i.id);
    if (ids.length) await request('POST', '/api/inbox/consume', { ids }).catch(() => undefined);
    return res;
  },
  consume: (ids: string[]) => request<{ consumed: number }>('POST', '/api/inbox/consume', { ids }),
  remove: (id: string) => request<void>('DELETE', `/api/inbox/${encodeURIComponent(id)}`),
};

/** What is on air, for AI apps that ask (MCP now_playing). Best effort, never throws. */
export async function reportNowPlaying(np: {
  playing: boolean;
  station?: string;
  track?: { title: string; artist: string; album?: string };
  hosts?: string[];
  onAir?: boolean;
  speaking?: string;
}): Promise<void> {
  if (!api.available || !api.session) return;
  // the server keeps the song on air only for an AI app's now_playing: without an AI app connection it never goes there
  if (!(await aiAppsConnected())) return;
  await request('POST', '/api/now-playing', np).catch(() => undefined);
}

let aiApps: { value: boolean; at: number } | undefined;
const AI_APPS_TTL = 10 * 60_000;

/** The account has an AI app connection (asked at most every 10 minutes; a change in Settings asks again). */
export async function aiAppsConnected(now = Date.now()): Promise<boolean> {
  if (aiApps && now - aiApps.at < AI_APPS_TTL) return aiApps.value;
  try {
    const { connectors: list } = await request<{ connectors: unknown[] }>('GET', '/api/connectors');
    aiApps = { value: list.length > 0, at: now };
  } catch {
    return aiApps?.value ?? false;
  }
  return aiApps.value;
}

/** AI app connections changed (made, removed): ask again before the next song is reported. */
export function forgetAiApps(): void {
  aiApps = undefined;
}

export interface Connector {
  id: string;
  name: string;
  url?: string;
  createdAt: number;
  lastUsedAt?: number;
}

export const connectors = {
  list: () => request<{ connectors: Connector[] }>('GET', '/api/connectors'),
  create: (name: string) => (forgetAiApps(), request<Connector>('POST', '/api/connectors', { name })),
  rename: (id: string, name: string) => request<Connector>('PATCH', `/api/connectors/${encodeURIComponent(id)}`, { name }),
  remove: (id: string) => (forgetAiApps(), request<void>('DELETE', `/api/connectors/${encodeURIComponent(id)}`)),
};

export const secrets = {
  list: () => request<{ secrets: { ref: string; hint: string; updatedAt: number }[] }>('GET', '/api/secrets'),
  get: (ref: string) => request<{ ref: string; value: string }>('GET', `/api/secrets/${encodeURIComponent(ref)}`),
  put: (ref: string, value: string) => request<{ ref: string }>('PUT', `/api/secrets/${encodeURIComponent(ref)}`, { value }),
  remove: (ref: string) => request<void>('DELETE', `/api/secrets/${encodeURIComponent(ref)}`),
};

export interface YouTubeItem {
  videoId: string;
  title: string;
  channel: string;
  thumbnail?: string;
  durationMs?: number;
}

export const youtube = {
  /** Includes { id: 'LL', title: 'Liked videos', liked: true } first. */
  playlists: () =>
    request<{ playlists: { id: string; title: string; count: number; thumbnail?: string; liked?: boolean }[] }>(
      'GET',
      '/api/google/youtube/playlists',
    ),
  playlist: (id: string, limit = 200) =>
    request<{ items: YouTubeItem[] }>('GET', `/api/google/youtube/playlist/${encodeURIComponent(id)}?limit=${limit}`),
  search: (q: string, opts: { music?: boolean; max?: number } = {}) =>
    request<{ items: YouTubeItem[] }>(
      'GET',
      `/api/google/youtube/search?q=${encodeURIComponent(q)}${opts.music === false ? '&music=0' : ''}${opts.max ? `&max=${opts.max}` : ''}`,
    ),
};

let streamKey = '';

export const serverLibrary = {
  /** Also refreshes the stream key that stream/art URLs carry (audio elements cannot send headers). */
  async tracks() {
    const res = await request<{ tracks: ServerTrack[]; streamKey: string; scanning: boolean }>('GET', '/api/library/tracks');
    streamKey = res.streamKey;
    return res;
  },
  streamUrl: (id: string) => api.url(`/api/library/stream/${encodeURIComponent(id)}${streamKey ? `?k=${streamKey}` : ''}`),
  artUrl: (id: string) => api.url(`/api/library/art/${encodeURIComponent(id)}${streamKey ? `?k=${streamKey}` : ''}`),
  rescan: () => request<{ count: number; changed: number; removed: number }>('POST', '/api/library/rescan', undefined, { timeoutMs: 600_000 }),
};
