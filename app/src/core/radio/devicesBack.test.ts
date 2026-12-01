// A station and the devices it left out (Your devices): it takes a device's songs back when the device can be asked
// again (also when the 20 s away watch never saw it leave), and starts again by itself only when the music stopped
// solely because a device went offline while it was on air.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayerStatus, Station, Track } from '../types';
import { HALT_WINDOW_MS, StationDevices } from './devicesBack';
import { preferLocalCopies } from './queue';

let n = 0;
function track(source: Track['source'], title: string, ref?: string): Track {
  n++;
  return { id: `${source}-${n}`, title, artist: 'Lumen Drive', album: 'First Signal', durationMs: 200_000, source, ref: ref ?? `ref-${n}`, playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0 };
}

describe('the devices a station left out', () => {
  let online: Set<string>;
  let clock: number;
  let backs: number;
  let w: StationDevices;
  beforeEach(() => {
    online = new Set();
    clock = 1_000_000;
    backs = 0;
    w = new StationDevices({ available: (d) => online.has(d), onBack: () => backs++, now: () => clock, everyMs: 1e9 });
  });
  afterEach(() => w.stop());

  it('stationQueue says which devices it left out', () => {
    const mine = track('local', 'Morning Light');
    const a = track('remote', 'Coffee Run', 'devA/s1');
    const b = track('remote', 'Late Train', 'devB/s2');
    const left = new Set<string>();
    expect(preferLocalCopies([mine, a, b], [mine, a, b], (ref) => ref.startsWith('devA/'), left).map((t) => t.id)).toEqual([mine.id, a.id]);
    expect([...left]).toEqual(['devB']);
  });

  it('a device left out when the queue was built: back (online or a link) -> the queue is built again, once', () => {
    w.built({ tracks: [track('local', 'Morning Light')], leftOut: ['devA'] });
    w.check();
    expect(backs).toBe(0);
    online.add('devA');
    w.check();
    w.check();
    expect(backs).toBe(1);
    expect(w.leftOut).toEqual([]);
  });

  it('a device whose songs left while the station played is waited for too (no 20 s watch needed)', () => {
    w.built({ tracks: [track('remote', 'Coffee Run', 'devA/s1'), track('remote', 'Late Train', 'devB/s2')], leftOut: [] });
    online.add('devB');
    // the player left out the songs of a device that went offline: the queue's devices that are not available
    w.offline();
    expect(w.leftOut).toEqual(['devA']);
    // a song of a device that is still online (some other reason) is not waited for
    w.offline(track('remote', 'Late Train', 'devB/s3'));
    expect(w.leftOut).toEqual(['devA']);
    online.add('devA');
    w.check();
    expect(backs).toBe(1);
  });

  it('the timer looks again by itself while a device is left out', () => {
    vi.useFakeTimers();
    try {
      const t = new StationDevices({ available: (d) => online.has(d), onBack: () => backs++, everyMs: 1000 });
      t.built({ tracks: [], leftOut: ['devA'] });
      vi.advanceTimersByTime(3000);
      expect(backs).toBe(0);
      online.add('devA');
      vi.advanceTimersByTime(1000);
      expect(backs).toBe(1);
      vi.advanceTimersByTime(5000);
      expect(backs).toBe(1);
      t.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  const go = (...steps: PlayerStatus[]) => steps.forEach((s) => w.state(s));

  it('stopped because the songs of a device that went offline left: halted (starts again by itself)', () => {
    w.built({ tracks: [track('remote', 'Coffee Run', 'devA/s1')], leftOut: [] });
    go('loading', 'playing');
    // the next song's start finds the device offline: its songs leave, nothing is left
    w.offline(track('remote', 'Coffee Run', 'devA/s1'));
    go('loading');
    clock += 200;
    go('paused');
    expect(w.halted).toBe(true);
    // it plays again (after the radio built the queue again, or the person tapped play)
    go('loading', 'playing');
    expect(w.halted).toBe(false);
  });

  it('a station started while its only device is offline: halted too', () => {
    w.built({ tracks: [track('remote', 'Coffee Run', 'devA/s1')], leftOut: ['devA'] });
    go('paused', 'loading');
    w.offline(track('remote', 'Coffee Run', 'devA/s1'));
    go('paused');
    expect(w.halted).toBe(true);
  });

  it('the queue ran out (a song ended, nothing after it) with songs of a device left out: halted', () => {
    w.built({ tracks: [track('local', 'Morning Light'), track('remote', 'Coffee Run', 'devA/s1')], leftOut: [] });
    go('playing');
    w.offline();
    clock += 10 * 60_000;
    w.ended();
    go('paused');
    expect(w.halted).toBe(true);
  });

  it('paused by the person: never halted (waits for a tap), also when a device leaves while paused', () => {
    w.built({ tracks: [track('remote', 'Coffee Run', 'devA/s1')], leftOut: [] });
    go('playing');
    clock += 60_000;
    go('paused');
    expect(w.halted).toBe(false);
    w.offline();
    go('paused');
    expect(w.halted).toBe(false);
    // a pause right after the music moved on from an offline song is still the person's
    go('loading');
    w.offline(track('remote', 'Coffee Run', 'devA/s1'));
    go('playing');
    clock += 500;
    go('paused');
    expect(w.halted).toBe(false);
  });

  it('a stop long after a device left, with nothing ending: not halted', () => {
    w.built({ tracks: [track('remote', 'Coffee Run', 'devA/s1')], leftOut: [] });
    go('loading');
    w.offline();
    clock += HALT_WINDOW_MS + 1;
    go('paused');
    expect(w.halted).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ the radio itself

const fake = vi.hoisted(() => {
  type Cb = (x: unknown) => void;
  const subs = new Map<string, Set<Cb>>();
  const player = {
    state: { status: 'idle' as string, track: undefined as unknown, queue: [] as unknown[], live: false, durationMs: 0, positionMs: 0 },
    loads: 0,
    plays: 0,
    added: [] as unknown[][],
    on(e: string, cb: Cb) {
      if (!subs.has(e)) subs.set(e, new Set());
      subs.get(e)!.add(cb);
      return () => subs.get(e)!.delete(cb);
    },
    emit(e: string, x?: unknown) {
      for (const cb of subs.get(e) ?? []) cb(x);
    },
    setStatus(s: string) {
      player.state = { ...player.state, status: s };
      player.emit('state', player.state);
    },
    async load(q: unknown[]) {
      player.loads++;
      player.state = { ...player.state, queue: q, track: q[0] };
    },
    async play() {
      player.plays++;
      player.setStatus('playing');
    },
    pause() {
      if (player.state.status === 'playing' || player.state.status === 'loading') player.setStatus('paused');
    },
    clearUpcoming() {},
    async addToQueue(q: unknown[]) {
      player.added.push(q);
    },
    stopVoice() {},
  };
  return { player, queue: { tracks: [] as unknown[], leftOut: [] as string[] }, online: new Set<string>() };
});

vi.mock('../player', () => ({ player: fake.player }));
vi.mock('./queue', async (orig) => ({
  ...(await orig<typeof import('./queue')>()),
  stationQueue: async () => ({ tracks: fake.queue.tracks, live: false, anyApp: false, leftOut: fake.queue.leftOut }),
}));
vi.mock('./prepare', async (orig) => ({ ...(await orig<typeof import('./prepare')>()), loadLineup: async () => [], warmUpBrains: () => undefined }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), reportNowPlaying: async () => undefined }));
vi.mock('../agent/headsup', async (orig) => ({ ...(await orig<typeof import('../agent/headsup')>()), headsUpWatch: { start: () => undefined, stop: () => undefined } }));
vi.mock('../memory', async (orig) => ({ ...(await orig<typeof import('../memory')>()), startMemory: () => undefined, memoryOnPlay: () => undefined }));

describe('a station on air and Your devices', async () => {
  const { radio } = await import('./radio');
  const { setRemoteLookup } = await import('../devices/remoteInfo');
  const { saveStation } = await import('../db');

  const station = async (): Promise<Station> => {
    const s = await saveStation({ name: 'Library', hostIds: [], sources: [{ kind: 'library' }], shuffle: false, talkEvery: 3 } as unknown as Station);
    return s;
  };

  // the device is seen back: the watch starts the refresh by itself (waited for here)
  const back = async () => {
    const r = radio as unknown as { away: StationDevices; refreshing?: Promise<void> };
    r.away.check();
    expect(r.refreshing).toBeDefined();
    await r.refreshing;
  };

  beforeEach(() => {
    fake.online.clear();
    setRemoteLookup({ name: () => 'PC', available: (id) => fake.online.has(id) });
    Object.assign(fake.player, { loads: 0, plays: 0, added: [] });
    fake.player.state = { ...fake.player.state, status: 'idle', track: undefined };
  });
  afterEach(() => {
    radio.stop();
    setRemoteLookup(undefined);
  });

  it('built while a device was offline (never seen leaving): takes its songs back when it comes online', async () => {
    const st = await station();
    fake.queue = { tracks: [track('local', 'Morning Light')], leftOut: ['devA'] };
    await radio.start(st.id);
    expect(fake.player.plays).toBe(1);
    fake.queue = { tracks: [track('local', 'Morning Light'), track('remote', 'Coffee Run', 'devA/s1')], leftOut: [] };
    fake.online.add('devA');
    await back();
    expect(fake.player.added.length).toBe(1);
    expect((fake.player.added[0] as Track[]).some((t) => t.ref === 'devA/s1')).toBe(true);
    // it was playing: nothing else happens to the music
    expect(fake.player.loads).toBe(1);
  });

  it('stopped only because its device went offline: starts again by itself when the device is back', async () => {
    const st = await station();
    fake.queue = { tracks: [track('remote', 'Coffee Run', 'devA/s1')], leftOut: [] };
    fake.online.add('devA');
    await radio.start(st.id);
    // the device goes offline; the next start fails, its songs leave, the music stops
    fake.online.delete('devA');
    fake.player.setStatus('loading');
    fake.player.emit('leftout', { count: 30, reason: 'PC is offline' });
    fake.player.setStatus('paused');
    expect((radio as unknown as { away: StationDevices }).away.halted).toBe(true);
    fake.online.add('devA');
    await back();
    expect(fake.player.loads).toBe(2);
    expect(fake.player.plays).toBe(2);
    expect(fake.player.state.status).toBe('playing');
  });

  it('paused by the person: the songs come back, the music waits for a tap', async () => {
    const st = await station();
    fake.queue = { tracks: [track('remote', 'Coffee Run', 'devA/s1'), track('local', 'Morning Light')], leftOut: [] };
    fake.online.add('devA');
    await radio.start(st.id);
    fake.player.pause();
    fake.online.delete('devA');
    fake.player.emit('leftout', { count: 30, reason: 'PC is offline' });
    fake.online.add('devA');
    await back();
    expect(fake.player.plays).toBe(1);
    expect(fake.player.added.length).toBe(1);
    expect(fake.player.state.status).toBe('paused');
  });
});
