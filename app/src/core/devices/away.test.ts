// A device must be gone 20 s (no presence, no open link) before its songs leave what plays next: a server restart or a
// reconnecting socket is not "offline". Once left out, not again until it was back.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AWAY_MS, watchAway } from './stream';
import type { AccountDevice, DevicesState } from './types';

const dev = (id: string, name: string): AccountDevice => ({ id, name, platform: 'desktop', status: 'approved', serves: true, online: true, createdAt: 0, publicKey: 'k' });

describe('watchAway', () => {
  let online: Set<string>;
  let calls: string[];
  let stop: () => void;
  const state = (): DevicesState => ({
    phase: 'ready',
    me: dev('me', 'This phone'),
    devices: [dev('me', 'This phone'), dev('pc', 'Sam PC')],
    connected: true,
    relay: false,
    canServe: true,
    sharedSongs: 0,
    activeStreams: 0,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    online = new Set(['me', 'pc']);
    calls = [];
    const host = { get state() { return state(); }, isOnline: (id: string) => online.has(id) };
    stop = watchAway(host, { leaveOut: (id, reason) => calls.push(`${id}: ${reason}`), back: (id) => calls.push(`${id}: back`) });
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it('leaves out a device gone for 20 s, once', async () => {
    online.delete('pc');
    await vi.advanceTimersByTimeAsync(AWAY_MS - 5_000);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual(['pc: Sam PC is offline']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });

  it('a short drop (a server restart, a reconnect) leaves nothing out', async () => {
    online.delete('pc');
    await vi.advanceTimersByTimeAsync(10_000);
    online.add('pc');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toEqual([]);
  });

  it('back after it was left out: the station takes its songs back; gone again: left out again', async () => {
    online.delete('pc');
    await vi.advanceTimersByTimeAsync(AWAY_MS + 5_000);
    online.add('pc');
    await vi.advanceTimersByTimeAsync(10_000);
    online.delete('pc');
    await vi.advanceTimersByTimeAsync(AWAY_MS + 5_000);
    expect(calls).toEqual(['pc: Sam PC is offline', 'pc: back', 'pc: Sam PC is offline']);
  });

  it('never this device itself', async () => {
    online.delete('me');
    await vi.advanceTimersByTimeAsync(AWAY_MS * 3);
    expect(calls).toEqual([]);
  });
});
