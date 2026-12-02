// "Runs on": which providers can carry `runsOn` and what a new or edited one gets by default. Pure.
// `runsOn`: { deviceId } = the device of the account whose network reaches the model; null = every device reaches it
// (a server they all see, the person said so); missing = not decided yet (a provider made before this feature).
import type { RunsOn } from '../types';
import { isLocalAddress } from './local';

/** brain, voice or speech to text (the three kinds of model the hosts use) */
export type ModelKind = 'brain' | 'voice' | 'stt';

/** The fields of a brain, voice or speech-to-text provider that decide where it runs. */
export interface PlacedProvider {
  id: string;
  name: string;
  kind: string;
  baseUrl?: string;
  runsOn?: RunsOn | null;
  transport?: string;
}

/** provider kinds that speak plain HTTP to an address of their own (what another device can call for them) */
const ROUTABLE: Record<ModelKind, readonly string[]> = {
  brain: ['openai', 'anthropic'],
  voice: ['openai', 'openai-compatible'],
  stt: ['openai', 'openai-compatible'],
};

/** The provider is a model on a computer or home network that another device can reach for the others. */
export function canRunOn(kind: ModelKind, p: Pick<PlacedProvider, 'kind' | 'baseUrl'>): boolean {
  return ROUTABLE[kind].includes(p.kind) && isLocalAddress(p.baseUrl);
}

/** `runsOn` of a provider, only where it means something (a local provider of a routable kind). */
export function runsOnOf(kind: ModelKind, p: Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>): RunsOn | undefined {
  return p.runsOn?.deviceId && canRunOn(kind, p) ? p.runsOn : undefined;
}

/**
 * The `runsOn` a provider being added or edited on this device starts with: what it had (a device, or null = any
 * device), else THIS device for a local provider when this device is on Your devices (`me`). Non-local: none.
 */
export function defaultRunsOn(kind: ModelKind, draft: Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>, me: string | undefined): RunsOn | null | undefined {
  if (!canRunOn(kind, draft)) return undefined;
  if (draft.runsOn === null || draft.runsOn?.deviceId) return draft.runsOn;
  return me ? { deviceId: me } : undefined;
}

/** What a save stores: `runsOn` (a device or null) only for a local provider of a routable kind. */
export function placeForSave<T extends Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>>(kind: ModelKind, draft: T): T {
  const { runsOn, ...rest } = draft;
  if (!canRunOn(kind, draft) || runsOn === undefined) return rest as T;
  return { ...rest, runsOn: runsOn?.deviceId ? { deviceId: runsOn.deviceId } : null } as T;
}

/** A local provider nobody placed yet (made before this feature): the app asks once where it runs. */
export const unplaced = (kind: ModelKind, p: Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>): boolean => p.runsOn === undefined && canRunOn(kind, p);
