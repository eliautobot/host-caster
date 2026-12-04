// Which way a brain takes tools: natively, or the JSON way of asking (a model or server that refuses tools).
// Remembered per brain and model (kv); a JSON verdict is checked again after 14 days.
import { kvGet, kvSet } from '../db';
import type { Brain } from '../types';

export type ToolMode = 'native' | 'json';

const modeKey = (brain: Pick<Brain, 'id' | 'model'>) => `agent:mode:${brain.id}:${brain.model ?? ''}`;

export async function toolMode(brain: Pick<Brain, 'id' | 'model'>): Promise<ToolMode> {
  const row = await kvGet<{ mode: ToolMode; at: number }>(modeKey(brain));
  // re-check a JSON verdict after 14 days (servers and models gain tool support)
  if (row?.value?.mode === 'json' && Date.now() - row.value.at < 14 * 86_400_000) return 'json';
  return 'native';
}

export async function rememberMode(brain: Pick<Brain, 'id' | 'model'>, mode: ToolMode): Promise<void> {
  await kvSet(modeKey(brain), { mode, at: Date.now() });
}
