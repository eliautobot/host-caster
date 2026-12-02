// How each brain, voice and speech-to-text provider can be reached from THIS device right now: the route the last
// real call (or a cheap check) took and how it went. Shown on the provider cards, on Home and in the on-air notice
// (one notice per provider per state change: `change` fires only when the route or state moved).
import { createEmitter } from '../util/emitter';
import type { ModelKind } from './place';

export type ModelRoute = 'direct' | 'via-device' | 'server';
/** ok; unreachable (no answer from the address, or the device it runs on could not reach it, or refused); the device
 * it runs on is offline; the model answered with an error (key, model name ...) */
export type ModelState = 'ok' | 'unreachable' | 'device-offline' | 'model-error';

export interface ModelStatus {
  route: ModelRoute;
  state: ModelState;
  /** the device it runs on (via-device, device-offline) */
  deviceId?: string;
  deviceName?: string;
  /** plain words for the card ("Studio PC could not reach the model") */
  detail?: string;
  /** a call fell back (to the provider's fallback, another provider, or the scripted lines / device voice / typing) */
  fellBack?: boolean;
  at: number;
}

const key = (kind: ModelKind, id: string) => `${kind}:${id}`;
const statuses = new Map<string, ModelStatus>();
const events = createEmitter<{ change: { kind: ModelKind; id: string; status: ModelStatus; prev?: ModelStatus } }>();

/** The last known status of a provider on this device. */
export function modelStatus(kind: ModelKind, id: string): ModelStatus | undefined {
  return statuses.get(key(kind, id));
}

/** Every known status (Home's banner looks for providers in trouble). */
export function allModelStatuses(): { kind: ModelKind; id: string; status: ModelStatus }[] {
  return [...statuses.entries()].map(([k, status]) => {
    const i = k.indexOf(':');
    return { kind: k.slice(0, i) as ModelKind, id: k.slice(i + 1), status };
  });
}

/** Records how a call or check went; `change` fires when the route or state is new for this provider. */
export function recordModelStatus(kind: ModelKind, id: string, s: Omit<ModelStatus, 'at'> & { at?: number }): void {
  const k = key(kind, id);
  const prev = statuses.get(k);
  const status: ModelStatus = { ...s, at: s.at ?? Date.now() };
  statuses.set(k, status);
  if (!prev || prev.route !== status.route || prev.state !== status.state || prev.deviceId !== status.deviceId || Boolean(prev.fellBack) !== Boolean(status.fellBack))
    events.emit('change', { kind, id, status, prev });
}

export function onModelStatus(cb: (e: { kind: ModelKind; id: string; status: ModelStatus; prev?: ModelStatus }) => void): () => void {
  return events.on('change', cb);
}

/** forget (sign-out, tests) */
export function clearModelStatuses(): void {
  statuses.clear();
}
