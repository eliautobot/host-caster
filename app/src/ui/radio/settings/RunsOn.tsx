// "Runs on <device>" for a brain, voice or speech-to-text provider on a computer or home network (core/ai/place.ts):
// the device of the account whose network reaches the model. The other devices use it through that device over the
// Your devices link (core/ai/route.ts), also away from home.
import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { canRunOn, defaultRunsOn, isPlanBrain, placeable, type ModelKind } from '@/core/ai/place';
import type { AccountDevice } from '@/core/devices';
import { isDesktop } from '@/core/native';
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
  const local = draft ? placeable(kind, draft) : false;
  useEffect(() => {
    if (touched.current) return;
    // from the draft as it is now (the sheet may have just loaded another provider)
    setDraft((d) => {
      if (!d) return d;
      const next = defaultRunsOn(kind, d, me, isDesktop);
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
    const id = placeable(kind, p) ? p.runsOn?.deviceId : undefined;
    if (!id) return undefined;
    if (id === me) return isPlanBrain(kind, p) ? 'Runs in the desktop app here' : 'Runs on this device';
    if (isPlanBrain(kind, p)) return `Runs in the desktop app on ${s.devices.find((d) => d.id === id)?.name ?? 'another computer'}`;
    return `Runs on ${s.devices.find((d) => d.id === id)?.name ?? 'another device'}`;
  };
}

/** computers and phones can reach a model for the others; a browser tab never serves */
export const canHost = (d: AccountDevice): boolean => d.status === 'approved' && d.platform !== 'web';

/** a ChatGPT plan brain runs in a desktop app (its helper holds the ChatGPT sign-in on that computer) */
export const canRunPlan = (d: AccountDevice): boolean => d.status === 'approved' && d.platform === 'desktop';

/**
 * "Runs on" for a ChatGPT plan brain: the computer whose Host-Caster desktop app runs it (signed in to ChatGPT there),
 * so the person's phones and other devices use it through that computer; or none (each desktop app itself, phones and
 * browsers through the Host-Caster server where it runs ChatGPT plan brains).
 */
export function PlanRunsOnField({ draft, onChange }: { draft: { runsOn?: RunsOn | null }; onChange: (runsOn: RunsOn | null) => void }) {
  const s = useDevicesState();
  const me = s.phase === 'ready' ? s.me?.id : undefined;
  const current = draft.runsOn?.deviceId;
  const currentName = s.devices.find((d) => d.id === current)?.name;
  if (!me) {
    if (!current) return null;
    return (
      <div className="aw-field" data-runs-on="off">
        <span className="aw-field__label">Runs on</span>
        <p className="aw-field__hint">{`The Host-Caster desktop app on ${currentName ?? 'another of your computers'}. Connect this device in Settings, Your devices, to use it from here.`}</p>
      </div>
    );
  }
  const computers = s.devices.filter(canRunPlan);
  const options = computers.map((d) => ({ value: d.id, label: d.id === me ? `${d.name} (this computer)` : d.name }));
  if (current && !computers.some((d) => d.id === current)) options.push({ value: current, label: currentName ? `${currentName} (not connected)` : 'A removed computer' });
  options.push({ value: ANY, label: isDesktop ? 'Each desktop app itself' : 'Not one computer' });
  const value = current ?? ANY;
  const hostName = value === me ? 'this computer' : (options.find((o) => o.value === value)?.label ?? 'that computer');
  return (
    <Select
      label="Runs on"
      value={value}
      data-runs-on={value === ANY ? 'any' : value === me ? 'here' : 'other'}
      onChange={(v) => onChange(v === ANY ? null : { deviceId: v })}
      options={options}
      hint={
        value === ANY
          ? 'Each desktop app uses its own ChatGPT sign-in; phones and browsers use your Host-Caster server when it runs ChatGPT plan brains.'
          : value === me
            ? 'Your other devices use your ChatGPT plan through this computer while Host-Caster is open here (end-to-end encrypted).'
            : `This device uses your ChatGPT plan through the Host-Caster desktop app on ${hostName} while it is open there.`
      }
    />
  );
}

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
