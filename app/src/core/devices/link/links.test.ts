import { afterEach, describe, expect, it } from 'vitest';
import { createEmitter } from '../../util/emitter';
import type { DeviceHub, DeviceHubEvents, SignalPayload } from '../types';
import { LinkError, LinkManager } from './links';
import { memoryPair, type MemoryTransport } from './memory';
import type { DirectAttempt, DirectConnector, DirectOptions } from './peer';
import type { Responder } from './session';
import type { Transport } from './transport';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** the server's hub as seen by each device: signals arrive opened, relay frames with the sender's id */
class FakeHub implements DeviceHub {
  connected = true;
  iceServers: RTCIceServer[] = [];
  relay = true;
  /** the server refuses this device's relay frames (relay-failed with this reason) */
  relayFail?: DeviceHubEvents['relay-failed']['reason'];
  sent: SignalPayload[] = [];
  relayed = 0;
  wake?: () => void;
  private emitter = createEmitter<DeviceHubEvents>();

  constructor(
    readonly me: string,
    private net: Map<string, FakeHub>,
  ) {
    net.set(me, this);
  }

  online(id: string): boolean {
    return Boolean(this.net.get(id)?.connected);
  }

  async signal(to: string, payload: SignalPayload): Promise<boolean> {
    if (!this.connected) return false;
    this.sent.push(payload);
    const peer = this.net.get(to);
    if (!peer?.connected) {
      setTimeout(() => this.emit('signal-failed', { to, reason: 'offline' }), 0);
      return true;
    }
    const copy = JSON.parse(JSON.stringify(payload)) as SignalPayload;
    setTimeout(() => peer.emit('opened', { from: this.me, payload: copy }), 0);
    return true;
  }

  sendBinary(to: string, data: Uint8Array): boolean {
    if (!this.connected) return false;
    const peer = this.net.get(to);
    if (!this.relay || this.relayFail) {
      const reason = this.relayFail ?? 'off';
      setTimeout(() => this.emit('relay-failed', { to, reason }), 0);
      return true;
    }
    if (!peer?.connected) return true;
    this.relayed++;
    const copy = data.slice();
    setTimeout(() => peer.emit('binary', { from: this.me, data: copy }), 0);
    return true;
  }

  on<K extends keyof DeviceHubEvents>(event: K, cb: (e: DeviceHubEvents[K]) => void): () => void {
    return this.emitter.on(event, cb);
  }

  emit<K extends keyof DeviceHubEvents>(event: K, e: DeviceHubEvents[K]): void {
    this.emitter.emit(event, e);
  }
}

/** WebRTC stand-in: offer -> answer -> a memory transport pair (after `delayMs`); `works: false` never connects */
function fakeDirect(state: { works: boolean; tries: number; delayMs?: number }): DirectConnector {
  const pending = new Map<string, (t: Transport) => void>();
  return (opts: DirectOptions): DirectAttempt => {
    let resolve!: (t: Transport) => void;
    let reject!: (e: Error) => void;
    const opened = new Promise<Transport>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    opened.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => reject(new Error('timeout')), opts.timeoutMs);
    let ended = false;
    const end = (e: Error) => {
      ended = true;
      clearTimeout(timer);
      reject(e);
    };
    if (opts.initiator) {
      state.tries++;
      pending.set(opts.sid, (t) => {
        clearTimeout(timer);
        resolve(t);
      });
      void opts.send({ kind: 'offer', sid: opts.sid, sdp: 'v=0 fake' });
    } else {
      void opts.send({ kind: 'answer', sid: opts.sid, sdp: 'v=0 fake answer' }).then(async () => {
        if (!state.works) return;
        if (state.delayMs) await wait(state.delayMs);
        if (ended) return;
        const [a, b] = memoryPair();
        clearTimeout(timer);
        timer = undefined;
        resolve(b);
        setTimeout(() => pending.get(opts.sid)?.(a), 0);
      });
    }
    return {
      sid: opts.sid,
      opened,
      signal: (p) => {
        if (p.kind === 'bye') end(new Error(p.reason === 'not-sharing' ? 'not-sharing' : `bye-${p.reason}`));
      },
      close: (reason) => end(new Error(reason)),
    };
  };
}

const song = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 5 + 1) & 0xff);
const respond: Responder = (r, out) => {
  if (r.kind !== 'read') return out.error('not_found', 'no');
  void (async () => {
    out.head({ total: song.length, start: 0, end: song.length - 1, mime: 'audio/mpeg' });
    try {
      await out.write(song);
      out.end();
    } catch {
      // cancelled
    }
  })();
};

const managers: LinkManager[] = [];
interface WorldOptions {
  direct?: boolean;
  /** how long a link waits for presence first (default here 50 ms; the app's is presence.ts PRESENCE_WAIT_MS) */
  presenceWaitMs?: number;
  /** the serving device has no WebRTC (it refuses offers at once) */
  servingDirect?: boolean;
  /** the direct link opens this much later */
  directDelayMs?: number;
  relay?: boolean;
  sharing?: boolean;
  idleMs?: number;
  songIdleMs?: number;
  models?: boolean;
  openTimeoutMs?: number;
  headStartMs?: number;
  /** ensure()'s ping of a link in doubt */
  checkMs?: number;
}

function world(opts: WorldOptions = {}) {
  const net = new Map<string, FakeHub>();
  const hp = new FakeHub('player', net);
  const hs = new FakeHub('serving', net);
  hp.relay = hs.relay = opts.relay ?? true;
  const state = { works: opts.direct ?? true, tries: 0, delayMs: opts.directDelayMs };
  let sharing = opts.sharing ?? true;
  let models = opts.models ?? false;
  // devices each side no longer counts as approved
  const removed = { player: new Set<string>(), serving: new Set<string>() };
  // one stand-in network for both devices (the offer side waits for the answer side's transport)
  const direct = fakeDirect(state);
  const mk = (hub: FakeHub, serves: boolean) =>
    new LinkManager({
      hub,
      sharing: () => serves && sharing,
      models: () => serves && models,
      fetchRespond: (_r, _b, out) => {
        out.respond({ status: 200, headers: { 'content-type': 'application/json' } });
        void out.write(new TextEncoder().encode('{"ok":true}')).then(() => out.end());
      },
      respond,
      direct: serves && opts.servingDirect === false ? undefined : direct,
      openTimeoutMs: opts.openTimeoutMs ?? 60,
      checkMs: opts.checkMs,
      relayTimeoutMs: 500,
      directHeadStartMs: opts.headStartMs,
      idleMs: opts.idleMs,
      songIdleMs: opts.songIdleMs,
      approved: (d) => !removed[hub.me as 'player' | 'serving'].has(d),
      presenceWaitMs: opts.presenceWaitMs ?? 50,
    });
  const player = mk(hp, false);
  const serving = mk(hs, true);
  player.start();
  serving.start();
  managers.push(player, serving);
  return { player, serving, hp, hs, state, removed, setSharing: (on: boolean) => (sharing = on), setModels: (on: boolean) => (models = on) };
}

afterEach(() => {
  for (const m of managers.splice(0)) m.stop();
});

/** the sids of a manager's tries (each open link keeps its own) */
const tries = (m: LinkManager) => [...(m as unknown as { attempts: Map<string, unknown> }).attempts.keys()].sort();
const linkSids = (m: LinkManager) => m.stats().map((s) => s.sid).sort();
const sentOf = <K extends SignalPayload['kind']>(hub: FakeHub, kind: K) => hub.sent.filter((p): p is Extract<SignalPayload, { kind: K }> => p.kind === kind);

async function readAll(m: LinkManager, device = 'serving'): Promise<{ ok: boolean; bytes: number; code?: string }> {
  const link = await m.open(device);
  return new Promise((resolve) => {
    let bytes = 0;
    const h = link.read(
      { song: 's1', start: 0 },
      {
        head: () => undefined,
        data: (b) => {
          bytes += b.length;
          h.consumed(b.length);
        },
        end: () => resolve({ ok: true, bytes }),
        error: (code) => resolve({ ok: false, bytes, code }),
      },
    );
  });
}

describe('LinkManager', () => {
  it('opens a direct link through sealed signals and reuses it', async () => {
    const w = world();
    expect(await readAll(w.player)).toEqual({ ok: true, bytes: song.length });
    expect(await readAll(w.player)).toEqual({ ok: true, bytes: song.length });
    expect(w.state.tries).toBe(1);
    const [stat] = w.player.stats();
    expect(stat).toMatchObject({ device: 'serving', role: 'player', transport: 'direct', requests: 2 });
    expect(stat!.bytesIn).toBeGreaterThan(song.length * 2);
    expect(w.serving.stats()[0]).toMatchObject({ device: 'player', role: 'server', transport: 'direct' });
    // the offer and answer went as signals; no relay frames
    expect(w.hp.sent.some((p) => p.kind === 'offer')).toBe(true);
    expect(w.hs.sent.some((p) => p.kind === 'answer')).toBe(true);
    expect(w.hp.relayed + w.hs.relayed).toBe(0);
  });

  it('falls back to the relay when no direct connection opens in time', async () => {
    const w = world({ direct: false });
    expect(await readAll(w.player)).toEqual({ ok: true, bytes: song.length });
    expect(w.player.stats()[0]).toMatchObject({ transport: 'relay', active: 0 });
    expect(w.hp.sent.map((p) => p.kind)).toContain('relay-hello');
    expect(w.hs.sent.map((p) => p.kind)).toContain('relay-ack');
    // the failed direct try was called off
    expect(w.hp.sent.some((p) => p.kind === 'bye' && p.reason === 'failed')).toBe(true);
    expect(w.hp.relayed).toBeGreaterThan(0);
    expect(w.hs.relayed).toBeGreaterThan(5);
  });

  it('without a direct connection and with the relay off: unreachable', async () => {
    const w = world({ direct: false, relay: false, headStartMs: 10 });
    await expect(w.player.open('serving')).rejects.toMatchObject({ code: 'unreachable' });
    // no relay try beside the direct one
    expect(sentOf(w.hp, 'relay-hello')).toHaveLength(0);
    expect(tries(w.player)).toEqual([]);
  });

  it('a device that does not share says so (no relay try)', async () => {
    const w = world({ sharing: false });
    await expect(w.player.open('serving')).rejects.toMatchObject({ code: 'not_sharing' });
    expect(w.hp.sent.some((p) => p.kind === 'relay-hello')).toBe(false);
  });

  it('an offline device fails after a short wait for presence', async () => {
    const w = world();
    w.hs.connected = false;
    await expect(w.player.open('serving')).rejects.toBeInstanceOf(LinkError);
    await expect(w.player.open('serving')).rejects.toMatchObject({ code: 'offline' });
  });

  it('a device that presence says is offline, or a hub that is not connected, is woken and waited for before the link fails', async () => {
    const w = world({ presenceWaitMs: 2000 });
    let wakes = 0;
    w.hp.wake = () => wakes++;
    // this device's hub is down and the other device looks offline; both come back within the wait
    w.hp.connected = false;
    w.hs.connected = false;
    const t0 = Date.now();
    const opening = w.player.open('serving');
    await wait(150);
    w.hp.connected = true;
    w.hp.emit('open', { me: 'player', online: ['player'] });
    await wait(150);
    w.hs.connected = true;
    w.hp.emit('presence', { online: ['player', 'serving'] });
    const link = await opening;
    expect(link.closed).toBe(false);
    expect(wakes).toBe(1);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect((await readAll(w.player)).ok).toBe(true);
    // still offline at the end of the wait: offline; a hub that never connects: no_hub
    w.player.stop();
    const v = world({ presenceWaitMs: 300 });
    v.hs.connected = false;
    const t1 = Date.now();
    await expect(v.player.open('serving')).rejects.toMatchObject({ code: 'offline' });
    expect(Date.now() - t1).toBeGreaterThanOrEqual(250);
    v.hp.connected = false;
    await expect(v.player.open('serving')).rejects.toMatchObject({ code: 'no_hub' });
  });

  it('forceRelay switches new links to the relay and back', async () => {
    const w = world();
    expect((await readAll(w.player)).ok).toBe(true);
    expect(w.player.stats()[0]!.transport).toBe('direct');
    w.player.forceRelay(true);
    expect(w.player.relayForced).toBe(true);
    expect((await readAll(w.player)).ok).toBe(true);
    expect(w.player.stats().map((s) => s.transport)).toEqual(['relay']);
    await wait(20);
    // the serving side dropped the old direct link (bye) and keeps one link for this player
    expect(w.serving.stats().map((s) => s.transport)).toEqual(['relay']);
    w.player.forceRelay(false);
    expect((await readAll(w.player)).ok).toBe(true);
    expect(w.player.stats().map((s) => s.transport)).toEqual(['direct']);
  });

  it('closes an idle link and tells the other side', async () => {
    const w = world({ idleMs: 50, songIdleMs: 50 });
    expect((await readAll(w.player)).ok).toBe(true);
    expect(w.player.stats()).toHaveLength(1);
    await wait(120);
    expect(w.player.stats()).toHaveLength(0);
    expect(w.hp.sent.some((p) => p.kind === 'bye' && p.reason === 'closed')).toBe(true);
    await wait(20);
    expect(w.serving.stats()).toHaveLength(0);
    // a new request opens a new link
    expect((await readAll(w.player)).ok).toBe(true);
    expect(w.state.tries).toBe(2);
  });

  it('a relay that the server stops (relay-failed) or a device that goes offline ends relayed links', async () => {
    const w = world({ direct: false });
    expect((await readAll(w.player)).ok).toBe(true);
    expect(w.player.stats()[0]!.transport).toBe('relay');
    w.hp.emit('relay-failed', { to: 'serving', reason: 'limit' });
    expect(w.player.stats()).toHaveLength(0);
    expect((await readAll(w.player)).ok).toBe(true);
    w.hp.emit('presence', { online: ['player'] });
    expect(w.player.stats()).toHaveLength(0);
  });

  it('a device removed from the account loses its open direct link on the serving side (hub devices event)', async () => {
    const w = world();
    expect((await readAll(w.player)).ok).toBe(true);
    expect(w.serving.stats()).toHaveLength(1);
    // the server dropped the player; the serving device learns it from the hub, the player never hears it
    w.removed.serving.add('player');
    w.hs.emit('devices', undefined);
    expect(w.serving.stats()).toHaveLength(0);
    await wait(20);
    expect(w.player.stats()).toHaveLength(0); // the transport closed under it
    // a new offer or relay-hello from it is refused
    await expect(w.player.open('serving')).rejects.toBeInstanceOf(LinkError);
    w.player.forceRelay(true);
    await expect(w.player.open('serving')).rejects.toBeInstanceOf(LinkError);
    expect(w.serving.stats()).toHaveLength(0);
  });

  it('the player side closes its link to a device that is not approved any more and does not open a new one', async () => {
    const w = world();
    expect((await readAll(w.player)).ok).toBe(true);
    w.removed.player.add('serving');
    w.player.peersChanged();
    expect(w.player.stats()).toHaveLength(0);
    await expect(w.player.open('serving')).rejects.toMatchObject({ code: 'not_allowed' });
    // approved again (the list came back): links work again
    w.removed.player.delete('serving');
    expect((await readAll(w.player)).ok).toBe(true);
  });

  it('a read in flight ends when its device is removed', async () => {
    const w = world();
    const link = await w.player.open('serving');
    const got = new Promise<string>((resolve) => {
      link.read({ song: 's1', start: 0, window: 16 * 1024 }, { head: () => undefined, data: () => undefined, end: () => resolve('end'), error: (code) => resolve(code) });
    });
    await wait(10);
    w.removed.serving.add('player');
    w.hs.emit('devices', undefined);
    expect(await got).toBe('link_lost');
  });

  it('sharing turned off closes serving links', async () => {
    const w = world();
    expect((await readAll(w.player)).ok).toBe(true);
    w.setSharing(false);
    w.serving.sharingChanged();
    await wait(20);
    expect(w.serving.stats()).toHaveLength(0);
    expect(w.player.stats()).toHaveLength(0);
    await expect(w.player.open('serving')).rejects.toMatchObject({ code: 'not_sharing' });
  });

  it('a device that shares only its models takes links for them; music asks are told it does not share', async () => {
    const w = world({ sharing: false, models: true });
    await expect(w.player.open('serving')).rejects.toMatchObject({ code: 'not_sharing' });
    const link = await w.player.open('serving', 'models');
    expect(link.hello).toMatchObject({ serves: false, models: true });
    const got = await new Promise<string>((resolve) => {
      let text = '';
      link.fetch({ provider: { kind: 'brain', id: 'b1' }, method: 'GET', path: 'models', headers: {} }, undefined, {
        resp: () => undefined,
        data: (b) => (text += new TextDecoder().decode(b)),
        end: () => resolve(text),
        error: (c) => resolve(`error ${c}`),
      });
    });
    expect(got).toBe('{"ok":true}');
    // the same link, music: refused without closing it
    await expect(w.player.open('serving')).rejects.toMatchObject({ code: 'not_sharing' });
    expect(link.closed).toBe(false);
    // music sharing comes on: the serving side says so on the open link
    w.setSharing(true);
    w.serving.sharingChanged();
    await wait(20);
    expect(await w.player.open('serving')).toBe(link);
    // both off: serving links close
    w.setSharing(false);
    w.setModels(false);
    w.serving.sharingChanged();
    await wait(20);
    expect(link.closed).toBe(true);
    await expect(w.player.open('serving', 'models')).rejects.toBeInstanceOf(LinkError);
  });
});

describe('LinkManager: direct and relay side by side', () => {
  it('a direct link that opens within the head start: no relay try at all', async () => {
    const w = world({ headStartMs: 40, openTimeoutMs: 2000 });
    expect((await readAll(w.player)).ok).toBe(true);
    await wait(80);
    expect(w.player.stats().map((s) => s.transport)).toEqual(['direct']);
    expect(sentOf(w.hp, 'relay-hello')).toHaveLength(0);
    expect(tries(w.player)).toEqual(linkSids(w.player));
    expect(tries(w.serving)).toEqual(linkSids(w.serving));
  });

  it('a slow direct try: the relay starts after the head start and wins; the direct try ends on both sides', async () => {
    const w = world({ direct: false, openTimeoutMs: 2000, headStartMs: 30 });
    const t0 = Date.now();
    const link = await w.player.open('serving');
    // long before the direct try would have given up
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(link.kind).toBe('relay');
    const [offer] = sentOf(w.hp, 'offer');
    const [hello] = sentOf(w.hp, 'relay-hello');
    // the relay-hello names the direct try still running, so the serving device does not drop it
    expect(hello!.alongside).toBe(offer!.sid);
    // the losing direct try was called off with a bye
    expect(sentOf(w.hp, 'bye').some((b) => b.sid === offer!.sid && b.reason === 'failed')).toBe(true);
    await wait(30);
    expect(tries(w.player)).toEqual([hello!.sid]);
    expect(linkSids(w.player)).toEqual([hello!.sid]);
    expect(tries(w.serving)).toEqual([hello!.sid]);
    expect(w.serving.stats().map((s) => s.transport)).toEqual(['relay']);
    expect((await readAll(w.player)).ok).toBe(true);
  });

  it('a direct link that opens while the relay try is under way wins; the relay try ends on both sides', async () => {
    const w = world({ directDelayMs: 80, openTimeoutMs: 2000, headStartMs: 10 });
    // the serving device's relay-ack takes long
    const signal = w.hs.signal.bind(w.hs);
    w.hs.signal = async (to, p) => {
      if (p.kind === 'relay-ack') await wait(300);
      return signal(to, p);
    };
    const link = await w.player.open('serving');
    expect(link.kind).toBe('direct');
    const [offer] = sentOf(w.hp, 'offer');
    const [hello] = sentOf(w.hp, 'relay-hello');
    expect(hello!.alongside).toBe(offer!.sid);
    await wait(20);
    expect(sentOf(w.hp, 'bye').some((b) => b.sid === hello!.sid && b.reason === 'failed')).toBe(true);
    expect(tries(w.player)).toEqual([offer!.sid]);
    expect(w.serving.stats().map((s) => s.transport)).toEqual(['direct']);
    expect(tries(w.serving)).toEqual([offer!.sid]);
    // the late ack finds no try and changes nothing
    await wait(350);
    expect(w.player.stats().map((s) => s.transport)).toEqual(['direct']);
    expect(tries(w.player)).toEqual([offer!.sid]);
    expect((await readAll(w.player)).ok).toBe(true);
  });

  it('a direct try that fails at once goes to the relay without waiting for the head start', async () => {
    const w = world({ servingDirect: false, openTimeoutMs: 5000, headStartMs: 5000 });
    const t0 = Date.now();
    const link = await w.player.open('serving');
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(link.kind).toBe('relay');
    const [hello] = sentOf(w.hp, 'relay-hello');
    expect(hello!.alongside).toBeUndefined();
    await wait(20);
    expect(tries(w.player)).toEqual([hello!.sid]);
    expect(tries(w.serving)).toEqual([hello!.sid]);
  });

  it('both fail: the relay says more than an unreachable direct try, and nothing is left open', async () => {
    const w = world({ direct: false, openTimeoutMs: 150, headStartMs: 10 });
    // the server's relay limit is used up: no relay frame gets through either way
    w.hp.relayFail = w.hs.relayFail = 'limit';
    await expect(w.player.open('serving')).rejects.toMatchObject({ code: 'relay_limit' });
    await wait(20);
    expect(tries(w.player)).toEqual([]);
    expect(w.player.stats()).toEqual([]);
    expect(w.player.hasLink('serving')).toBe(false);
  });

  it('stopped during the race: the open fails, no relay try starts later and no try is left', async () => {
    const w = world({ direct: false, openTimeoutMs: 2000, headStartMs: 50 });
    const opening = w.player.open('serving');
    await wait(10);
    w.player.stop();
    await expect(opening).rejects.toBeInstanceOf(LinkError);
    await wait(100);
    expect(sentOf(w.hp, 'relay-hello')).toHaveLength(0);
    expect(tries(w.player)).toEqual([]);
  });
});

describe('LinkManager: links that carry songs stay open', () => {
  it('stays open between songs past the idle time, on both sides, then closes', async () => {
    const w = world({ idleMs: 50, songIdleMs: 300 });
    expect((await readAll(w.player)).ok).toBe(true);
    await wait(150);
    expect(w.player.stats()).toHaveLength(1);
    expect(w.serving.stats()).toHaveLength(1);
    // the next song uses the same link
    expect((await readAll(w.player)).ok).toBe(true);
    expect(w.state.tries).toBe(1);
    await wait(400);
    expect(w.player.stats()).toHaveLength(0);
    await wait(20);
    expect(w.serving.stats()).toHaveLength(0);
  });

  it('a link for models only closes after the plain idle time', async () => {
    const w = world({ sharing: false, models: true, idleMs: 50, songIdleMs: 300 });
    const link = await w.player.open('serving', 'models');
    await new Promise<void>((resolve) =>
      link.fetch({ provider: { kind: 'brain', id: 'b1' }, method: 'GET', path: 'models', headers: {} }, undefined, {
        resp: () => undefined,
        data: () => undefined,
        end: () => resolve(),
        error: () => resolve(),
      }),
    );
    await wait(120);
    expect(link.closed).toBe(true);
    expect(link.closeReason).toBe('idle');
  });

  it('ensure() checks a link given up on (a cancelled song): a silent one is replaced by a new link, a live one kept', async () => {
    const w = world({ checkMs: 60 });
    expect(await readAll(w.player)).toEqual({ ok: true, bytes: song.length });
    const first = await w.player.open('serving');
    // a song given up on a live link: the check answers, the same link goes on
    first.read({ song: 's1', start: 0 }, { head: () => undefined, data: () => undefined, end: () => undefined, error: () => undefined }).cancel();
    expect(await w.player.ensure('serving')).toBe(first);
    // the serving end goes silent (a data channel that stopped carrying anything), then a song is given up on it
    (first.transport as MemoryTransport).peer!.onmessage = () => undefined;
    first.read({ song: 's1', start: 0 }, { head: () => undefined, data: () => undefined, end: () => undefined, error: () => undefined }).cancel();
    const t0 = Date.now();
    const next = await w.player.ensure('serving');
    expect(Date.now() - t0).toBeLessThan(500);
    expect(next).not.toBe(first);
    expect(first.closeReason).toBe('no-answer');
    expect(await readAll(w.player)).toEqual({ ok: true, bytes: song.length });
  });
});
