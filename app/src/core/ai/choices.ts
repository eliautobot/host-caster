// Per-device choices (contract section 5): synced in settings.deviceChoices, edited from any device for any device.
// "On Pixel, a host whose brain is X uses Y instead" (always, not only when X is out of reach), the same for voices,
// and which ears a device listens with. Pure resolution here; `thisDevice()` is set by core/devices while this device
// is on Your devices (a device that is not has no choices).
import type { DeviceChoice, DeviceChoices } from '../types';

/** a brain choice that means "no AI on this device": the scripted lines */
export const NO_BRAIN = 'none';
/** an ears choice: the phone's (or browser's) own speech recognition */
export const PHONE_EARS = 'phone';

let me: string | undefined;

/** core/devices: this device's id on Your devices (undefined when it is not on it) */
export function setThisDevice(id: string | undefined): void {
  me = id;
}

export function thisDevice(): string | undefined {
  return me;
}

const own = (choices: DeviceChoices | undefined, deviceId: string | undefined): DeviceChoice | undefined =>
  deviceId ? choices?.[deviceId] : undefined;

/** The brain a host whose brain is `brainId` uses on `deviceId`: another id, null (no AI) or `brainId` itself. */
export function chosenBrainId(choices: DeviceChoices | undefined, deviceId: string | undefined, brainId: string): string | null {
  const c = own(choices, deviceId)?.brains?.[brainId];
  if (!c || c === brainId) return brainId;
  return c === NO_BRAIN ? null : c;
}

/** The voice provider a host whose voice is `voiceProviderId` uses on `deviceId` ('device' = this device's voice). */
export function chosenVoiceId(choices: DeviceChoices | undefined, deviceId: string | undefined, voiceProviderId: string): string {
  return own(choices, deviceId)?.voices?.[voiceProviderId] || voiceProviderId;
}

/** What `deviceId` listens with: 'phone', a speech-to-text provider id, or undefined (the default for the platform). */
export function chosenEars(choices: DeviceChoices | undefined, deviceId: string | undefined): string | undefined {
  return own(choices, deviceId)?.ears || undefined;
}

/**
 * `choices` with one entry set (`value` undefined or equal to `from` = no choice: removed). A device's entry stays
 * (maybe empty) and is stamped `now`, so the sync merge (per device, the newer entry wins) never brings a removed
 * choice back. Pure.
 */
export function withChoice(
  choices: DeviceChoices | undefined,
  deviceId: string,
  what: { kind: 'brains' | 'voices'; from: string; value: string | undefined } | { kind: 'ears'; value: string | undefined },
  now = Date.now(),
): DeviceChoices {
  const next: DeviceChoices = { ...(choices ?? {}) };
  const cur: DeviceChoice = { ...(next[deviceId] ?? {}) };
  if (what.kind === 'ears') {
    if (what.value) cur.ears = what.value;
    else delete cur.ears;
  } else {
    const map = { ...(cur[what.kind] ?? {}) };
    if (what.value && what.value !== what.from) map[what.from] = what.value;
    else delete map[what.from];
    cur[what.kind] = map;
  }
  cur.at = now;
  next[deviceId] = cur;
  return next;
}

/**
 * Two copies of the choices (sync merge): per device the entry changed last wins (`at`); without stamps (or the same)
 * the newer settings' entry. Two devices editing the choices of different devices both stay. Pure.
 */
export function mergedChoices(older: DeviceChoices | undefined, newest: DeviceChoices | undefined): DeviceChoices | undefined {
  if (!older && !newest) return undefined;
  const out: DeviceChoices = { ...(older ?? {}) };
  for (const [dev, c] of Object.entries(newest ?? {})) {
    const o = out[dev];
    if (!o || (c.at ?? 0) >= (o.at ?? 0)) out[dev] = c;
  }
  return out;
}

/** choices that point at providers that no longer exist are dropped (a deleted brain, voice or STT provider). Pure. */
export function prunedChoices(choices: DeviceChoices | undefined, ids: { brains: Set<string>; voices: Set<string>; stt: Set<string> }): DeviceChoices | undefined {
  if (!choices) return choices;
  let changed = false;
  const out: DeviceChoices = {};
  for (const [dev, c] of Object.entries(choices)) {
    const next: DeviceChoice = c.at ? { at: c.at } : {};
    for (const kind of ['brains', 'voices'] as const) {
      const set = kind === 'brains' ? ids.brains : ids.voices;
      const map = Object.fromEntries(
        Object.entries(c[kind] ?? {}).filter(([from, to]) => {
          const keep = set.has(from) && (to === NO_BRAIN || to === 'device' || set.has(to));
          changed ||= !keep;
          return keep;
        }),
      );
      if (Object.keys(map).length) next[kind] = map;
    }
    if (c.ears && (c.ears === PHONE_EARS || ids.stt.has(c.ears))) next.ears = c.ears;
    else if (c.ears) changed = true;
    // the entry stays (maybe empty) with its stamp, as in withChoice
    out[dev] = next;
  }
  return changed ? out : choices;
}
