// Android accepts a request; the clock and map apps own the final result.
// The bridge retains the exact reviewed intent. There is no arbitrary URL,
// intent, destination or duration parameter on the confirmation step.
import { registerPlugin } from '@capacitor/core';
import { nanoid } from 'nanoid';
import { hasPlugin, platform } from './platform';

export type PhoneAction =
  | { kind: 'timer'; seconds: number }
  | { kind: 'alarm'; at: number }
  | { kind: 'navigate'; app: 'maps' | 'waze'; destination: string; calendar: boolean };

export type Handoff = 'sent' | 'cancelled' | 'unavailable' | 'expired' | 'busy' | 'foreground' | 'blocked' | 'invalid' | 'unknown';
interface PhoneBridge {
  review(action: PhoneAction & { id: string }): Promise<{ status: Exclude<Handoff, 'sent'> | 'approved' }>;
  launch(opts: { id: string }): Promise<{ status: Handoff }>;
  cancel(opts: { id: string }): Promise<void>;
}

const phone = registerPlugin<PhoneBridge>('HostCasterPhone');

export const supportsPhone = () => platform === 'android' && hasPlugin('HostCasterPhone');

/** Exact consent is local to one foreground device. Re-check policy *after* the user taps. */
export async function handoff(action: PhoneAction, allowed: () => Promise<boolean>, signal?: AbortSignal): Promise<Handoff> {
  if (!supportsPhone()) return 'unavailable';
  if (signal?.aborted) return 'cancelled';
  const id = nanoid();
  const cancel = () => void phone.cancel({ id }).catch(() => undefined);
  signal?.addEventListener('abort', cancel, { once: true });
  let launching = false;
  try {
    const review = await phone.review({ ...action, id });
    if (review.status !== 'approved') return review.status;
    if (signal?.aborted || !(await allowed()) || signal?.aborted) return 'cancelled';
    launching = true;
    return (await phone.launch({ id })).status;
  } catch {
    // Never repeat a launch if a bridge response was lost.
    return launching ? 'unknown' : 'blocked';
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (!launching) cancel();
  }
}
