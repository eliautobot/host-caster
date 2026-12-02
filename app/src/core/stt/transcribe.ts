// One utterance (recorded on this device) -> its words, from a speech-to-text provider with OpenAI's API
// (POST <base>/audio/transcriptions, multipart: file + model). Routed like brains and voices (core/ai/route.ts): a
// model on another device of the account goes through that device over the Your devices link, end-to-end encrypted;
// when that device cannot be reached the provider's fallback (fallbackId) takes the words, else the RouteError goes to
// the ears (they let the phone listen, or the call is typed).
import { fallbackIdFor, markFellBack } from '../ai/fallback';
import { joinUrl, providerFetch, ProviderError } from '../ai/http';
import { routed } from '../ai/route';
import { getSttProvider } from '../db/brains';
import type { SttProvider } from '../types';
import { DEFAULT_STT_MODEL } from './presets';

/** a 20 s utterance on a slow computer, or through another device on mobile data */
export const STT_TIMEOUT_MS = 30_000;

export const sttBase = (p: Pick<SttProvider, 'kind' | 'baseUrl'>): string =>
  p.baseUrl?.trim() || (p.kind === 'openai' ? 'https://api.openai.com/v1' : '');

export const sttModel = (p: Pick<SttProvider, 'kind' | 'model'>): string => p.model?.trim() || DEFAULT_STT_MODEL[p.kind];

/** The file name the servers read the format from (OpenAI goes by the extension). */
export function audioFileName(type: string): string {
  const t = type.toLowerCase();
  if (t.includes('webm')) return 'speech.webm';
  if (t.includes('ogg')) return 'speech.ogg';
  if (t.includes('mp4') || t.includes('aac') || t.includes('m4a')) return 'speech.m4a';
  if (t.includes('mpeg') || t.includes('mp3')) return 'speech.mp3';
  return 'speech.wav';
}

/**
 * The language hint (ISO 639-1, 'en' of 'en-US'), helps short answers. OpenAI's gpt-transcribe takes a list
 * (`languages`) instead and finds the language itself: none sent there.
 */
export function languageHint(p: Pick<SttProvider, 'kind' | 'model'>, lang: string | undefined): string | undefined {
  const code = lang?.trim().split(/[-_]/)[0]?.toLowerCase();
  if (!code || !/^[a-z]{2}$/.test(code)) return undefined;
  if (/^gpt-transcribe/.test(sttModel(p))) return undefined;
  return code;
}

/** The request for one utterance. Pure. The key only for a direct call (a device in between adds its own). */
export function transcriptionRequest(p: SttProvider, audio: Blob, opts: { language?: string } = {}): { url: string; init: RequestInit } {
  const base = sttBase(p);
  if (!base) throw new ProviderError(`Add the address of ${p.name}`);
  const form = new FormData();
  form.append('file', audio, audioFileName(audio.type));
  form.append('model', sttModel(p));
  const language = languageHint(p, opts.language);
  if (language) form.append('language', language);
  // LocalAI answers verbose_json unless asked; gpt-transcribe answers JSON as it is
  if (p.kind !== 'openai') form.append('response_format', 'json');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (p.apiKey) headers.Authorization = `Bearer ${p.apiKey}`;
  return { url: joinUrl(base, 'audio/transcriptions'), init: { method: 'POST', headers, body: form } };
}

/** The words of an answer: { text }, { segments: [{ text }] } (verbose), or plain text. Pure. */
export function parseTranscription(body: string): string {
  const raw = body.trim();
  if (!raw) return '';
  if (raw.startsWith('{')) {
    try {
      const j = JSON.parse(raw) as { text?: unknown; segments?: { text?: unknown }[] };
      if (typeof j.text === 'string') return j.text.replace(/\s+/g, ' ').trim();
      if (Array.isArray(j.segments)) return j.segments.map((s) => (typeof s.text === 'string' ? s.text : '')).join(' ').replace(/\s+/g, ' ').trim();
      return '';
    } catch {
      // not JSON after all
    }
  }
  return raw.replace(/\s+/g, ' ');
}

/** The words, or '' when the answer only marks silence or noise ("[BLANK_AUDIO]", "(wind)", "..."). Pure. */
export function spokenWords(text: string): string {
  const t = text.trim();
  return /^(?:\[[^\]]*\]|\([^)]*\)|[.\s…]*)$/.test(t) ? '' : t;
}

export interface TranscribeOptions {
  language?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** One utterance through provider `p` (routed). */
export async function transcribe(p: SttProvider, audio: Blob, opts: TranscribeOptions = {}): Promise<string> {
  const { url, init } = transcriptionRequest(p, audio, opts);
  const res = await providerFetch(url, init, routed('stt', p, { signal: opts.signal, timeoutMs: opts.timeoutMs ?? STT_TIMEOUT_MS }));
  return parseTranscription(await res.text());
}

/** As transcribe(), and when `p`'s device cannot be reached its fallback provider (if any) takes the words. */
export async function transcribeWithFallback(p: SttProvider, audio: Blob, opts: TranscribeOptions = {}): Promise<{ text: string; by: SttProvider }> {
  try {
    return { text: await transcribe(p, audio, opts), by: p };
  } catch (err) {
    const fb = fallbackIdFor(p, err);
    const other = fb ? await getSttProvider(fb) : undefined;
    if (!other) throw err;
    markFellBack('stt', p.id);
    return { text: await transcribe(other, audio, opts), by: other };
  }
}
