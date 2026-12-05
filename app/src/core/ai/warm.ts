// Waking a local model before it is needed: one tiny request, never its backup (a warm-up must not spend money on a
// cloud brain), with no time limit and no caller's signal (a slow machine loads a big model as long as it takes, and a
// turn that is stopped does not stop the load). One warm-up per brain at a time; a model that answered lately
// (warmth.ts) is not asked.
import type { Brain } from '../types';
import { generate } from './generate';
import { isWarm, noteAnswered, wakesUp } from './warmth';

const inFlight = new Map<string, Promise<boolean>>();

/** Wakes a local brain (resolves true once it answered; false when it could not be reached). Others: true at once. */
export function warmUp(brain: Brain): Promise<boolean> {
  if (!wakesUp(brain) || isWarm(brain)) return Promise.resolve(true);
  const k = `${brain.id}|${brain.model ?? ''}`;
  const running = inFlight.get(k);
  if (running) return running;
  const p = generate(brain, { system: 'Answer with one word.', messages: [{ role: 'user', content: 'Ready?' }], maxTokens: 8, ping: true }, { timeoutMs: 0, noFallback: true })
    .then(() => {
      noteAnswered(brain);
      return true;
    })
    // an empty or cut-off answer still means the model is loaded and answering
    .catch((err: unknown) => {
      const answeredAnyway = err instanceof Error && /empty answer|spent its answer thinking/i.test(err.message);
      if (answeredAnyway) noteAnswered(brain);
      return answeredAnyway;
    })
    .finally(() => inFlight.delete(k));
  inFlight.set(k, p);
  return p;
}

/** A warm-up for this brain is running now. */
export function warming(brain: Pick<Brain, 'id' | 'model'>): boolean {
  return inFlight.has(`${brain.id}|${brain.model ?? ''}`);
}
