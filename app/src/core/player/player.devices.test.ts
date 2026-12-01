// Your devices: a device whose songs are in the queue goes offline. Its songs leave what plays next at once (one note),
// the next song this device can play starts, and the 4-in-a-row failure rule never pauses the music over it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdapterEvents, PlayerAdapter, Track } from '../types';
import { createEmitter } from '../util/emitter';
import { DeviceOfflineError } from './errors';
import { Player } from './player';
import { resetUnplayableCache } from './unplayable';

/** plays local songs ('youtube' stands in) and remote songs; remote songs of devices in `offline` do not start */
class FakeService implements PlayerAdapter {
  readonly id = 'svc';
  private em = createEmitter<AdapterEvents>();
  track?: Track;
  started: string[] = [];
  offline = new Set<string>();
  canPlay = (t: Track) => t.source === 'youtube' || t.source === 'remote';
  async load(t: Track) {
    this.track = t;
  }
  play() {
    const t = this.track!;
    return new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        if (t.source === 'remote' && this.offline.has(t.ref.split('/')[0]!)) return reject(new DeviceOfflineError(`${t.ref.split('/')[0]} is offline`));
        this.started.push(t.id);
        this.em.emit('play', undefined);
        resolve();
      }, 0);
    });
  }
  pause() {}
  seek() {}
  volume() {}
  on<E extends keyof AdapterEvents>(e: E, cb: (p: AdapterEvents[E]) => void) {
    return this.em.on(e, cb);
  }
  end() {
    this.em.emit('ended', undefined);
  }
}

class NoDeck implements PlayerAdapter {
  readonly id = 'deck';
  private em = createEmitter<AdapterEvents>();
  canPlay = () => false;
  async load() {}
  async play() {}
  pause() {}
  seek() {}
  volume() {}
  on<E extends keyof AdapterEvents>(e: E, cb: (p: AdapterEvents[E]) => void) {
    return this.em.on(e, cb);
  }
}

const base = { artist: 'A', album: '', durationMs: 180_000, playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0 };
const local = (id: string): Track => ({ ...base, id, title: id, source: 'youtube', ref: id });
const remote = (device: string, n: number): Track => ({ ...base, id: `rmt-${device}-s${n}`, title: `${device} ${n}`, source: 'remote', ref: `${device}/s${n}` });

describe('player: a device of Your devices goes offline', () => {
  let svc: FakeService;
  let p: Player;
  let leftout: { count: number; reason: string }[];
  let skipped: string[];
  let errors: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    resetUnplayableCache();
    svc = new FakeService();
    p = new Player({ graph: null, decks: [new NoDeck(), new NoDeck()], persist: false });
    p.registerAdapter(svc);
    leftout = [];
    skipped = [];
    errors = [];
    p.on('leftout', (e) => leftout.push(e));
    p.on('skipped', ({ track }) => skipped.push(track.id));
    p.on('error', (e) => errors.push(e.message));
  });

  afterEach(() => vi.useRealTimers());

  async function start(list: Track[]) {
    const go = p.playQueue(list);
    await vi.advanceTimersByTimeAsync(10);
    await go;
  }

  it('its songs leave the queue at once and the next song this device can play starts (no pause after 4 in a row)', async () => {
    const pcSongs = Array.from({ length: 40 }, (_, i) => remote('pc', i));
    await start([local('a'), ...pcSongs, remote('phone', 1), local('b')]);
    svc.offline.add('pc');
    svc.end();
    await vi.advanceTimersByTimeAsync(1000);
    expect(p.state.status).toBe('playing');
    expect(svc.started).toEqual(['a', 'rmt-phone-s1']);
    expect(leftout).toHaveLength(1);
    expect(leftout[0]!.reason).toBe('pc is offline');
    expect(leftout[0]!.count).toBe(39); // the one that just failed stays where it was tried
    expect(p.state.queue.filter((t) => t.ref.startsWith('pc/')).length).toBe(1);
    expect(errors).toEqual([]); // one short note, not 40 errors
  });

  it('leaveOut keeps the song playing now and the ones already played', async () => {
    await start([remote('pc', 1), local('a'), remote('pc', 2), remote('pc', 3), local('b')]);
    expect(p.leaveOut((t) => t.ref.startsWith('pc/'), 'pc is offline')).toBe(2);
    expect(p.state.queue.map((t) => t.id)).toEqual(['rmt-pc-s1', 'a', 'b']);
    expect(p.state.track?.id).toBe('rmt-pc-s1');
    expect(p.leaveOut((t) => t.ref.startsWith('pc/'), 'pc is offline')).toBe(0);
    expect(leftout).toHaveLength(1);
  });

  it('when nothing else can play, the music stops at the end instead of trying the offline songs forever', async () => {
    await start([local('a'), remote('pc', 1), remote('pc', 2), remote('pc', 3)]);
    svc.offline.add('pc');
    svc.end();
    await vi.advanceTimersByTimeAsync(2000);
    expect(svc.started).toEqual(['a']);
    expect(p.state.status).not.toBe('playing');
    expect(leftout).toHaveLength(1);
  });

  it('a song someone picks from an offline device says why and waits', async () => {
    svc.offline.add('pc');
    await start([remote('pc', 1), remote('pc', 2), local('a')]);
    await vi.advanceTimersByTimeAsync(500);
    expect(errors).toEqual(['pc is offline']);
    expect(p.state.status).toBe('paused');
    expect(svc.started).toEqual([]);
    expect(p.state.queue.map((t) => t.id)).toEqual(['rmt-pc-s1', 'a']);
  });

  it('the last song of an offline device that comes up by itself is skipped with a short note', async () => {
    await start([local('a'), remote('pc', 1), local('b')]);
    svc.offline.add('pc');
    svc.end();
    await vi.advanceTimersByTimeAsync(1000);
    expect(svc.started).toEqual(['a', 'b']);
    expect(skipped).toEqual(['rmt-pc-s1']);
    expect(leftout).toEqual([]);
    expect(errors).toEqual([]);
  });
});
