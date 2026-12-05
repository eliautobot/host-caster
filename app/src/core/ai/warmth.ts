// Should a local model be woken ahead of time? Ollama and LM Studio load a model on its first request (a 26B model
// takes 30 to 120 s, longer on a slow machine) and unload it after a while without requests (Ollama after 5 minutes by
// default). The app keeps one record per brain: the last time it answered. A brain that answered within WARM_IDLE_MS
// is not woken again (core/ai/warm.ts). What the screen says about loading comes from the server itself (loaded.ts).
import type { Brain } from '../types';
import { isFallback } from './brains';
import { isLocal } from './openai';
import { runsOnOf } from './place';

/** a local model that has not answered for this long may have been unloaded (Ollama's default keep-alive is 5 min) */
export const WARM_IDLE_MS = 5 * 60_000;

type WarmBrain = Pick<Brain, 'id' | 'kind' | 'model' | 'name' | 'baseUrl' | 'preset' | 'runsOn'>;

const answered = new Map<string, number>();
const key = (brain: Pick<Brain, 'id' | 'model'>) => `${brain.id}|${brain.model ?? ''}`;

/** A model on this computer, the local network or one of the person's devices: it may need to load first. */
export function wakesUp(brain: WarmBrain | undefined): boolean {
  if (!brain || isFallback(brain as Brain)) return false;
  if (brain.kind !== 'openai' && brain.kind !== 'anthropic') return false;
  return (brain.kind === 'openai' && isLocal(brain as Brain)) || Boolean(runsOnOf('brain', brain));
}

/** The brain answered just now: its model is loaded. */
export function noteAnswered(brain: Pick<Brain, 'id' | 'model'>, now = Date.now()): void {
  answered.set(key(brain), now);
}

/** A local brain that answered within WARM_IDLE_MS (cloud brains are always ready). */
export function isWarm(brain: WarmBrain, now = Date.now()): boolean {
  if (!wakesUp(brain)) return true;
  const at = answered.get(key(brain));
  return at !== undefined && now - at < WARM_IDLE_MS;
}

/** Tests: every model unloaded. */
export function resetWarmth(): void {
  answered.clear();
}
