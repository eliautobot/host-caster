// Recorded ears for one speech-to-text provider (recordedEars.ts with the real microphone, the routed transcription
// and its fallbacks): what callEars() gives a device whose "listen with" is a provider.
import { markFellBack } from '../ai/fallback';
import { isLoopbackAddress } from '../ai/local';
import { runsOnOf } from '../ai/place';
import { modelLinks } from '../ai/route';
import { modelStatus } from '../ai/status';
import { isNative } from '../native';
import { transcribeWithFallback } from '../stt/transcribe';
import type { SttProvider } from '../types';
import { openMic } from './mic';
import { RecordedEars } from './recordedEars';
import type { Ears } from './session';

const touch = () => typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0 && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);

/**
 * Known out of reach before anyone talks: it runs on another device that is offline right now, at an address only
 * that device reaches (its localhost), with no fallback. Anything less certain is tried (the route decides). Presence
 * is known only while this device's hub is connected; otherwise the hub is woken and the route waits for it.
 */
export function knownUnreachable(p: SttProvider): boolean {
  const at = runsOnOf('stt', p);
  const links = modelLinks();
  if (!at || !links || p.fallbackId) return false;
  const me = links.me();
  if (!me || at.deviceId === me || links.online(at.deviceId) || !isLoopbackAddress(p.baseUrl)) return false;
  if (links.connected?.() === false) {
    links.wake?.();
    return false;
  }
  return true;
}

/** The ears for provider `p`; `backup`: the device's own recognizer (it takes over when `p` is out of reach). */
export function sttEars(p: SttProvider, language: string, backup?: Ears): RecordedEars {
  // a computer listens while a host speaks (echo cancellation); a phone's speaker would play into its microphone
  const overlap = !isNative && !touch();
  return new RecordedEars({
    name: p.name,
    openMic,
    transcribe: async (audio, signal) => (await transcribeWithFallback(p, audio, { language, signal })).text,
    reachable: () => !knownUnreachable(p),
    unreachableWhy: () => {
      const at = runsOnOf('stt', p);
      const s = modelStatus('stt', p.id);
      const dev = at ? modelLinks()?.deviceName(at.deviceId) : undefined;
      return s?.state === 'device-offline' && s.detail ? s.detail : dev ? `${dev} is offline, and ${p.name} runs there.` : undefined;
    },
    backup,
    onStandIn: () => markFellBack('stt', p.id),
    overlap,
    keepOpenMs: overlap ? 20_000 : 0,
  });
}
