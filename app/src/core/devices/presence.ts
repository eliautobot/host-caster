// Your devices: presence can be behind. This device's hub socket may have dropped and not be back yet (a phone that
// slept, a network change), or the other device came back a moment ago. A request that needs another device which
// looks offline, or a hub that is not connected, first wakes the hub (connect now, or check that the open socket
// still answers) and waits a few seconds for its hello or presence; only then does it say the device is offline.
import type { DeviceHub } from './types';

/** how long a request waits for the hub to connect, or for the device it needs to show up, before it fails */
export const PRESENCE_WAIT_MS = 6000;
/** presence also reaches the devices list through the service; look again this often while waiting */
const LOOK_AGAIN_MS = 250;

/**
 * True when `ready()` (at once, or after waking the hub and waiting up to `ms` for its open or presence events).
 * Resolves false at the end of the wait or when `signal` aborts; never throws.
 */
export function waitForPresence(
  hub: Pick<DeviceHub, 'on' | 'wake'>,
  ready: () => boolean,
  opts: { ms?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  if (ready()) return Promise.resolve(true);
  const ms = opts.ms ?? PRESENCE_WAIT_MS;
  hub.wake?.();
  if (ms <= 0 || opts.signal?.aborted) return Promise.resolve(ready());
  return new Promise<boolean>((resolve) => {
    let done = false;
    const offs: (() => void)[] = [];
    const finish = () => {
      if (done) return;
      done = true;
      for (const off of offs) off();
      resolve(ready());
    };
    const look = () => {
      if (ready()) finish();
    };
    offs.push(hub.on('open', look), hub.on('presence', look));
    const every = setInterval(look, LOOK_AGAIN_MS);
    const timer = setTimeout(finish, ms);
    offs.push(() => clearInterval(every), () => clearTimeout(timer));
    if (opts.signal) {
      const signal = opts.signal;
      signal.addEventListener('abort', finish, { once: true });
      offs.push(() => signal.removeEventListener('abort', finish));
    }
  });
}
