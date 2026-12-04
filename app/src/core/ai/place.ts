// "Runs on": which providers can carry `runsOn` and what a new or edited one gets by default. Pure.
// `runsOn`: { deviceId } = the device of the account whose network reaches the model; null = every device reaches it
// (a server they all see, the person said so); missing = not decided yet (a provider made before this feature).
// A ChatGPT plan brain runs in a desktop app's local helper, which holds the ChatGPT sign-in on that computer: placed
// on that computer (runsOn), the person's other devices use it through it (core/ai/route.ts); null or missing = this
// device's own desktop app, or the Host-Caster server where it runs ChatGPT plan brains.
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

/** The path a ChatGPT plan chat takes over the link to the desktop app the brain is placed on (core/devices/gateway.ts). */
export const PLAN_CHAT_PATH = 'chatgpt/chat';

/** A ChatGPT plan brain: it runs in a desktop app (its helper), which can run it for the person's other devices. */
export const isPlanBrain = (kind: ModelKind, p: Pick<PlacedProvider, 'kind'>): boolean => kind === 'brain' && p.kind === 'chatgpt';

/** The provider can be placed on a device: a local model of a routable kind, or a ChatGPT plan brain (a computer). */
export const placeable = (kind: ModelKind, p: Pick<PlacedProvider, 'kind' | 'baseUrl'>): boolean => canRunOn(kind, p) || isPlanBrain(kind, p);

/** `runsOn` of a provider, only where it means something (a local provider of a routable kind, a ChatGPT plan brain). */
export function runsOnOf(kind: ModelKind, p: Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>): RunsOn | undefined {
  return p.runsOn?.deviceId && placeable(kind, p) ? p.runsOn : undefined;
}

/**
 * The `runsOn` a provider being added or edited on this device starts with: what it had (a device, or null = any
 * device), else THIS device for a local provider when this device is on Your devices (`me`). Non-local: none. A
 * ChatGPT plan brain starts on this computer when this is the desktop app (`desktop`), which runs it.
 */
export function defaultRunsOn(kind: ModelKind, draft: Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>, me: string | undefined, desktop = false): RunsOn | null | undefined {
  if (isPlanBrain(kind, draft)) {
    if (draft.runsOn === null || draft.runsOn?.deviceId) return draft.runsOn;
    return desktop && me ? { deviceId: me } : undefined;
  }
  if (!canRunOn(kind, draft)) return undefined;
  if (draft.runsOn === null || draft.runsOn?.deviceId) return draft.runsOn;
  return me ? { deviceId: me } : undefined;
}

/** What a save stores: `runsOn` (a device or null) only for a provider that can be placed. */
export function placeForSave<T extends Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>>(kind: ModelKind, draft: T): T {
  const { runsOn, ...rest } = draft;
  if (!placeable(kind, draft) || runsOn === undefined) return rest as T;
  return { ...rest, runsOn: runsOn?.deviceId ? { deviceId: runsOn.deviceId } : null } as T;
}

/** A local provider nobody placed yet (made before this feature): the app asks once where it runs. */
export const unplaced = (kind: ModelKind, p: Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>): boolean => p.runsOn === undefined && canRunOn(kind, p);
