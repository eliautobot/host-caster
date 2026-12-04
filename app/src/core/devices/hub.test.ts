import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { keyRing, newAmk } from './crypto';
import { backoffMs, Hub, PARK_MIN_MS, RECONNECT_MAX_MS, REFUSED_MAX_MS, REFUSED_MIN_MS, socketUrl, uuidBytes, uuidFromBytes, type HubDeps } from './hub';
import { FakeSocket } from './testing/fakeServer';
import type { SocketTicket } from './types';

const ME = '11111111-2222-4333-8444-555555555555';
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ticket = (): SocketTicket => ({ ticket: 't+1/=', path: '/api/devices/socket', iceServers: [{ urls: 'stun:x' }], relay: true });

describe('hub helpers', () => {
  it('backs off 1 s .. 30 s with +-20 % jitter, never under 1 s', () => {
    expect(backoffMs(0, 0.5)).toBe(1000);
    expect(backoffMs(0, 0)).toBe(1000);
    expect(backoffMs(1, 0.5)).toBe(2000);
    expect(backoffMs(3, 0)).toBe(6400);
    expect(backoffMs(3, 1)).toBe(9600);
    expect(backoffMs(10, 0.5)).toBe(RECONNECT_MAX_MS);
    expect(backoffMs(50, 1)).toBe(RECONNECT_MAX_MS);
  });

  it('makes ws/wss URLs from the API base or the page origin', () => {
    expect(socketUrl('https://app.example.com', '/api/devices/socket', 'a+b/c')).toBe('wss://app.example.com/api/devices/socket?ticket=a%2Bb%2Fc');
    expect(socketUrl('http://192.168.1.5:8660/', '/api/devices/socket', 't')).toBe('ws://192.168.1.5:8660/api/devices/socket?ticket=t');
    vi.stubGlobal('location', { origin: 'https://same.example' });
    expect(socketUrl('', '/api/devices/socket', 't')).toBe('wss://same.example/api/devices/socket?ticket=t');
    vi.unstubAllGlobals();
  });

  it('turns device ids into the 16 relay bytes and back', () => {
    const b = uuidBytes(ME);
    expect(b).toHaveLength(16);
    expect(b[0]).toBe(0x11);
    expect(uuidFromBytes(b)).toBe(ME);
    expect(() => uuidBytes('not-a-uuid')).toThrow();
  });
});

describe('Hub', () => {
  let sockets: FakeSocket[];
  let wake: (() => void) | undefined;
  let tickets: number;
  let deps: HubDeps;

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    tickets = 0;
    wake = undefined;
    deps = {
      ticket: async () => {
        tickets++;
        return ticket();
      },
      baseUrl: () => 'https://srv.example',
      socket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      signalKey: () => undefined,
      me: () => ME,
      onWake: (cb) => {
        wake = cb;
        return () => (wake = undefined);
      },
      random: () => 0.5,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const open = async (s: FakeSocket, online: string[] = [ME]) => {
    s.readyState = 1;
    s.deliver(JSON.stringify({ t: 'hello', me: ME, online }));
    await vi.advanceTimersByTimeAsync(0);
  };

  it('connects with a ticket, keeps presence and the list and sync events', async () => {
    const hub = new Hub(deps);
    const events: string[] = [];
    hub.on('open', (e) => events.push(`open:${e.online.join(',')}`));
    hub.on('presence', (e) => events.push(`presence:${e.online.length}`));
    hub.on('devices', () => events.push('devices'));
    hub.on('sync', () => events.push('sync'));
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('wss://srv.example/api/devices/socket?ticket=t%2B1%2F%3D');
    expect(hub.connected).toBe(false);
    await open(sockets[0]!, [ME, OTHER]);
    expect(hub.connected).toBe(true);
    expect(hub.me).toBe(ME);
    expect(hub.relay).toBe(true);
    expect(hub.iceServers).toEqual([{ urls: 'stun:x' }]);
    expect(hub.online(OTHER)).toBe(true);
    sockets[0]!.deliver(JSON.stringify({ t: 'presence', online: [ME] }));
    expect(hub.online(OTHER)).toBe(false);
    sockets[0]!.deliver(JSON.stringify({ t: 'devices' }));
    sockets[0]!.deliver(JSON.stringify({ t: 'sync' }));
    sockets[0]!.deliver('not json');
    expect(events).toEqual([`open:${ME},${OTHER}`, 'presence:1', 'devices', 'sync']);
    hub.stop();
  });

  it('reconnects after 1 s, 2 s, 4 s ... with a new ticket each time, and resets after a good connection', async () => {
    const hub = new Hub(deps);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const count = sockets.length;
      sockets.at(-1)!.serverClose(1006);
      const t0 = Date.now();
      while (sockets.length === count) await vi.advanceTimersByTimeAsync(100);
      waits.push(Date.now() - t0);
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
    expect(tickets).toBe(7);
    await open(sockets.at(-1)!);
    sockets.at(-1)!.serverClose(1006);
    const t0 = Date.now();
    const count = sockets.length;
    while (sockets.length === count) await vi.advanceTimersByTimeAsync(100);
    expect(Date.now() - t0).toBe(1000);
    hub.stop();
  });

  it('a failing ticket request backs off too; a refused one (no device, signed out) waits 30 s .. 5 min, says why, and asks again on wake', async () => {
    let fail: unknown = new ApiError(0, 'offline', 'offline');
    deps.ticket = async () => {
      tickets++;
      if (fail) throw fail;
      return ticket();
    };
    const refused: unknown[] = [];
    const log: string[] = [];
    deps.onRefused = (e) => refused.push(e);
    deps.log = (line) => log.push(line);
    const hub = new Hub(deps);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(tickets).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tickets).toBe(2);
    fail = new ApiError(409, 'no_device', 'no device');
    await vi.advanceTimersByTimeAsync(2000);
    expect(tickets).toBe(3);
    expect(refused).toHaveLength(1);
    // never stopped silently: it waits and says why
    expect(hub.running).toBe(true);
    expect(hub.refused).toBe(true);
    expect(log.at(-1)).toMatch(/refused the socket ticket \(409 no_device\); trying again in 30 s/);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(tickets).toBe(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tickets).toBe(4);
    expect(refused).toHaveLength(2);
    // then 60 s (doubling up to 5 min)
    await vi.advanceTimersByTimeAsync(59_000);
    expect(tickets).toBe(4);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tickets).toBe(5);
    // the app comes back: it asks at once; the refusal is over and it connects
    fail = undefined;
    wake!();
    await vi.advanceTimersByTimeAsync(0);
    expect(tickets).toBe(6);
    expect(sockets).toHaveLength(1);
    await open(sockets[0]!);
    expect(hub.connected).toBe(true);
    expect(hub.refused).toBe(false);
    hub.stop();
    // stopped (signed out, removed): no more tries
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(tickets).toBe(6);
  });

  it('refusal waits grow to 5 min at most', () => {
    expect(backoffMs(0, 0.5, REFUSED_MIN_MS, REFUSED_MAX_MS)).toBe(30_000);
    expect(backoffMs(3, 0.5, REFUSED_MIN_MS, REFUSED_MAX_MS)).toBe(240_000);
    expect(backoffMs(9, 1, REFUSED_MIN_MS, REFUSED_MAX_MS)).toBe(REFUSED_MAX_MS);
  });

  it('connects at once when the network or the app comes back', async () => {
    const hub = new Hub(deps);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    sockets[1]!.serverClose(1006);
    // waiting 2 s now; the app comes back
    await vi.advanceTimersByTimeAsync(100);
    expect(sockets).toHaveLength(2);
    wake!();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(3);
    hub.stop();
  });

  it('a browser tab replaced by a newer socket (4000) parks while hidden until it is shown again', async () => {
    let shown = false;
    deps.visible = () => shown;
    deps.log = () => undefined;
    const hub = new Hub(deps);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    await open(sockets[0]!);
    sockets[0]!.serverClose(4000, 'replaced');
    expect(hub.connected).toBe(false);
    expect(hub.isParked).toBe(true);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(sockets).toHaveLength(1);
    shown = true;
    wake!();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    hub.stop();
  });

  it('a parked browser tab that stays shown asks for the socket back after 60 s, then longer each time in a row', async () => {
    deps.visible = () => true;
    const log: string[] = [];
    deps.log = (line) => log.push(line);
    const hub = new Hub(deps);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    await open(sockets[0]!);
    sockets[0]!.serverClose(4000, 'replaced');
    expect(log.at(-1)).toMatch(/another tab of this device took the socket/);
    await vi.advanceTimersByTimeAsync(PARK_MIN_MS - 1);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    expect(hub.isParked).toBe(false);
    // the other tab takes it back at once: this one waits twice as long now
    await open(sockets[1]!);
    sockets[1]!.serverClose(4000, 'replaced');
    await vi.advanceTimersByTimeAsync(2 * PARK_MIN_MS - 1);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);
    hub.stop();
  });

  it('the desktop and phone apps (one window) connect again after a replaced socket, waiting longer each time in a row', async () => {
    deps.singleWindow = () => true;
    deps.visible = () => false;
    let later = 0;
    deps.now = () => Date.now() + later;
    const log: string[] = [];
    deps.log = (line) => log.push(line);
    const hub = new Hub(deps);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      await open(sockets.at(-1)!);
      const count = sockets.length;
      sockets.at(-1)!.serverClose(4000, 'replaced');
      expect(hub.isParked).toBe(false);
      const t0 = Date.now();
      while (sockets.length === count) await vi.advanceTimersByTimeAsync(100);
      waits.push(Date.now() - t0);
    }
    expect(waits).toEqual([2000, 4000, 8000, 16000, 30000]);
    expect(log[0]).toMatch(/replaced by a newer one of this device; connecting again in 2 s/);
    // a socket that stayed a while: the next replace starts the waits over
    await open(sockets.at(-1)!);
    later = 5 * 60_000;
    const count = sockets.length;
    sockets.at(-1)!.serverClose(4000, 'replaced');
    const t0 = Date.now();
    while (sockets.length === count) await vi.advanceTimersByTimeAsync(100);
    expect(Date.now() - t0).toBe(2000);
    hub.stop();
  });

  it('pings, and a socket that stops answering is dropped and replaced', async () => {
    const hub = new Hub(deps);
    const closes: number[] = [];
    hub.on('close', (e) => closes.push(e.code));
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    await open(sockets[0]!);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ t: 'ping' })]);
    sockets[0]!.deliver(JSON.stringify({ t: 'pong' }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets[0]!.sent).toHaveLength(2);
    // no pong this time
    await vi.advanceTimersByTimeAsync(10_000);
    expect(closes).toEqual([4002]);
    expect(hub.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    // the app comes back while connected: a quick check
    await open(sockets[1]!);
    wake!();
    expect(sockets[1]!.sent.at(-1)).toBe(JSON.stringify({ t: 'ping' }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(closes).toEqual([4002, 4002]);
    hub.stop();
  });

  it('a socket that never says hello is closed after 15 s and tried again', async () => {
    const hub = new Hub(deps);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.readyState = 1;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sockets[0]!.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    hub.stop();
  });

  it('{t:"removed"} stops the hub for good', async () => {
    const hub = new Hub(deps);
    let removed = 0;
    hub.on('removed', () => removed++);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    await open(sockets[0]!);
    sockets[0]!.deliver(JSON.stringify({ t: 'removed' }));
    expect(removed).toBe(1);
    expect(hub.running).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it('seals signals with the account key and refuses to send while closed', async () => {
    const ring = await keyRing(newAmk());
    deps.signalKey = () => ring.signal;
    const hub = new Hub(deps);
    expect(await hub.signal(OTHER, { kind: 'bye', sid: 's', reason: 'closed' })).toBe(false);
    expect(hub.sendBinary(OTHER, new Uint8Array(4))).toBe(false);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    await open(sockets[0]!);
    expect(await hub.signal(OTHER, { kind: 'bye', sid: 's', reason: 'closed' })).toBe(true);
    const sent = JSON.parse(sockets[0]!.sent.at(-1) as string) as { t: string; to: string; data: string };
    expect(sent).toMatchObject({ t: 'signal', to: OTHER });
    expect(sent.data).not.toContain('bye');
    // the other device opens it (sealed from ME to OTHER)
    const other = new Hub({ ...deps, me: () => OTHER });
    expect(await other.openSignal(ME, sent.data)).toEqual({ from: ME, payload: { kind: 'bye', sid: 's', reason: 'closed' } });
    // binary: 16 bytes of the target, then the data; too big for the server is refused
    expect(hub.sendBinary(OTHER, new Uint8Array([9, 8]))).toBe(true);
    const frame = sockets[0]!.sent.at(-1) as Uint8Array;
    expect(uuidFromBytes(frame.subarray(0, 16))).toBe(OTHER);
    expect([...frame.subarray(16)]).toEqual([9, 8]);
    expect(hub.sendBinary(OTHER, new Uint8Array(256 * 1024))).toBe(false);
    expect(hub.sendBinary('bad id', new Uint8Array(1))).toBe(false);
    // incoming binary: the sender's id is stripped
    const got: { from: string; data: Uint8Array }[] = [];
    hub.on('binary', (e) => got.push(e));
    const inFrame = new Uint8Array(19);
    inFrame.set(uuidBytes(OTHER));
    inFrame.set([1, 2, 3], 16);
    sockets[0]!.deliver(inFrame.buffer);
    sockets[0]!.deliver(new Uint8Array(3).buffer);
    expect(got).toHaveLength(1);
    expect(got[0]!.from).toBe(OTHER);
    expect([...got[0]!.data]).toEqual([1, 2, 3]);
    hub.stop();
  });

  it('uses its own device id, never the one a hello names (a mismatch closes and asks for a refresh)', async () => {
    const hub = new Hub(deps);
    const lists: number[] = [];
    hub.on('devices', () => lists.push(1));
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.readyState = 1;
    sockets[0]!.deliver(JSON.stringify({ t: 'hello', me: OTHER, online: [ME, OTHER] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.connected).toBe(false);
    expect(sockets[0]!.closed?.code).toBe(4003);
    expect(lists).toHaveLength(1);
    expect(hub.me).toBe(ME);
    // it tries again later (backoff), and a right hello connects
    await vi.advanceTimersByTimeAsync(1500);
    expect(sockets).toHaveLength(2);
    await open(sockets[1]!);
    expect(hub.connected).toBe(true);
    hub.stop();
  });

  it('keeps the server clock from hello and pong and dates signals with it; a signal that fails only the time test says so', async () => {
    const ring = await keyRing(newAmk());
    deps.signalKey = () => ring.signal;
    const hub = new Hub(deps);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.readyState = 1;
    // the server is 10 minutes ahead of this device's clock
    sockets[0]!.deliver(JSON.stringify({ t: 'hello', me: ME, online: [ME], now: Date.now() + 10 * 60_000 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(Math.round(hub.clockOffsetMs! / 1000)).toBe(600);
    expect(await hub.signal(OTHER, { kind: 'bye', sid: 's', reason: 'closed' })).toBe(true);
    const data = (JSON.parse(sockets[0]!.sent.at(-1) as string) as { data: string }).data;
    // a device on server time opens it; one on a clock 10 minutes behind and no server time hears "clock"
    const synced = new Hub({ ...deps, me: () => OTHER });
    const sOther: FakeSocket[] = [];
    const synced2 = new Hub({ ...deps, me: () => OTHER, socket: (url) => (sOther.push(new FakeSocket(url)), sOther.at(-1)!) });
    synced2.start();
    await vi.advanceTimersByTimeAsync(0);
    sOther[0]!.readyState = 1;
    sOther[0]!.deliver(JSON.stringify({ t: 'hello', me: OTHER, online: [ME, OTHER], now: Date.now() + 10 * 60_000 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(await synced2.openSignal(ME, data)).toMatchObject({ from: ME });
    const clocks: { from: string; skewMs: number }[] = [];
    synced.on('clock', (e) => clocks.push(e));
    expect(await synced.openSignal(ME, data)).toBeUndefined();
    expect(clocks).toHaveLength(1);
    expect(Math.round(clocks[0]!.skewMs / 60_000)).toBe(10);
    // pong refines the offset with half the round trip
    await vi.advanceTimersByTimeAsync(30_000);
    const ping = sockets[0]!.sent.map((x) => JSON.parse(x as string) as { t: string }).filter((m) => m.t === 'ping');
    expect(ping).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    sockets[0]!.deliver(JSON.stringify({ t: 'pong', now: Date.now() + 5 * 60_000 }));
    expect(Math.round(hub.clockOffsetMs! / 1000)).toBe(300);
    hub.stop();
    synced2.stop();
  });

  it('carries pairing messages both ways (plaintext, <= 4 KB) and says when the server refused one', async () => {
    const hub = new Hub(deps);
    const got: unknown[] = [];
    hub.on('pair', (e) => got.push(e));
    hub.on('pair-failed', (e) => got.push(e));
    expect(hub.sendPair(OTHER, '{}')).toBe(false);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    await open(sockets[0]!);
    expect(hub.sendPair(OTHER, '{"k":"nonce"}')).toBe(true);
    expect(JSON.parse(sockets[0]!.sent.at(-1) as string)).toEqual({ t: 'pair', to: OTHER, data: '{"k":"nonce"}' });
    expect(hub.sendPair(OTHER, 'x'.repeat(4097))).toBe(false);
    sockets[0]!.deliver(JSON.stringify({ t: 'pair', from: OTHER, data: '{"k":"commit"}' }));
    sockets[0]!.deliver(JSON.stringify({ t: 'pair', from: OTHER, data: 'x'.repeat(5000) }));
    sockets[0]!.deliver(JSON.stringify({ t: 'pair-failed', to: OTHER, reason: 'offline' }));
    expect(got).toEqual([
      { from: OTHER, data: '{"k":"commit"}' },
      { to: OTHER, reason: 'offline' },
    ]);
    hub.stop();
  });
});
