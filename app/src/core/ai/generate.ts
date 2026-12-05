// core/ai: one entry point for every brain kind and transport.
// transport 'device' = direct fetch (CapacitorHttp on native); 'server' = the Host-Caster server holds the key.
import { aiProxy, api } from '../api';
import { helperRequest } from '../api/helper';
import { isDesktop } from '../native/desktop';
import type { Brain, GenerateRequest } from '../types';
import { anthropicChat, anthropicModels } from './anthropic';
import { isFallback } from './brains';
import { backupFailed, fallbackIdFor, keepFirstReason, markFellBack } from './fallback';
import { getBrain } from '../db/brains';
import { mergeSignal, ProviderError, type FetchOpts } from './http';
import { openaiChat, openaiModels } from './openai';
import type { OnActivity } from './stream';
import { placePlanHere, planChatThroughDevice, planRouteHere, routed, routesItself } from './route';
import { brainUsable } from './usable';
import { noteAnswered } from './warmth';

/** The scripted fallback does not take prompts; the radio uses its template writer instead. */
export class NoModelError extends Error {
  override name = 'NoModelError';
}

export interface GenerateOptions {
  signal?: AbortSignal;
  /** default 45 s (a background task); 0: no limit of its own (a conversation: the caller's signal ends it) */
  timeoutMs?: number;
  /** what the model does as it does it (core/ai/stream.ts) */
  activity?: OnActivity;
  /** ChatGPT plan: try even while paused after a usage-limit answer (Test) */
  force?: boolean;
  /** this brain only, never its backup (a warm-up must not spend money on a cloud backup) */
  noFallback?: boolean;
}

/** where a ChatGPT plan brain runs from here (core/ai/route.ts planRoute) */
const planVia = (brain: Brain) => (brain.kind === 'chatgpt' ? planRouteHere(brain, isDesktop, api.config?.chatgptPlan !== false) : undefined);

/** The desktop app runs ChatGPT plan brains in its local helper, which holds the ChatGPT sign-in on that computer. */
const viaHelper = (brain: Brain) => planVia(brain) === 'helper';

/** A ChatGPT plan brain placed on another computer: the desktop app there runs it (over the Your devices link). */
const viaDevice = (brain: Brain) => planVia(brain) === 'device';

/**
 * ChatGPT plan brains not placed on a computer run on the server, which holds the user's ChatGPT sign-in; so does
 * Host-Caster AI. A model placed on one of the person's devices (runsOn) is always called from a device: the server
 * cannot reach it.
 */
const viaServer = (brain: Brain) => (brain.transport === 'server' && !routesItself('brain', brain)) || brain.kind === 'chatgpt' || brain.kind === 'hostcaster';

function needsServer(brain: Brain): void {
  if (brain.kind === 'chatgpt' && !api.session) throw new ProviderError('Your ChatGPT plan runs through your Host-Caster server. Sign in to it in Settings, Account.');
  if (brain.kind === 'chatgpt' && api.config?.chatgptPlan === false)
    throw new ProviderError('Your ChatGPT plan runs in the Host-Caster desktop app. Open this brain there once (or pick that computer under Runs on) to use it from this device.');
  if (brain.kind === 'hostcaster' && !api.session) throw new ProviderError('Host-Caster AI needs you signed in to Host-Caster.');
  if (!api.available) throw new ProviderError(`${brain.name} runs through your Host-Caster server, which is not reachable`);
}

/**
 * Returns the model's text (a JSON string when req.json). A brain on another device that cannot be reached lets its
 * fallback brain answer (fallbackId), else the RouteError goes to the caller (the scripted lines stand in).
 */
export async function generate(brain: Brain, req: GenerateRequest, opts: GenerateOptions = {}): Promise<string> {
  try {
    const text = await generateWith(brain, req, opts);
    // a local model that answered is loaded (core/ai/warmth.ts)
    noteAnswered(brain);
    return text;
  } catch (err) {
    if (opts.noFallback) throw err;
    const fb = await backupFor(brain, err);
    if (!fb.brain) throw fb.skipped ? keepFirstReason(err, fb.skipped) : err;
    markFellBack('brain', brain.id);
    try {
      const text = await generateWith(fb.brain, req, opts);
      noteAnswered(fb.brain);
      return text;
    } catch (err2) {
      throw backupFailed(err, fb.brain, err2);
    }
  }
}

/**
 * The backup for `brain` after `err` (a route failure, and a backup that is a real, different brain): `brain` when it
 * can stand in now, `skipped` = why it cannot (signed out, not on the plan: core/ai/usable.ts).
 */
export async function backupFor(brain: Brain, err: unknown): Promise<{ brain?: Brain; skipped?: string }> {
  const id = fallbackIdFor(brain, err);
  const fb = id ? await getBrain(id) : undefined;
  if (!fb || isFallback(fb) || fb.kind === 'connector' || fb.id === brain.id) return {};
  const why = brainUsable(fb);
  return why ? { skipped: why } : { brain: fb };
}

/** the brain that stands in after `err` (a route failure and a usable fallback that is a real, different brain) */
export async function fallbackBrain(brain: Brain, err: unknown): Promise<Brain | undefined> {
  return (await backupFor(brain, err)).brain;
}

async function generateWith(brain: Brain, req: GenerateRequest, opts: GenerateOptions): Promise<string> {
  if (isFallback(brain)) throw new NoModelError('No AI brain: the scripted fallback writes these lines');
  if (brain.kind === 'connector') throw new NoModelError(`${brain.name} sends notes; it does not write breaks`);
  const fo: FetchOpts = { signal: opts.signal, timeoutMs: opts.timeoutMs === 0 ? undefined : (opts.timeoutMs ?? 45_000), activity: opts.activity };
  if (viaHelper(brain)) {
    const res = await helperRequest<{ text: string }>(
      'POST',
      '/api/ai/chat',
      { brain: { kind: brain.kind, model: brain.model }, system: req.system, messages: req.messages, json: req.json, ...(opts.force ? { force: true } : {}) },
      { timeoutMs: 0, signal: mergeSignal(fo) },
    );
    void placePlanHere(brain.id);
    return res.text;
  }
  if (viaDevice(brain)) {
    const res = await planChatThroughDevice<{ text: string }>(brain, { system: req.system, messages: req.messages, json: req.json }, mergeSignal(fo));
    return res.text;
  }
  if (viaServer(brain)) {
    needsServer(brain);
    const res = await aiProxy.chat(
      { brainId: brain.id, system: req.system, messages: req.messages, json: req.json, maxTokens: req.maxTokens, ...(req.ping ? { ping: true } : {}), ...(opts.force ? { force: true } : {}) },
      // the server would wait up to 100 s; the radio's budget (a song's end) is often shorter
      { signal: mergeSignal(fo), brain: { ...brain, transport: 'server' } },
    );
    return res.text;
  }
  const ro = routed('brain', brain, fo);
  if (brain.kind === 'anthropic') return anthropicChat(brain, req, ro);
  return openaiChat(brain, req, ro);
}

export async function listModels(brain: Brain, opts: GenerateOptions = {}): Promise<string[]> {
  if (isFallback(brain) || brain.kind === 'connector') return [];
  const fo: FetchOpts = { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 15_000 };
  if (viaHelper(brain)) return (await helperRequest<{ models: string[] }>('POST', '/api/ai/models', {}, { signal: mergeSignal(fo) })).models.filter(isChatModel);
  // the computer it runs on keeps its model; it is picked in the desktop app there
  if (viaDevice(brain)) return brain.model ? [brain.model] : [];
  if (viaServer(brain)) {
    needsServer(brain);
    return (await aiProxy.models(brain.id, { ...brain, transport: 'server' })).models.filter(isChatModel);
  }
  const ro = routed('brain', brain, fo);
  return (brain.kind === 'anthropic' ? await anthropicModels(brain, ro) : await openaiModels(brain, ro)).filter(isChatModel);
}

/** Model lists mix in embedding, speech and image models (Ollama, OpenAI) that cannot write a break. */
export function isChatModel(id: string): boolean {
  return !/embed|(^|[-_:/.])(bge|rerank(er)?|whisper|tts|dall-e|moderation|transcribe)([-_:/.]|$)/i.test(id);
}

export interface BrainTestResult {
  ok: boolean;
  latencyMs?: number;
  message: string;
  /** what the model said */
  sample?: string;
}

/** Tiny generate() call: proves the address, key and model all work. */
export async function testBrain(brain: Brain): Promise<BrainTestResult> {
  if (isFallback(brain)) return { ok: true, latencyMs: 0, message: 'The scripted fallback works offline, always.' };
  const t0 = Date.now();
  try {
    const sample = await generate(
      brain,
      {
        system: 'You are a host on Host-Caster radio doing a microphone check. Answer in one short spoken sentence. No placeholders like [name], no emojis.',
        messages: [{ role: 'user', content: 'Mic check. Say hello to the listener.' }],
        maxTokens: 60,
      },
      { timeoutMs: 60_000, force: true },
    );
    const latencyMs = Date.now() - t0;
    return { ok: true, latencyMs, message: `Works. Answered in ${(latencyMs / 1000).toFixed(1)} s.`, sample: sample.slice(0, 200) };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - t0, message: err instanceof Error ? err.message : String(err) };
  }
}
