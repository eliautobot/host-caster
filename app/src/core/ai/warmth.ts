// Is a local model loaded right now? Ollama and LM Studio load a model on its first request (a 26B model takes 30 to
// 120 s) and unload it after a while without requests (Ollama after 5 minutes by default). The app keeps one record
// per brain: the last time it answered. A brain that answered within WARM_IDLE_MS counts as loaded; any other local
// brain may have to wake up first, and its turn waits longer (COLD_START_MS). The radio, the chat and calls share it.
import type { Brain } from '../types';
import { isFallback } from './brains';
import { isLocal } from './openai';
import { runsOnOf } from './place';
import { modelLinks } from './route';

/** a local model that has not answered for this long may have been unloaded (Ollama's default keep-alive is 5 min) */
export const WARM_IDLE_MS = 5 * 60_000;
/** a local brain's turn waits up to this long while its first answer is pending (the model may be loading) */
export const COLD_START_MS = 90_000;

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

/** The brain may be loading: a local brain that has not answered lately. */
export const mayBeCold = (brain: WarmBrain | undefined, now = Date.now()): boolean => Boolean(brain && wakesUp(brain) && !isWarm(brain, now));

/** "Waking up gemma-4-26b on Windows PC…" (the device only when the model runs on another device of theirs). */
export function wakingText(brain: WarmBrain): string {
  const at = runsOnOf('brain', brain);
  const links = modelLinks();
  const dev = at && at.deviceId !== links?.me() ? links?.deviceName(at.deviceId) : undefined;
  return `Waking up ${brain.model || brain.name}${dev ? ` on ${dev}` : ''}…`;
}

/** Tests: every model unloaded. */
export function resetWarmth(): void {
  answered.clear();
}
