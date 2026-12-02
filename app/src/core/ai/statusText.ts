// The words for a provider's status on this device (cards, Home, the on-air notice). Pure.
import type { ModelKind } from './place';
import type { ModelStatus } from './status';

export type StatusTone = 'ok' | 'warn' | 'error' | 'muted';

/**
 * what happens on this device while the model cannot be reached; `recognizer`: this device has its own speech
 * recognition (a call then listens with it, else you type)
 */
export function standInText(kind: ModelKind, fallbackName?: string, recognizer?: boolean): string {
  if (fallbackName) return `${fallbackName} stands in`;
  if (kind === 'brain') return 'hosts read short lines';
  if (kind === 'voice') return "hosts use this device's voice";
  return recognizer ? "this device's own speech recognition listens" : 'type your side of the call';
}

/**
 * "Through Studio PC: working", "Studio PC is offline: hosts read short lines" ... for a provider's card.
 * `here`: the provider runs on this device.
 */
export function statusText(
  kind: ModelKind,
  s: ModelStatus | undefined,
  opts: { here?: boolean; fallbackName?: string; recognizer?: boolean } = {},
): { text: string; tone: StatusTone } | undefined {
  if (!s) return undefined;
  const dev = s.deviceName ?? 'The device it runs on';
  switch (s.state) {
    case 'ok':
      if (s.route === 'via-device') return { text: `Through ${dev}: working`, tone: 'ok' };
      return { text: opts.here ? 'On this device: working' : 'Working from this device', tone: 'ok' };
    case 'device-offline':
      return { text: `${dev} is offline: ${standInText(kind, opts.fallbackName, opts.recognizer)}`, tone: 'warn' };
    case 'unreachable': {
      const why = s.detail ? s.detail.replace(/\.$/, '') : s.route === 'via-device' ? `Could not reach it through ${dev}` : 'Could not reach it from this device';
      return { text: `${why}: ${standInText(kind, opts.fallbackName, opts.recognizer)}`, tone: 'warn' };
    }
    case 'model-error':
      return { text: s.detail ?? 'The model answered with an error', tone: 'error' };
  }
}

/** Home's banner: the one line for a provider in trouble ("Studio PC is offline, so your hosts read short lines."). */
export function bannerText(kind: ModelKind, name: string, s: ModelStatus, fallbackName?: string, recognizer?: boolean): string {
  const stand = standInText(kind, fallbackName, recognizer);
  const what = kind === 'brain' ? `${name} (brain)` : kind === 'voice' ? `${name} (voice)` : `${name} (speech to text)`;
  if (s.state === 'device-offline') return `${s.deviceName ?? 'The device'} is offline, so ${what} is out of reach: ${stand}.`;
  return `${what} is out of reach from this device: ${stand}.`;
}
