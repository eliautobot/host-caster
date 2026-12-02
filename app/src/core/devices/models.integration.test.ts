// Models on the PC used from another device, against the REAL server: H (a desktop) runs a stand-in OpenAI-compatible
// model server on ITS localhost (chat completions, TTS bytes, transcription upload, model list); D (a phone) has the
// same synced brain/voice/STT records (runsOn = H, a localhost address it cannot reach) and uses them through the Your
// devices link (the server relay here: Node has no WebRTC), end-to-end encrypted. Then H goes offline: D gets the
// route error, the status says so, and nothing hangs.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { joinUrl, postJson, providerFetch } from '../ai/http';
import { generate, listModels } from '../ai/generate';
import { db } from '../db/db';
import { openaiChat } from '../ai/openai';
import { routed, RouteError, setModelLinks } from '../ai/route';
import { clearModelStatuses, modelStatus } from '../ai/status';
import { STARTER_HOSTS } from '../db/defaults';
import type { Brain, Host, VoiceProvider } from '../types';
import { synthesize, listVoices } from '../voice/voice';
import { ModelGateway, type GatewayProvider } from './gateway';
import { LinkManager } from './link/links';
import { fetchThroughDevice } from './modelFetch';
import { approvedIn } from './stream';
import { HAS_SERVER, pairAndApprove, startRealServer, until, type RealServer } from './testing/realServer';

let server: RealServer;
let model: Server;
let modelBase = '';
const calls: { path: string; auth?: string; bytes: number; type?: string }[] = [];

function body(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts)));
  });
}

/** 180 KB of "audio" the TTS stand-in answers with */
const SPEECH = Buffer.from(Array.from({ length: 180_000 }, (_, i) => (i * 7 + 3) & 0xff));

beforeAll(async () => {
  if (!HAS_SERVER) return;
  server = await startRealServer();
  model = createServer((req, res) => {
    void body(req).then((b) => {
      calls.push({ path: req.url ?? '', auth: req.headers.authorization, bytes: b.length, type: req.headers['content-type'] });
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (req.url === '/v1/models') return json(200, { data: [{ id: 'stand-in-chat' }, { id: 'nomic-embed-text' }] });
      if (req.url === '/v1/audio/voices') return json(200, { voices: ['af_heart', 'am_adam'] });
      if (req.url === '/v1/chat/completions') {
        if (req.headers.authorization !== 'Bearer key-on-the-pc') return json(401, { error: { message: 'bad key' } });
        const j = JSON.parse(b.toString()) as { messages: { content: string }[]; model: string };
        return json(200, { choices: [{ message: { content: `PC heard "${j.messages.at(-1)!.content}" (${j.model})` }, finish_reason: 'stop' }] });
      }
      if (req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        return res.end(SPEECH);
      }
      if (req.url === '/v1/audio/transcriptions') {
        const text = b.toString('latin1');
        const ok = /multipart\/form-data; boundary=/.test(req.headers['content-type'] ?? '') && text.includes('name="model"') && text.includes('filename="utterance.wav"');
        return json(ok ? 200 : 400, ok ? { text: `heard ${b.length} bytes` } : { error: { message: 'not multipart' } });
      }
      json(404, { error: { message: 'no such path' } });
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', () => r()));
  const addr = model.address();
  modelBase = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/v1`;
}, 40_000);

afterAll(async () => {
  setModelLinks(undefined);
  model?.close();
  await server?.stop();
});

describe.skipIf(!HAS_SERVER)('models on the PC from another device (real server)', () => {
  it('chat, model list, TTS bytes and a transcription upload go through the PC; PC offline: route error + status', async () => {
    const email = `pcm-${Date.now()}@example.com`;
    const password = 'correct horse battery staple';
    const h0 = await server.post<{ token: string; user: { id: string } }>('/api/auth/local/signup', { email, password, name: 'DJ', app: true });
    const d0 = await server.post<{ token: string }>('/api/auth/local/login', { email, password, app: true });
    const H = server.client(h0.token, h0.user.id, 'desktop', 'Studio PC');
    const D = server.client(d0.token, h0.user.id, 'android', 'Pixel');
    const managers: LinkManager[] = [];
    try {
      await H.svc.start();
      await H.svc.setup();
      await H.svc.setServing(false); // music sharing off: models do not need it
      await D.svc.start();
      await D.svc.join();
      await pairAndApprove(H.svc, D.svc);
      const hId = H.svc.state.me!.id;
      const dId = D.svc.state.me!.id;
      await until(() => H.svc.isOnline(dId) && D.svc.isOnline(hId), 'presence');

      // the same synced records on both devices; only H holds the key (it was typed there)
      const now = Date.now();
      const brain: Brain = { id: 'b-local', name: 'Ollama', kind: 'openai', preset: 'ollama', baseUrl: modelBase, model: 'stand-in-chat', transport: 'server', runsOn: { deviceId: hId }, createdAt: now, updatedAt: now };
      const voice: VoiceProvider = { id: 'v-kokoro', name: 'Kokoro', kind: 'openai-compatible', baseUrl: modelBase, model: 'kokoro', transport: 'device', runsOn: { deviceId: hId }, createdAt: now, updatedAt: now };
      const stt = { id: 's-speaches', name: 'Speaches', kind: 'openai-compatible', baseUrl: modelBase, model: 'Systran/faster-whisper-small', runsOn: { deviceId: hId } };
      await H.db.brains.put({ ...brain, apiKey: 'key-on-the-pc' });
      await H.db.voices.put(voice);
      const hProviders: Record<string, GatewayProvider> = { 'brain:b-local': { ...brain, apiKey: 'key-on-the-pc' }, 'voice:v-kokoro': voice, 'stt:s-speaches': stt };

      // H: the gateway on its links (music sharing off, models on)
      const gateway = new ModelGateway({
        me: () => H.svc.state.me?.id,
        enabled: () => true,
        approved: (id) => approvedIn(H.svc.state, id),
        provider: async (kind, id) => (kind === 'brain' ? H.db.brains.get(id) : hProviders[`${kind}:${id}`]),
        fetch: (url, init) => fetch(url, init),
      });
      const linksH = new LinkManager({ hub: H.svc.hub, sharing: () => false, respond: (_r, out) => out.error('not_sharing', 'no music'), models: () => true, fetchRespond: gateway.respond, approved: (id) => approvedIn(H.svc.state, id) });
      // D: plays nothing, asks for models
      const linksD = new LinkManager({ hub: D.svc.hub, sharing: () => false, respond: (_r, out) => out.error('not_sharing', 'no'), approved: (id) => approvedIn(D.svc.state, id) });
      managers.push(linksH, linksD);
      linksH.start();
      linksD.start();
      setModelLinks({
        me: () => D.svc.state.me?.id,
        deviceName: (id) => D.svc.deviceName(id),
        online: (id) => D.svc.isOnline(id) || linksD.hasLink(id),
        fetch: (deviceId, provider, req, signal) => fetchThroughDevice(linksD, deviceId, provider, req, signal),
      });
      clearModelStatuses();

      // 1. chat: D's copy has no key and a 'server' transport (ignored: the server cannot reach a PC's localhost)
      const text = await openaiChat(brain, { system: 'You are a radio host.', messages: [{ role: 'user', content: 'Say hi from the PC' }], maxTokens: 40 }, routed('brain', brain, { timeoutMs: 20_000 }));
      expect(text).toBe('PC heard "Say hi from the PC" (stand-in-chat)');
      expect(calls.at(-1)).toMatchObject({ path: '/v1/chat/completions', auth: 'Bearer key-on-the-pc' });
      expect(modelStatus('brain', 'b-local')).toMatchObject({ route: 'via-device', state: 'ok', deviceId: hId, deviceName: 'Studio PC' });
      expect(linksD.stats()[0]).toMatchObject({ device: hId, role: 'player', transport: 'relay' });

      // the model list (the Brains page), embedding models left out
      expect(await listModels(brain)).toEqual(['stand-in-chat']);

      // 2. TTS: 180 KB of audio, byte for byte, through the PC (synthesize, the radio's own call)
      const host: Host = { ...STARTER_HOSTS[0]!, id: 'h1', createdAt: now, updatedAt: now, voice: { ...STARTER_HOSTS[0]!.voice, voiceProviderId: voice.id, voiceId: 'af_heart' } };
      const clip = await synthesize(voice, host, 'Good evening, this is the PC voice.');
      const got = Buffer.from(await clip.arrayBuffer());
      expect(got.length).toBe(SPEECH.length);
      expect(got.equals(SPEECH)).toBe(true);
      expect(modelStatus('voice', 'v-kokoro')).toMatchObject({ route: 'via-device', state: 'ok' });
      expect((await listVoices(voice)).map((v) => v.id)).toEqual(['af_heart', 'am_adam']);

      // 3. speech to text: a recorded utterance uploaded through the PC as multipart
      const wav = new Uint8Array(64_000).fill(1);
      const form = new FormData();
      form.append('model', stt.model);
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav');
      const res = await providerFetch(joinUrl(stt.baseUrl, 'audio/transcriptions'), { method: 'POST', body: form }, routed('stt', stt, { timeoutMs: 20_000 }));
      const heard = (await res.json()) as { text: string };
      expect(heard.text).toMatch(/^heard \d+ bytes$/);
      expect(Number(heard.text.split(' ')[1])).toBeGreaterThan(64_000);
      expect(calls.at(-1)).toMatchObject({ path: '/v1/audio/transcriptions' });

      // a path no provider uses never reaches the model server
      const before = calls.length;
      await expect(postJson(joinUrl(brain.baseUrl!, 'embeddings'), {}, {}, routed('brain', brain, { timeoutMs: 10_000 }))).rejects.toThrow();
      expect(calls.length).toBe(before);

      // 4. H goes offline (the app closed): D's next call fails fast with plain words, the status says why
      linksH.stop();
      H.svc.stop();
      await until(() => !D.svc.isOnline(hId) && !linksD.hasLink(hId), 'D sees H offline', 15_000);
      const t0 = Date.now();
      const err = await openaiChat(brain, { system: 's', messages: [{ role: 'user', content: 'x' }], maxTokens: 5 }, routed('brain', brain, { timeoutMs: 20_000 })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RouteError);
      expect((err as RouteError).state).toBe('device-offline');
      expect((err as Error).message).toBe('Studio PC is offline. Open Host-Caster there to use the Ollama brain.');
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(modelStatus('brain', 'b-local')).toMatchObject({ route: 'via-device', state: 'device-offline', deviceName: 'Studio PC' });

      // 5. with a fallback set on the brain ("When Studio PC can't be reached"), D's hosts keep an AI: the fallback
      // (here a model D reaches itself) answers, and the status says the PC brain fell back
      await db.brains.put({ id: 'b-fallback', name: 'Fallback', kind: 'openai', baseUrl: modelBase, model: 'fallback-model', apiKey: 'key-on-the-pc', transport: 'device', runsOn: null, createdAt: now, updatedAt: now });
      const withFallback: Brain = { ...brain, fallbackId: 'b-fallback' };
      expect(await generate(withFallback, { system: 's', messages: [{ role: 'user', content: 'still there?' }], maxTokens: 20 })).toBe('PC heard "still there?" (fallback-model)');
      expect(modelStatus('brain', 'b-local')).toMatchObject({ state: 'device-offline', fellBack: true });
    } finally {
      for (const m of managers) m.stop();
      setModelLinks(undefined);
      H.svc.stop();
      D.svc.stop();
    }
  }, 90_000);
});
