// Waiting for presence before saying a device is offline (presence.ts): ready at once, woken and ready on the hub's
// open or presence event (or a look a moment later), still not ready at the end of the wait, a caller that gives up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmitter } from '../util/emitter';
import { PRESENCE_WAIT_MS, waitForPresence } from './presence';
import type { DeviceHubEvents } from './types';

describe('waitForPresence', () => {
  let wakes: number;
  let hub: { on: ReturnType<typeof createEmitter<DeviceHubEvents>>['on']; wake: () => void; emit: ReturnType<typeof createEmitter<DeviceHubEvents>>['emit'] };
  beforeEach(() => {
    vi.useFakeTimers();
    wakes = 0;
    const e = createEmitter<DeviceHubEvents>();
    hub = { on: e.on.bind(e), emit: e.emit.bind(e), wake: () => wakes++ };
  });
  afterEach(() => vi.useRealTimers());

  it('ready at once: no wake, no wait', async () => {
    expect(await waitForPresence(hub, () => true)).toBe(true);
    expect(wakes).toBe(0);
  });

  it('wakes the hub and is ready when its open or presence event says so', async () => {
    let online = false;
    const p = waitForPresence(hub, () => online);
    expect(wakes).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    online = true;
    hub.emit('presence', { online: ['pc'] });
    expect(await p).toBe(true);
    // the devices list changes a moment after the event: a look a little later sees it
    online = false;
    const q = waitForPresence(hub, () => online);
    setTimeout(() => (online = true), 2000);
    await vi.advanceTimersByTimeAsync(2300);
    expect(await q).toBe(true);
  });

  it(`still not ready after ${PRESENCE_WAIT_MS / 1000} s: false; a caller that gives up ends the wait`, async () => {
    const p = waitForPresence(hub, () => false);
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(PRESENCE_WAIT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toBe(false);
    const ctl = new AbortController();
    const q = waitForPresence(hub, () => false, { signal: ctl.signal });
    ctl.abort();
    expect(await q).toBe(false);
  });
});
