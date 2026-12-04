import { describe, expect, it } from 'vitest';
import { ephemeralPair, relaySessionKey } from '../crypto';
import { RELAY_HEADER_BYTES, RelayTransport, newSid, relayTag, tagKey, type RelayHub } from './relay';
import { BUFFER_HIGH, MAX_CHUNK } from './protocol';
import { Link } from './session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * two devices on a fake hub: binary frames are delivered to the other side's transport (async, in order). `socket`:
 * the serving side's socket sends only `bytesPerTick` every `tickMs` and says what it still holds (bufferedAmount).
 */
async function relayPair(opts: { tamper?: (msg: Uint8Array, n: number) => Uint8Array | undefined; socket?: { bytesPerTick: number; tickMs: number; max: number } } = {}) {
  const sid = newSid();
  const a = await ephemeralPair();
  const b = await ephemeralPair();
  const tag = await relayTag(sid);
  const wire: { from: string; msg: Uint8Array }[] = [];
  let n = 0;
  let ta!: RelayTransport;
  let tb!: RelayTransport;
  const sock = opts.socket;
  const held: { to: string; msg: Uint8Array }[] = [];
  let heldBytes = 0;
  const drain = () => {
    let budget = sock!.bytesPerTick;
    while (held.length && budget > 0) {
      const { to, msg } = held.shift()!;
      heldBytes -= msg.length;
      budget -= msg.length;
      (to === 'B' ? tb : ta).receive(msg);
    }
    if (held.length) setTimeout(drain, sock!.tickMs);
  };
  const hub = (from: string): RelayHub => ({
    sendBinary(to, data) {
      wire.push({ from, msg: data.slice() });
      const msg = opts.tamper ? opts.tamper(data.slice(), n++) : data.slice();
      if (!msg) return true;
      if (sock && from === 'B') {
        held.push({ to, msg });
        heldBytes += msg.length;
        sock.max = Math.max(sock.max, heldBytes);
        if (held.length === 1) setTimeout(drain, sock.tickMs);
      } else setTimeout(() => (to === 'B' ? tb : ta).receive(msg), 0);
      return true;
    },
    get bufferedAmount() {
      return from === 'B' ? heldBytes : 0;
    },
  });
  // the player's key is still on its way when its transport is made (it waits for relay-ack)
  let giveKey!: (k: CryptoKey) => void;
  const playerKey = new Promise<CryptoKey>((r) => (giveKey = r));
  ta = new RelayTransport(hub('A'), 'B', sid, tag, playerKey, true);
  tb = new RelayTransport(hub('B'), 'A', sid, tag, relaySessionKey(b.privateKey, a.epk, sid), false);
  setTimeout(async () => giveKey(await relaySessionKey(a.privateKey, b.epk, sid)), 10);
  return { ta, tb, wire, sid, tag };
}

function collect(t: RelayTransport) {
  const got: number[][] = [];
  let reason: string | undefined;
  t.onmessage = (f) => got.push(Array.from(f));
  t.onclose = (r) => (reason = r);
  return { got, reason: () => reason };
}

describe('relay sessions', () => {
  it('round-trips frames both ways, in order, as ciphertext on the wire', async () => {
    const { ta, tb, wire } = await relayPair();
    const atB = collect(tb);
    const atA = collect(ta);
    for (let i = 0; i < 20; i++) ta.send(new Uint8Array([i, 1, 2, 3]));
    tb.send(new Uint8Array([42]));
    await wait(60);
    expect(atB.got).toEqual(Array.from({ length: 20 }, (_, i) => [i, 1, 2, 3]));
    expect(atA.got).toEqual([[42]]);
    // the server sees tag || counter || ciphertext, never the frame
    const first = wire.find((w) => w.from === 'A')!.msg;
    expect(first.length).toBe(RELAY_HEADER_BYTES + 4 + 16);
    expect(Array.from(first.subarray(8, 16))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(wire.filter((w) => w.from === 'A')[5]!.msg.subarray(8, 16))).toEqual([0, 0, 0, 0, 0, 0, 0, 5]);
    expect(atB.reason()).toBeUndefined();
  });

  it('tags tell sessions apart', async () => {
    const t1 = await relayTag('sid-one');
    const t2 = await relayTag('sid-two');
    expect(t1.length).toBe(8);
    expect(tagKey(t1)).not.toBe(tagKey(t2));
    expect(tagKey(await relayTag('sid-one'))).toBe(tagKey(t1));
  });

  it('closes on a replayed frame', async () => {
    let replay: Uint8Array | undefined;
    const { ta, tb } = await relayPair({
      tamper: (msg, n) => {
        if (n === 0) replay = msg.slice();
        return msg;
      },
    });
    const atB = collect(tb);
    ta.send(new Uint8Array([1]));
    ta.send(new Uint8Array([2]));
    await wait(40);
    expect(atB.got).toEqual([[1], [2]]);
    tb.receive(replay!);
    expect(tb.closed).toBe(true);
    expect(atB.reason()).toBe('relay-replay');
  });

  it('closes on a gap (a frame went missing)', async () => {
    const { ta, tb } = await relayPair({ tamper: (msg, n) => (n === 1 ? undefined : msg) });
    const atB = collect(tb);
    ta.send(new Uint8Array([1]));
    ta.send(new Uint8Array([2]));
    ta.send(new Uint8Array([3]));
    await wait(40);
    // nothing after the gap gets through (frame 1 may still have been opening when the session closed)
    expect(atB.got.filter((f) => f[0] !== 1)).toEqual([]);
    expect(atB.reason()).toBe('relay-gap');
  });

  it('closes on a changed frame or a counter that does not match its IV', async () => {
    const { ta, tb } = await relayPair({
      tamper: (msg, n) => {
        if (n === 1) msg[msg.length - 1]! ^= 1;
        return msg;
      },
    });
    const atB = collect(tb);
    ta.send(new Uint8Array([1]));
    ta.send(new Uint8Array([2]));
    await wait(40);
    expect(atB.got).toEqual([[1]]);
    expect(atB.reason()).toBe('relay-bad-frame');

    // a frame sealed for counter 0 but labelled 1 does not open
    const p = await relayPair({
      tamper: (msg, n) => {
        if (n === 1) msg[15] = 0; // counter 1 -> 0 ... replay
        return msg;
      },
    });
    const c = collect(p.tb);
    p.ta.send(new Uint8Array([7]));
    p.ta.send(new Uint8Array([8]));
    await wait(40);
    expect(c.reason()).toBe('relay-replay');
  });

  it('carries a whole link (HELLO, READ, DATA) end to end', async () => {
    const { ta, tb } = await relayPair();
    const bytes = new Uint8Array(200_000).map((_, i) => i % 251);
    const player = new Link({ me: 'A', peer: 'B', role: 'player', transport: ta, serves: false });
    const server = new Link({
      me: 'B',
      peer: 'A',
      role: 'server',
      transport: tb,
      serves: true,
      respond: (_r, out) => {
        void (async () => {
          out.head({ total: bytes.length, start: 0, end: bytes.length - 1, mime: 'audio/flac' });
          await out.write(bytes);
          out.end();
        })();
      },
    });
    await player.ready;
    const parts: Uint8Array[] = [];
    const done = new Promise<string>((resolve) => {
      const h = player.read(
        { song: 's1', start: 0, window: 50_000 },
        {
          head: () => undefined,
          data: (b) => {
            parts.push(b.slice());
            h.consumed(b.length);
          },
          end: () => resolve('end'),
          error: (code) => resolve(code),
        },
      );
    });
    expect(await done).toBe('end');
    const got = Buffer.concat(parts);
    expect(got.length).toBe(bytes.length);
    expect(Buffer.from(bytes).equals(got)).toBe(true);
    expect(player.stats().transport).toBe('relay');
    player.close();
    server.close();
  });

  it("a relay sender counts what the hub's socket still holds: a slow socket never piles up a song", async () => {
    const socket = { bytesPerTick: 64 * 1024, tickMs: 5, max: 0 };
    const { ta, tb } = await relayPair({ socket });
    const bytes = new Uint8Array(3_000_000).map((_, i) => i % 249);
    const player = new Link({ me: 'A', peer: 'B', role: 'player', transport: ta, serves: false });
    const server = new Link({
      me: 'B',
      peer: 'A',
      role: 'server',
      transport: tb,
      serves: true,
      respond: (_r, out) => {
        void (async () => {
          out.head({ total: bytes.length, start: 0, end: bytes.length - 1, mime: 'audio/flac' });
          await out.write(bytes);
          out.end();
        })();
      },
    });
    await player.ready;
    let got = 0;
    const done = new Promise<string>((resolve) => {
      const h = player.read(
        { song: 's1', start: 0, window: 3_000_000 },
        {
          head: () => undefined,
          data: (b) => {
            got += b.length;
            h.consumed(b.length);
          },
          end: () => resolve('end'),
          error: (code) => resolve(code),
        },
      );
    });
    expect(await done).toBe('end');
    expect(got).toBe(bytes.length);
    // the whole song had credit, yet the socket never held more than the send buffer allows (plus a frame or so)
    expect(socket.max).toBeLessThanOrEqual(BUFFER_HIGH + 2 * (MAX_CHUNK + 64));
    player.close();
    server.close();
  });
});
