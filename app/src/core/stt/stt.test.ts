// Speech to text from a provider: the request (multipart, model, language, no key through another device), the
// answer's words, the route through the device it runs on, its fallback, and which ears a device listens with.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RouteError, resetRouteMemory, setModelLinks, type LinkRequest, type ModelLinks } from '../ai/route';
import { clearModelStatuses, modelStatus } from '../ai/status';
import { db } from '../db/db';
import type { SttProvider } from '../types';
import { audioFileName, languageHint, parseTranscription, pickEars, spokenWords, transcribe, transcribeWithFallback, transcriptionRequest } from '.';

const stt = (patch: Partial<SttProvider> = {}): SttProvider => ({
  id: 's1',
  name: 'Speaches',
  kind: 'openai-compatible',
  baseUrl: 'http://localhost:8000/v1',
  model: 'Systran/faster-whisper-small',
  transport: 'device',
  runsOn: { deviceId: 'pc' },
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

const audio = () => new Blob([new Uint8Array([26, 69, 223, 163, 1, 2, 3])], { type: 'audio/webm;codecs=opus' });

describe('the transcription request', () => {
  it('multipart with the file, model, language and JSON answer; the key only on a direct call', async () => {
    const { url, init } = transcriptionRequest(stt({ apiKey: 'sk-local' }), audio(), { language: 'en-US' });
    expect(url).toBe('http://localhost:8000/v1/audio/transcriptions');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer sk-local' });
    const form = init.body as FormData;
    expect((form.get('file') as File).name).toBe('speech.webm');
    expect((form.get('file') as File).size).toBe(7);
    expect([form.get('model'), form.get('language'), form.get('response_format')]).toEqual(['Systran/faster-whisper-small', 'en', 'json']);
  });

  it('OpenAI: its own address, gpt-transcribe by default, no language (it takes a list and finds it itself)', () => {
    const p = stt({ kind: 'openai', baseUrl: '', model: '', runsOn: undefined, apiKey: 'sk-cloud' });
    const { url, init } = transcriptionRequest(p, new Blob([new Uint8Array(4)], { type: 'audio/wav' }), { language: 'fr-FR' });
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    const form = init.body as FormData;
    expect([form.get('model'), form.get('language'), form.get('response_format')]).toEqual(['gpt-transcribe', null, null]);
    expect((form.get('file') as File).name).toBe('speech.wav');
    expect(languageHint({ kind: 'openai', model: 'whisper-1' }, 'pt-BR')).toBe('pt');
    expect(languageHint({ kind: 'openai-compatible', model: '' }, 'x')).toBeUndefined();
    expect(() => transcriptionRequest(stt({ baseUrl: ' ' }), audio())).toThrow('Add the address of Speaches');
  });

  it('file names by format', () => {
    expect(['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/wav', ''].map(audioFileName)).toEqual(['speech.webm', 'speech.ogg', 'speech.m4a', 'speech.wav', 'speech.wav']);
  });

  it('the words of JSON, verbose JSON and text answers; silence markers are no words', () => {
    expect(parseTranscription('{"text":" Play  something by Nina Simone. "}')).toBe('Play something by Nina Simone.');
    expect(parseTranscription('{"segments":[{"text":" What is"},{"text":" the weather?"}]}')).toBe('What is the weather?');
    expect(parseTranscription('Hello there\n')).toBe('Hello there');
    expect(parseTranscription('')).toBe('');
    expect(['[BLANK_AUDIO]', '(wind blowing)', '...', ' ', 'Thank you.'].map(spokenWords)).toEqual(['', '', '', '', 'Thank you.']);
  });
});

describe('through the device it runs on', () => {
  let seen: LinkRequest[] = [];
  let online = true;
  let answer: () => Promise<Response> = async () => new Response('{"text":"via the PC"}');
  const links: ModelLinks = {
    me: () => 'phone',
    deviceName: (id) => (id === 'pc' ? 'Studio PC' : undefined),
    online: () => online,
    fetch: async (_d, provider, req) => {
      expect(provider).toEqual({ kind: 'stt', id: 's1' });
      seen.push(req);
      return answer();
    },
  };
  beforeEach(async () => {
    seen = [];
    online = true;
    resetRouteMemory();
    clearModelStatuses();
    setModelLinks(links);
    await db.sttProviders.clear();
  });
  afterEach(() => {
    setModelLinks(undefined);
    vi.unstubAllGlobals();
  });

  it('the recording goes as multipart bytes, never with a key; the status says through Studio PC', async () => {
    expect(await transcribe(stt({ apiKey: 'sk-phone-copy' }), audio(), { language: 'en' })).toBe('via the PC');
    expect(seen[0]).toMatchObject({ method: 'POST', path: 'audio/transcriptions' });
    expect(seen[0]!.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(JSON.stringify(seen[0]!.headers)).not.toContain('sk-');
    const body = new TextDecoder('latin1').decode(seen[0]!.body);
    expect(body).toContain('filename="speech.webm"');
    expect(body).not.toContain('sk-phone-copy');
    expect(modelStatus('stt', 's1')).toMatchObject({ route: 'via-device', state: 'ok', deviceName: 'Studio PC' });
  });

  it('Studio PC offline: its fallback takes the words (status: fell back); without one the RouteError', async () => {
    online = false;
    const err = await transcribe(stt(), audio()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RouteError);
    expect((err as Error).message).toBe('Studio PC is offline. Open Host-Caster there to use Speaches speech to text.');
    expect((err as RouteError).code).toBe('route_stt');
    await db.sttProviders.put(stt({ id: 's-cloud', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', runsOn: undefined, apiKey: 'sk-cloud', model: 'gpt-transcribe' }));
    const direct: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      direct.push(`${url} ${(init.headers as Record<string, string>).Authorization}`);
      return new Response('{"text":"from the cloud"}', { headers: { 'content-type': 'application/json' } });
    });
    const got = await transcribeWithFallback(stt({ fallbackId: 's-cloud' }), audio());
    expect(got).toMatchObject({ text: 'from the cloud', by: { id: 's-cloud' } });
    expect(direct).toEqual(['https://api.openai.com/v1/audio/transcriptions Bearer sk-cloud']);
    expect(modelStatus('stt', 's1')).toMatchObject({ state: 'device-offline', fellBack: true });
    // a model error is not a route problem: no fallback
    online = true;
    answer = async () => new Response('{"error":{"message":"Model Systran/x is not installed"}}', { status: 404 });
    await expect(transcribeWithFallback(stt({ fallbackId: 's-cloud' }), audio())).rejects.toThrow(/not installed/);
    expect(modelStatus('stt', 's1')).toMatchObject({ state: 'model-error' });
  });
});

describe('which ears a device listens with', () => {
  const pc = stt({ id: 'on-pc', runsOn: { deviceId: 'pc' } });
  const cloud = stt({ id: 'cloud', kind: 'openai', runsOn: undefined });
  it('a choice wins; phones and browsers with a recognizer default to it; the desktop app to a provider', () => {
    expect(pickEars({ choice: 'phone', providers: [pc], recognizer: false, me: 'pc' })).toEqual({ kind: 'phone' });
    expect(pickEars({ choice: 'cloud', providers: [pc, cloud], recognizer: true, me: 'pixel' })).toEqual({ kind: 'stt', provider: cloud });
    expect(pickEars({ providers: [pc, cloud], recognizer: true, me: 'pixel' })).toEqual({ kind: 'phone' });
    // the desktop app (no recognizer): the one placed on it, else one placed nowhere, else any
    expect(pickEars({ providers: [cloud, pc], recognizer: false, me: 'pc' })).toEqual({ kind: 'stt', provider: pc });
    expect(pickEars({ providers: [pc, cloud], recognizer: false, me: 'laptop' })).toEqual({ kind: 'stt', provider: cloud });
    expect(pickEars({ providers: [pc], recognizer: false, me: 'laptop' })).toEqual({ kind: 'stt', provider: pc });
    // nothing to listen with: typing (the 'phone' pick on a device without a recognizer)
    expect(pickEars({ providers: [], recognizer: false })).toEqual({ kind: 'phone' });
    // a deleted provider chosen: the default again
    expect(pickEars({ choice: 'gone', providers: [], recognizer: true })).toEqual({ kind: 'phone' });
  });
});
