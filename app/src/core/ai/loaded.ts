// Is the model loaded on its server right now? Asked of the server itself, never guessed: Ollama lists the models in
// memory (GET /api/ps), LM Studio says each model's state (GET /api/v0/models/<id>). Any other server, a model reached
// through another device, or no answer within a few seconds: unknown (undefined), and nothing claims it is loading.
import type { Brain } from '../types';
import { getJson, type FetchOpts } from './http';
import { isLocal, isOllama } from './openai';

const ASK_MS = 3000;

const isLmStudio = (brain: Brain) => brain.preset === 'lmstudio' || /:1234(\/|$)/.test(brain.baseUrl ?? '');

/** true: loaded; false: its server says it is not (the next answer waits for it to load); undefined: unknown. */
export async function modelLoaded(brain: Brain, opts: Pick<FetchOpts, 'signal' | 'via'> = {}): Promise<boolean | undefined> {
  if (brain.kind !== 'openai' || !brain.baseUrl || !brain.model || !isLocal(brain)) return undefined;
  const origin = brain.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const model = brain.model.toLowerCase();
  try {
    if (isOllama(brain)) {
      const j = await getJson<{ models?: { name?: string; model?: string }[] }>(`${origin}/api/ps`, {}, { ...opts, timeoutMs: ASK_MS });
      const names = (j.models ?? []).flatMap((m) => [m.name, m.model]).filter((n): n is string => Boolean(n)).map((n) => n.toLowerCase());
      // "llama3.2" is "llama3.2:latest" in the list
      return names.some((n) => n === model || n === `${model}:latest` || n.split(':')[0] === model);
    }
    if (isLmStudio(brain)) {
      const j = await getJson<{ state?: string }>(`${origin}/api/v0/models/${encodeURIComponent(brain.model)}`, {}, { ...opts, timeoutMs: ASK_MS });
      return j.state === 'loaded' ? true : j.state === 'not-loaded' ? false : undefined;
    }
  } catch {
    // an older server without these, or not reachable this way
  }
  return undefined;
}
