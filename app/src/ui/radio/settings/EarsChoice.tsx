// "Listen with" (Settings, Speech to text): what a device turns the listener's words into text with on calls, its
// own speech recognition or one of the account's speech-to-text engines (contract sections 4 and 5). Synced per
// device in settings.deviceChoices[deviceId].ears, edited from any device for any device; a device that is not on
// Your devices keeps its choice to itself (kv).
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { chosenEars, PHONE_EARS, withChoice } from '@/core/ai/choices';
import { hasOwnRecognizer } from '@/core/call';
import { kvGet, kvSet } from '@/core/db';
import { isNative } from '@/core/native';
import { LOCAL_EARS_KEY, pickEars } from '@/core/stt';
import type { AccountDevicePlatform } from '@/core/devices/types';
import type { SttProvider } from '@/core/types';
import { useBrains } from '@/state/brains';
import { useDevicesState } from '../../devices/source';
import { useSettings } from '@/state/settings';
import { Select, toast } from '../../components';
import { useMyDeviceId } from './RunsOn';

/** the choice of this device while it is not on Your devices (kv, read once) */
const useLocalEars = create<{ value?: string; loaded: boolean }>(() => ({ loaded: false }));
let localLoad: Promise<void> | undefined;
function loadLocalEars(): void {
  localLoad ??= kvGet<string>(LOCAL_EARS_KEY).then(
    (r) => useLocalEars.setState({ value: r?.value || undefined, loaded: true }),
    () => useLocalEars.setState({ loaded: true }),
  );
}

/** This device's "listen with" choice: synced when it is on Your devices, else its own (undefined = the default). */
export function useThisDeviceChoice(): string | undefined {
  const me = useMyDeviceId();
  const synced = useSettings((s) => (me ? chosenEars(s.settings.deviceChoices, me) : undefined));
  const local = useLocalEars((s) => s.value);
  useEffect(() => {
    if (!me) loadLocalEars();
  }, [me]);
  return me ? synced : local;
}

/** Does THIS device have speech recognition of its own (undefined while checking)? */
export function useOwnRecognizer(): boolean | undefined {
  const [has, setHas] = useState<boolean>();
  useEffect(() => {
    void hasOwnRecognizer().then(setHas, () => setHas(false));
  }, []);
  return has;
}

/** what a device's own recognition is called (the desktop app has none: its "own" is typing); `short` for rows */
export function ownLabel(platform: AccountDevicePlatform | 'this', recognizer: boolean, short = false): string {
  if (!recognizer) return short ? 'None (type)' : 'No speech to text here (type)';
  if (platform === 'android' || platform === 'ios') return short ? "Phone's recognition" : "The phone's speech recognition";
  if (platform === 'this') return isNative ? "This phone's speech recognition" : "This browser's speech recognition";
  return short ? "Browser's recognition" : "The browser's speech recognition";
}

/** the choices for a device, and what it uses with no choice */
function earsOptions(providers: SttProvider[], recognizer: boolean, platform: AccountDevicePlatform | 'this', deviceId: string | undefined, short: boolean) {
  const fallback = pickEars({ providers, recognizer, me: deviceId });
  const def = fallback.kind === 'stt' ? fallback.provider.id : PHONE_EARS;
  const options = [{ value: PHONE_EARS, label: ownLabel(platform, recognizer, short) }, ...providers.map((p) => ({ value: p.id, label: p.name }))];
  return { options, def };
}

/** One device's "listen with" (this device's when `deviceId` is undefined and it is not on Your devices). */
export function EarsChoice({
  deviceId,
  platform,
  label,
  recognizer,
  hint,
  compact,
}: {
  deviceId?: string;
  platform: AccountDevicePlatform | 'this';
  label: string;
  recognizer: boolean;
  hint?: string;
  /** a row of the "On your other devices" list (as the brains' and voices' device choices) */
  compact?: boolean;
}) {
  const providers = useBrains((s) => s.stt);
  const { settings, update } = useSettings();
  const local = useLocalEars((s) => s.value);
  useEffect(() => {
    if (!deviceId) loadLocalEars();
  }, [deviceId]);
  const { options, def } = earsOptions(providers, recognizer, platform, deviceId, Boolean(compact));
  const chosen = deviceId ? settings.deviceChoices?.[deviceId]?.ears : local;
  const value = chosen && (chosen === PHONE_EARS || providers.some((p) => p.id === chosen)) ? chosen : def;
  const save = async (v: string) => {
    // the default is no choice: the device follows the default when engines come and go
    const next = v === def ? undefined : v;
    if (!deviceId) {
      useLocalEars.setState({ value: next });
      await kvSet(LOCAL_EARS_KEY, next ?? '');
      return;
    }
    await update({ deviceChoices: withChoice(settings.deviceChoices, deviceId, { kind: 'ears', value: next }) });
  };
  const change = (v: string) => void save(v).catch((err: unknown) => toast.error('Could not save', err instanceof Error ? err.message : String(err)));
  if (compact) {
    return (
      <label className="aw-devchoice" data-ears-choice={deviceId ?? 'local'}>
        <span className="aw-devchoice__label">{label}</span>
        <span className="aw-devchoice__control">
          <select className="aw-devchoice__select" value={value} onChange={(e) => change(e.target.value)}>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </span>
      </label>
    );
  }
  return <Select label={label} value={value} data-ears-choice={deviceId ?? 'local'} options={options} hint={hint} onChange={change} />;
}

/** "On this device listen with": this device's choice, kept in sync when it is on Your devices. */
export function ThisDeviceEars() {
  const me = useMyDeviceId();
  const recognizer = useOwnRecognizer();
  if (recognizer === undefined) return null;
  return (
    <EarsChoice
      deviceId={me}
      platform="this"
      recognizer={recognizer}
      label="On this device listen with"
      hint={recognizer ? 'Used when you call the station. An engine of your own can be more accurate than the built-in recognition.' : 'Used when you call the station. Without speech to text you type your side of the call.'}
    />
  );
}

/** "On your devices": every device's choice, edited from here. */
export function DevicesEars() {
  const s = useDevicesState();
  const me = s.phase === 'ready' ? s.me?.id : undefined;
  const devices = s.devices.filter((d) => d.status === 'approved' && d.id !== me);
  if (!me || !devices.length) return null;
  return (
    <div className="aw-field" data-ears-choices>
      <span className="aw-field__label">On your other devices</span>
      <div className="aw-devchoices">
        {devices.map((d) => (
          <EarsChoice key={d.id} compact deviceId={d.id} platform={d.platform} recognizer={d.platform !== 'desktop'} label={d.name} />
        ))}
      </div>
      <p className="aw-field__hint">Each device listens with its pick on calls. The desktop app has no speech recognition of its own.</p>
    </div>
  );
}
