// What a device listens with on calls (Settings, Speech to text, "On this device listen with"): its own speech
// recognition ('phone': the phone's recognizer, or the browser's) or a speech-to-text provider. A device that made no
// choice: the phone or browser recognizer when it has one; the desktop app (none of its own) and browsers without one
// use a provider when the account has one, preferring one that runs on this device. Pure.
import { PHONE_EARS } from '../ai/choices';
import type { SttProvider } from '../types';

/** kv: the choice of a device that is not on Your devices (it cannot keep one in the synced settings) */
export const LOCAL_EARS_KEY = 'stt:ears';

export type EarsPick = { kind: 'phone' } | { kind: 'stt'; provider: SttProvider };

export interface EarsContext {
  /** this device's choice (deviceChoices[me].ears): 'phone', a provider id, or undefined */
  choice?: string;
  providers: SttProvider[];
  /** this device has a speech recognizer of its own (phone app, Chrome, Safari ...) */
  recognizer: boolean;
  /** this device's id on Your devices */
  me?: string;
}

/** The provider a device with no choice uses: one placed on it, else a local one placed nowhere, else the first. */
export function defaultStt(providers: SttProvider[], me: string | undefined): SttProvider | undefined {
  return providers.find((p) => me && p.runsOn?.deviceId === me) ?? providers.find((p) => !p.runsOn?.deviceId) ?? providers[0];
}

export function pickEars(ctx: EarsContext): EarsPick {
  if (ctx.choice === PHONE_EARS) return { kind: 'phone' };
  const chosen = ctx.choice ? ctx.providers.find((p) => p.id === ctx.choice) : undefined;
  if (chosen) return { kind: 'stt', provider: chosen };
  if (ctx.recognizer) return { kind: 'phone' };
  const p = defaultStt(ctx.providers, ctx.me);
  return p ? { kind: 'stt', provider: p } : { kind: 'phone' };
}
