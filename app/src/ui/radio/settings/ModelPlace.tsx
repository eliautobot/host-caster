// Where a brain, voice or speech-to-text model runs and how THIS device reaches it (contract sections 1, 5, 6): the
// status line on its card, "On this device: use it / use <other>", the fallback when its device cannot be reached,
// the per-device choices (edited from any device for any device) and the one-time "Is this model on this computer?"
// for providers made before "Runs on" existed.
import { useEffect, useState } from 'react';
import { Cpu } from 'lucide-react';
import { NO_BRAIN, PHONE_EARS, withChoice } from '@/core/ai/choices';
import { placeable, runsOnOf, unplaced, type ModelKind, type PlacedProvider } from '@/core/ai/place';
import { statusText } from '@/core/ai/statusText';
import { backupChoices } from '@/core/ai/usable';
import { kvGet, kvSet } from '@/core/db';
import { isDesktop, isNative } from '@/core/native';
import { DEVICE_VOICE_ID } from '@/core/types';
import { useDevicesState } from '../../devices/source';
import { useModels } from '@/state/models';
import { usePlan } from '@/state/plan';
import { useSettings } from '@/state/settings';
import { Button, Select, toast } from '../../components';
import { useOwnRecognizer } from './EarsChoice';
import { useMyDeviceId } from './RunsOn';
import './models.css';

export interface NamedProvider extends PlacedProvider {
  fallbackId?: string;
}

const kindKey = { brain: 'brains', voice: 'voices', stt: 'stt' } as const;

/** "Through Studio PC: working", "Studio PC is offline: hosts read short lines" ... under a provider's name */
export function ProviderStatus({ kind, provider, providers }: { kind: ModelKind; provider: NamedProvider; providers: NamedProvider[] }) {
  const status = useModels((s) => s.statuses[`${kind}:${provider.id}`]);
  const me = useMyDeviceId();
  const recognizer = useOwnRecognizer();
  if (!placeable(kind, provider)) return null;
  const fallbackName = provider.fallbackId ? (provider.fallbackId === DEVICE_VOICE_ID ? undefined : providers.find((p) => p.id === provider.fallbackId)?.name) : undefined;
  const t = statusText(kind, status, { here: runsOnOf(kind, provider)?.deviceId === me, fallbackName, recognizer });
  if (!t) return null;
  return (
    <p className={`aw-statusline aw-statusline--${t.tone}`} data-model-status={status?.state}>
      {t.text}
    </p>
  );
}

/** the choices a device has in place of `provider` */
function choiceOptions(kind: ModelKind, provider: NamedProvider, providers: NamedProvider[]) {
  const others = providers.filter((p) => p.id !== provider.id).map((p) => ({ value: p.id, label: `Use ${p.name}` }));
  const none = kind === 'brain' ? [{ value: NO_BRAIN, label: 'No AI here (short scripted lines)' }] : kind === 'voice' ? [{ value: DEVICE_VOICE_ID, label: "This device's own voice" }] : [];
  return [{ value: provider.id, label: 'Use it' }, ...others, ...none];
}

/** "On this device: use it / use <other>" (or on another device: `deviceId`) */
export function DeviceChoice({ kind, provider, providers, deviceId, label }: { kind: Exclude<ModelKind, 'stt'>; provider: NamedProvider; providers: NamedProvider[]; deviceId: string; label: string }) {
  const { settings, update } = useSettings();
  const current = settings.deviceChoices?.[deviceId]?.[kindKey[kind] as 'brains' | 'voices']?.[provider.id] ?? provider.id;
  const options = choiceOptions(kind, provider, providers);
  if (!options.some((o) => o.value === current)) options.push({ value: current, label: 'Use a deleted one' });
  return (
    <label className="aw-devchoice" data-device-choice={deviceId}>
      <span className="aw-devchoice__label">{label}</span>
      <span className="aw-devchoice__control">
        <select
          className="aw-devchoice__select"
          value={current}
          onChange={(e) => {
            const value = e.target.value;
            void update({ deviceChoices: withChoice(settings.deviceChoices, deviceId, { kind: kindKey[kind] as 'brains' | 'voices', from: provider.id, value }) }).catch((err: unknown) =>
              toast.error('Could not save', err instanceof Error ? err.message : String(err)),
            );
          }}
        >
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

/** In the sheet: the choice for every device of the account ("On Pixel: use Groq"). */
export function DeviceChoices({ kind, provider, providers }: { kind: Exclude<ModelKind, 'stt'>; provider: NamedProvider; providers: NamedProvider[] }) {
  const s = useDevicesState();
  const me = s.phase === 'ready' ? s.me?.id : undefined;
  const devices = s.devices.filter((d) => d.status === 'approved');
  if (!me || devices.length < 2) return null;
  return (
    <div className="aw-field" data-device-choices>
      <span className="aw-field__label">On your devices</span>
      <div className="aw-devchoices">
        {devices.map((d) => (
          <DeviceChoice key={d.id} kind={kind} provider={provider} providers={providers} deviceId={d.id} label={d.id === me ? `${d.name} (this device)` : d.name} />
        ))}
      </div>
      <p className="aw-field__hint">A host whose {kind === 'brain' ? 'brain' : 'voice'} is {provider.name} uses your pick on that device instead, always.</p>
    </div>
  );
}

/** "When Studio PC can't be reached": the provider every device uses then (synced on the provider) */
export function FallbackField({
  kind,
  draft,
  providers,
  onChange,
}: {
  kind: ModelKind;
  draft: NamedProvider;
  providers: NamedProvider[];
  onChange: (fallbackId: string | undefined) => void;
}) {
  const s = useDevicesState();
  // read again when the plan changes (what Host-Caster AI can do)
  usePlan((p) => p.status);
  const at = runsOnOf(kind, draft);
  if (!at) return null;
  const dev = s.devices.find((d) => d.id === at.deviceId)?.name ?? 'that device';
  // a fallback that runs on the same device would be out of reach too
  const candidates = providers.filter((p) => p.id !== draft.id && runsOnOf(kind, p)?.deviceId !== at.deviceId);
  const plain = kind === 'brain' ? 'Hosts read short scripted lines' : kind === 'voice' ? "Each device's own voice" : "Each device's own speech recognition, or typing";
  // a brain this person cannot use now (signed out, not on the plan) cannot stand in: shown with the reason, not picked
  const { options, pickedWhy } =
    kind === 'brain' ? backupChoices(candidates, draft.fallbackId) : { options: candidates.map((p) => ({ value: p.id, label: `Use ${p.name}` })), pickedWhy: undefined };
  return (
    <Select
      label={`When ${dev} can't be reached`}
      value={draft.fallbackId ?? ''}
      data-fallback
      onChange={(v) => onChange(v || undefined)}
      options={[{ value: '', label: plain }, ...options]}
      hint={
        pickedWhy
          ? `${pickedWhy}, so the hosts read short scripted lines while ${dev} is off. Pick another one, or fix that first.`
          : `Every device uses this while ${dev} is off or Host-Caster is closed there.`
      }
    />
  );
}

/**
 * Once, on a computer or phone app that reached a local provider made before "Runs on" existed: "Is this model on
 * this computer? Make it available to your other devices".
 */
export function PlaceOffer({ kind, provider, onPlace }: { kind: ModelKind; provider: NamedProvider; onPlace: (deviceId: string) => Promise<void> }) {
  const me = useMyDeviceId();
  const status = useModels((s) => s.statuses[`${kind}:${provider.id}`]);
  const [dismissed, setDismissed] = useState<boolean>();
  const key = `models:offer:${kind}:${provider.id}`;
  useEffect(() => {
    void kvGet<boolean>(key).then((r) => setDismissed(Boolean(r?.value)));
  }, [key]);
  const reached = status?.state === 'ok' && status.route === 'direct';
  if (!me || !(isDesktop || isNative) || dismissed !== false || !unplaced(kind, provider) || !reached) return null;
  const where = isDesktop ? 'computer' : 'phone';
  const answer = async (deviceId: string | null) => {
    setDismissed(true);
    await kvSet(key, true);
    // "No": only this device stops asking (the device that has it may still say so)
    if (!deviceId) return;
    await onPlace(deviceId);
    toast.success(`${provider.name} runs on this ${where}`, 'Your other devices use it through here while Host-Caster is open.');
  };
  return (
    <div className="aw-placeoffer" data-place-offer>
      <span className="aw-placeoffer__icon" aria-hidden>
        <Cpu />
      </span>
      <p className="aw-placeoffer__text">Is {provider.name} on this {where}? Make it available to your other devices, also away from home.</p>
      <div className="aw-placeoffer__actions">
        <Button size="sm" variant="primary" onClick={() => void answer(me)}>
          Yes, it runs here
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void answer(null)}>
          No
        </Button>
      </div>
    </div>
  );
}

/** the STT "listen with" choice value for a device ('phone' or an STT provider id; undefined = the default) */
export { PHONE_EARS };
