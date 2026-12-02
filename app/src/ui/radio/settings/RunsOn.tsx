// "Runs on <device>" for a brain, voice or speech-to-text provider on a computer or home network (core/ai/place.ts):
// the device of the account whose network reaches the model. The other devices use it through that device over the
// Your devices link (core/ai/route.ts), also away from home.
import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { canRunOn, defaultRunsOn, type ModelKind } from '@/core/ai/place';
import type { AccountDevice } from '@/core/devices';
import type { RunsOn } from '@/core/types';
import { useDevicesState } from '../../devices/source';
import { Select } from '../../components';

/** this device's id while it is on Your devices (approved, holding the key) */
export const useMyDeviceId = (): string | undefined => {
  const s = useDevicesState();
  return s.phase === 'ready' ? s.me?.id : undefined;
};

/** the account has other approved devices (per-device choices mean something) */
export const useHasOtherDevices = (): boolean => {
  const s = useDevicesState();
  return s.phase === 'ready' && s.devices.filter((d) => d.status === 'approved').length > 1;
};

/**
 * Gives a draft its default "Runs on" (this device for a local provider) until the person picks one; follows the
 * address (a local address gets it, a cloud one loses it). Returns `touched()` for the picker's onChange.
 */
export function useDefaultRunsOn<D extends { kind: string; baseUrl?: string; runsOn?: RunsOn | null }>(
  kind: ModelKind,
  open: boolean,
  draft: D | undefined,
  setDraft: Dispatch<SetStateAction<D | undefined>>,
): () => void {
  const me = useMyDeviceId();
  const touched = useRef(false);
  useEffect(() => {
    if (open) touched.current = false;
  }, [open]);
  const local = draft ? canRunOn(kind, draft) : false;
  useEffect(() => {
    if (touched.current) return;
    // from the draft as it is now (the sheet may have just loaded another provider)
    setDraft((d) => {
      if (!d) return d;
      const next = defaultRunsOn(kind, d, me);
      const same = next === d.runsOn || (next != null && d.runsOn != null && next.deviceId === d.runsOn.deviceId);
      return same ? d : { ...d, runsOn: next };
    });
  }, [kind, open, local, me, draft?.kind, setDraft]);
  return () => {
    touched.current = true;
  };
}

const ANY = '__any__';

/** "Runs on Studio PC" / "Runs on this device" for a provider card; undefined when it has no device. */
export function useRunsOnText(kind: ModelKind): (p: { kind: string; baseUrl?: string; runsOn?: RunsOn | null }) => string | undefined {
  const s = useDevicesState();
  const me = s.phase === 'ready' ? s.me?.id : undefined;
  return (p) => {
    const id = canRunOn(kind, p) ? p.runsOn?.deviceId : undefined;
    if (!id) return undefined;
    if (id === me) return 'Runs on this device';
    return `Runs on ${s.devices.find((d) => d.id === id)?.name ?? 'another device'}`;
  };
}

/** computers and phones can reach a model for the others; a browser tab never serves */
export const canHost = (d: AccountDevice): boolean => d.status === 'approved' && d.platform !== 'web';

export function RunsOnField({
  kind,
  draft,
  onChange,
}: {
  kind: ModelKind;
  draft: { kind: string; baseUrl?: string; runsOn?: RunsOn | null };
  /** null = any device can reach it */
  onChange: (runsOn: RunsOn | null) => void;
}) {
  const s = useDevicesState();
  if (!canRunOn(kind, draft)) return null;
  const me = s.phase === 'ready' ? s.me?.id : undefined;
  const hosts = s.devices.filter(canHost);
  const current = draft.runsOn?.deviceId;
  const currentName = s.devices.find((d) => d.id === current)?.name;
  const what = kind === 'brain' ? 'model' : kind === 'voice' ? 'voice server' : 'speech-to-text server';
  if (!me) {
    return (
      <div className="aw-field" data-runs-on="off">
        <span className="aw-field__label">Runs on</span>
        <p className="aw-field__hint">
          {current
            ? `${currentName ?? 'Another of your devices'}. Connect this device in Settings, Your devices, to use this ${what} through it.`
            : `This device only. Connect it in Settings, Your devices, and your other devices can use this ${what} through it, also away from home.`}
        </p>
      </div>
    );
  }
  const options = hosts.map((d) => ({ value: d.id, label: d.id === me ? `${d.name} (this device)` : d.name }));
  if (current && !hosts.some((d) => d.id === current)) options.push({ value: current, label: currentName ? `${currentName} (not connected)` : 'A removed device' });
  options.push({ value: ANY, label: 'Any device can reach it' });
  const value = current ?? ANY;
  const hostName = value === me ? 'this device' : (options.find((o) => o.value === value)?.label ?? 'that device');
  return (
    <Select
      label="Runs on"
      value={value}
      data-runs-on={value === ANY ? 'any' : value === me ? 'here' : 'other'}
      onChange={(v) => onChange(v === ANY ? null : { deviceId: v })}
      options={options}
      hint={
        value === ANY
          ? `Every device calls this address itself. Pick this for a ${what} on a server all your devices reach.`
          : value === me
            ? `Your other devices use this ${what} through this device while Host-Caster is open here, also away from home (end-to-end encrypted).`
            : `This device uses it through ${hostName} while Host-Caster is open there.`
      }
    />
  );
}
