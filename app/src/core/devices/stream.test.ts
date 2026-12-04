import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmitter } from '../util/emitter';
import { currentLinks, setLinks, type LinkContext } from './link/context';
import type { LinkManager } from './link/links';
import { aheadSongs, keepAhead, remoteSongBlobUrl, type LinksSource } from './receive';
import { approvedIn, deckSongs, followPlayer, wireLinks, type LinkHost } from './stream';
import type { Track } from '../types';
import type { AccountDevice, DeviceHub, DeviceHubEvents, DevicesState } from './types';

function device(id: string, status: AccountDevice['status'] = 'approved'): AccountDevice {
  return { id, name: id, platform: 'web', status, serves: true, online: true, createdAt: 0, publicKey: 'k' } as AccountDevice;
}

function state(devices: AccountDevice[]): DevicesState {
  return { phase: 'ready', me: devices[0], devices, connected: true, relay: false, canServe: true } as unknown as DevicesState;
}

function fakeHost(initial: DevicesState) {
  const emitter = createEmitter<{ change: DevicesState }>();
  const hubEvents = createEmitter<DeviceHubEvents>();
  const hub: DeviceHub = {
    connected: true,
    me: 'me',
    iceServers: [],
    relay: false,
    online: () => true,
    signal: async () => true,
    sendBinary: () => true,
    on: (event, cb) => hubEvents.on(event, cb),
  };
  const host: LinkHost & { set(s: DevicesState): void } = {
    state: initial,
    hub,
    on: (_event, cb) => emitter.on('change', cb),
    localSong: async () => undefined,
    localArt: async () => undefined,
    isOnline: () => true,
    deviceName: (id) => id,
    setArtFetcher: () => undefined,
    setActiveStreams: () => undefined,
    set(s) {
      (this as { state: DevicesState }).state = s;
      emitter.emit('change', s);
    },
  };
  return host;
}

const offs: (() => void)[] = [];
afterEach(() => {
  for (const off of offs.splice(0)) off();
});

describe('wireLinks and approved devices', () => {
  it('approvedIn: approved devices yes, pending or unknown no, a list not loaded yet yes', () => {
    const s = state([device('me'), device('pc'), device('new', 'pending')]);
    expect(approvedIn(s, 'pc')).toBe(true);
    expect(approvedIn(s, 'new')).toBe(false);
    expect(approvedIn(s, 'gone')).toBe(false);
    expect(approvedIn(state([]), 'pc')).toBe(true);
  });

  it('closes links when a device leaves the approved list (and not on other changes)', () => {
    const host = fakeHost(state([device('me'), device('pc'), device('phone')]));
    offs.push(wireLinks(host));
    const links = currentLinks()?.links;
    expect(links).toBeDefined();
    const spy = vi.spyOn(links!, 'peersChanged');
    // same approved list (presence changed): nothing to close
    host.set(state([device('me'), { ...device('pc'), online: false }, device('phone')]));
    expect(spy).not.toHaveBeenCalled();
    // the phone was removed on another device
    host.set(state([device('me'), device('pc')]));
    expect(spy).toHaveBeenCalledTimes(1);
    // and the context answers no for it from now on
    expect(currentLinks()?.ctx.approved?.('phone')).toBe(false);
    expect(currentLinks()?.ctx.approved?.('pc')).toBe(true);
  });
});

describe('the whole-song fallback follows the player', () => {
  const song = (id: string, source: Track['source'] = 'remote') => ({ id, source, ref: source === 'remote' ? `dev1/${id}` : id }) as Track;
  // a link that never opens: the download waits until it is stopped
  const hang: LinksSource = () => ({ open: () => new Promise(() => undefined) });

  it('keeps loading the current and the next song, stops the rest, and knows the songs in the decks', async () => {
    const next = remoteSongBlobUrl('dev1/b', { links: hang });
    let state = 'loading';
    next.then(
      () => (state = 'done'),
      (e: { code?: string }) => (state = e.code ?? 'failed'),
    );
    followPlayer({ track: song('a'), queue: [song('a'), song('b')], index: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(state).toBe('loading'); // the next one (crossfade) may load
    expect(deckSongs()).toEqual(['dev1/a']);
    followPlayer({ track: song('c', 'local'), queue: [song('c', 'local')], index: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(state).toBe('aborted');
    // the remote song before stays pinned (still fading out) until another song follows
    expect(deckSongs()).toEqual(['dev1/a']);
    followPlayer({ track: song('d'), queue: [song('d')], index: 0 });
    expect(deckSongs()).toEqual(['dev1/d']);
  });
});

describe('the link for the next song opens ahead', () => {
  const song = (id: string, ref?: string) => ({ id, source: ref ? 'remote' : 'local', ref: ref ?? id }) as Track;

  function fakeLinks(fail = false) {
    const ensured: string[] = [];
    const opened: string[] = [];
    const links = {
      ensure: async (device: string) => {
        ensured.push(device);
        if (fail) throw new Error('unreachable');
        return {};
      },
      open: async (device: string) => {
        opened.push(device);
        return {};
      },
    };
    setLinks({ ctx: { hub: { me: 'me' } } as unknown as LinkContext, links: links as unknown as LinkManager });
    offs.push(() => setLinks(undefined));
    return { ensured, opened };
  }

  it('opens the link of the device the next song is on, once per song, without asking for any song', async () => {
    const f = fakeLinks();
    const queue = [song('w1', 'pc/a'), song('w2', 'tablet/b'), song('w3'), song('w4', 'pc/c')];
    followPlayer({ track: queue[0], queue, index: 0 });
    expect(f.ensured).toEqual(['tablet']);
    // the same song again (position, volume): nothing new
    followPlayer({ track: queue[0], queue, index: 0 });
    followPlayer({ track: queue[0], queue, index: 0 });
    expect(f.ensured).toEqual(['tablet']);
    // the next song is on this device: nothing to open
    followPlayer({ track: queue[1], queue, index: 1 });
    expect(f.ensured).toEqual(['tablet']);
    followPlayer({ track: queue[2], queue, index: 2 });
    expect(f.ensured).toEqual(['tablet', 'pc']);
    // the last song: no next one
    followPlayer({ track: queue[3], queue, index: 3 });
    expect(f.ensured).toEqual(['tablet', 'pc']);
    // a song of this device itself is never linked to
    followPlayer({ track: song('w5'), queue: [song('w5'), song('w6', 'me/x')], index: 0 });
    expect(f.ensured).toEqual(['tablet', 'pc']);
    expect(f.opened).toEqual([]);
  });

  it('a link that does not open is left to the song itself (no error here)', async () => {
    const f = fakeLinks(true);
    const queue = [song('f1', 'pc/a'), song('f2', 'tablet/b')];
    followPlayer({ track: queue[0], queue, index: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(f.ensured).toEqual(['tablet']);
  });

  it("once the current song plays, the next song's first bytes are fetched ahead; a changed queue drops them", async () => {
    const f = fakeLinks();
    const reads: { device: string; body: unknown }[] = [];
    // the fake link answers a READ by taking it (nothing ever comes)
    const links = currentLinks()!.links as unknown as { open: (d: string) => Promise<unknown> };
    links.open = async (device: string) => {
      f.opened.push(device);
      return { read: (body: unknown) => (reads.push({ device, body }), { req: 1, consumed: () => undefined, cancel: () => undefined }) };
    };
    const queue = [song('p1', 'pc/a'), song('p2', 'tablet/b'), song('p3', 'pc/c')];
    followPlayer({ track: queue[0], queue, index: 0, status: 'loading' });
    await new Promise((r) => setTimeout(r, 5));
    // the current song is starting: only the next link, no bytes yet
    expect(reads).toEqual([]);
    followPlayer({ track: queue[0], queue, index: 0, status: 'playing' });
    await new Promise((r) => setTimeout(r, 5));
    expect(reads).toEqual([{ device: 'tablet', body: { song: 'b', start: 0, end: 512 * 1024 - 1, window: 512 * 1024 } }]);
    expect(aheadSongs()).toEqual(['tablet/b']);
    // again (position, volume): nothing new
    followPlayer({ track: queue[0], queue, index: 0, status: 'playing' });
    await new Promise((r) => setTimeout(r, 5));
    expect(reads).toHaveLength(1);
    // the queue changed: another song is next, the first one's start goes
    const other = [queue[0], queue[2]];
    followPlayer({ track: other[0], queue: other, index: 0, status: 'playing' });
    await new Promise((r) => setTimeout(r, 5));
    expect(aheadSongs()).toEqual(['pc/c']);
    expect(reads.map((r) => r.device)).toEqual(['tablet', 'pc']);
    keepAhead([]);
  });
});
