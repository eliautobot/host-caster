// Where the Your devices screens get their state and actions: the `devices` singleton (core/devices, C1). Debug
// builds' component gallery can put a stand-in here to show every state (ui/devices/dev); nothing else does.
import { useSyncExternalStore } from 'react';
import { devices, type DevicesApi, type DevicesState } from '@/core/devices';
import type { Track } from '@/core/types';
import { remotePlace, type RemotePlace } from './view';

let current: DevicesApi = devices;
let snapshot: DevicesState = devices.state;
let detach: (() => void) | undefined;
const listeners = new Set<() => void>();

const emit = () => {
  for (const l of listeners) l();
};

function attach() {
  detach?.();
  snapshot = current.state;
  // a new object per change: React re-renders even if a state object were changed in place
  detach = current.on('change', (s) => {
    snapshot = { ...(s ?? current.state) };
    emit();
  });
}

function subscribe(cb: () => void): () => void {
  if (!listeners.size) attach();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
    if (!listeners.size) {
      detach?.();
      detach = undefined;
    }
  };
}

const getSnapshot = () => (detach ? snapshot : current.state);
const getApi = () => current;

/** The devices API the screens act on. */
export function devicesApi(): DevicesApi {
  return current;
}

/** Debug builds only (the component gallery): show a stand-in instead of the real devices; undefined = the real ones. */
export function setDevicesStandIn(api: DevicesApi | undefined): void {
  current = api ?? devices;
  if (listeners.size) attach();
  else snapshot = current.state;
  emit();
}

export function useDevicesState(): DevicesState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useDevicesApi(): DevicesApi {
  return useSyncExternalStore(subscribe, getApi, getApi);
}

/** "On <name>" / "<name> is offline" for a remote song (undefined for songs of this device). */
export function useRemotePlace(track: Pick<Track, 'source' | 'ref'> | undefined): RemotePlace | undefined {
  const state = useDevicesState();
  const api = useDevicesApi();
  if (!track) return undefined;
  return remotePlace(track, state.devices, (id) => api.deviceName(id));
}

/** Readable text of a failed devices action. */
export function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return typeof err === 'string' && err ? err : 'Something went wrong. Try again.';
}
