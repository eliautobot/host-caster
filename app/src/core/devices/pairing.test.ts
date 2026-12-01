// Pairing (fix-round.md section 1): the exchange between an approving device A and a new device N, pinned against
// node:crypto, then run whole through a middle that forwards every message and may change, drop or replay it.
import { createHash, createHmac, hkdfSync, createECDH } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { keyIdOf, newAmk, newDeviceKeyPair, parseWrappedKey, unwrapAmk, wrapAmkPaired, type DeviceKeyPair } from './crypto';
import { pairCode, pairCommit, pairedWrapChecks, pairMacKey, Pairings, parsePairMessage, PAIR_RECORD_TTL_MS, PAIR_TIMEOUT_MS, type PairRecord } from './pairing';

const G = '046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5';
const G2 = '047cf27b188d034f7e8a52380304b51ac3c08969e277f21b35a60b48fc4766997807775510db8ed040293d9ac69f7430dbba7dade63ce982299e04b79d227873d1';
const hexB64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64url');
const fill = (n: number, v: number) => Buffer.alloc(n, v).toString('base64url');

describe('pairing crypto', () => {
  it('pins a test vector: commit and 6-digit code', async () => {
    const pid = fill(16, 1);
    const ra = fill(32, 2);
    const rn = fill(32, 3);
    const pa = hexB64(G);
    const pn = hexB64(G2);
    expect(pid).toBe('AQEBAQEBAQEBAQEBAQEBAQ');
    expect(await pairCommit(pid, pa, pn, ra)).toBe('mB3Um9A4izySs4DyCgD5j_lyETJOvLNkS97ZL_pCA10');
    expect(await pairCode(pid, pa, pn, ra, rn)).toBe('453 334');
    // and the same from node:crypto
    const h = createHash('sha256')
      .update('hc-pair-code')
      .update(Buffer.from(pid, 'base64url'))
      .update(Buffer.from(G, 'hex'))
      .update(Buffer.from(G2, 'hex'))
      .update(Buffer.from(ra, 'base64url'))
      .update(Buffer.from(rn, 'base64url'))
      .digest();
    expect(String(h.readUInt32BE(0) % 1e6).padStart(6, '0')).toBe('453334');
    // swapping the two keys gives another code
    expect(await pairCode(pid, pn, pa, ra, rn)).not.toBe('453 334');
  });

  it('MAC key = HKDF(ECDH(A, N), salt pid bytes, info "hc-pair-mac" || SHA-256(r_A || r_N)); both sides agree', async () => {
    const a = await newDeviceKeyPair();
    const n = await newDeviceKeyPair();
    const pid = fill(16, 9);
    const ra = fill(32, 4);
    const rn = fill(32, 5);
    const ka = await pairMacKey(a.privateJwk, n.publicKey, pid, ra, rn);
    const kn = await pairMacKey(n.privateJwk, a.publicKey, pid, ra, rn);
    const msg = new TextEncoder().encode('epk.box');
    const sa = Buffer.from(await crypto.subtle.sign('HMAC', ka, msg)).toString('base64url');
    expect(Buffer.from(await crypto.subtle.sign('HMAC', kn, msg)).toString('base64url')).toBe(sa);
    // independent: node ECDH from N's private scalar
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(n.privateJwk.d!, 'base64url'));
    const shared = ecdh.computeSecret(Buffer.from(a.publicKey, 'base64url'));
    const info = Buffer.concat([Buffer.from('hc-pair-mac'), createHash('sha256').update(Buffer.from(ra, 'base64url')).update(Buffer.from(rn, 'base64url')).digest()]);
    const k = Buffer.from(hkdfSync('sha256', shared, Buffer.from(pid, 'base64url'), info, 32));
    expect(createHmac('sha256', k).update('epk.box').digest('base64url')).toBe(sa);
  });

  it('reads only well-formed messages', () => {
    const pid = fill(16, 1);
    const key = hexB64(G);
    expect(parsePairMessage(JSON.stringify({ k: 'commit', pid, pa: key, pn: key, c: fill(32, 1) }))).toMatchObject({ k: 'commit' });
    expect(parsePairMessage(JSON.stringify({ k: 'commit', pid, pa: 'short', pn: key, c: fill(32, 1) }))).toBeUndefined();
    expect(parsePairMessage(JSON.stringify({ k: 'nonce', pid: 'x', rn: fill(32, 1) }))).toBeUndefined();
    expect(parsePairMessage(JSON.stringify({ k: 'reveal', pid, ra: fill(16, 1) }))).toBeUndefined();
    expect(parsePairMessage(JSON.stringify({ k: 'abort', pid, reason: 'what' }))).toEqual({ k: 'abort', pid, reason: 'failed' });
    expect(parsePairMessage('not json')).toBeUndefined();
    expect(parsePairMessage('x'.repeat(5000))).toBeUndefined();
  });
});

// ---- the exchange, through a middle ---------------------------------------------------------------------------------

type Msg = { from: string; to: string; data: string };

interface Side {
  id: string;
  keys: DeviceKeyPair;
  p: Pairings;
  sent: Msg[];
  changes: number;
}

/** Devices that talk through `net`; `tap` sees each message and returns what to deliver (null: drop). */
function network() {
  const sides = new Map<string, Side>();
  const net = {
    tap: undefined as ((m: Msg) => Msg | null) | undefined,
    log: [] as Msg[],
    deliver(m: Msg) {
      const out = net.tap ? net.tap(m) : m;
      if (!out) return;
      net.log.push(out);
      const to = sides.get(out.to);
      if (to) queueMicrotask(() => void to.p.onMessage(out.from, out.data));
    },
    async side(id: string, opts: { accepting?: boolean; keys?: DeviceKeyPair; timeoutMs?: number } = {}): Promise<Side> {
      const keys = opts.keys ?? (await newDeviceKeyPair());
      const s: Side = {
        id,
        keys,
        sent: [],
        changes: 0,
        p: new Pairings({
          send: (to, data) => {
            const m = { from: id, to, data };
            s.sent.push(m);
            net.deliver(m);
            return true;
          },
          identity: () => keys,
          accepting: () => opts.accepting ?? false,
          onChange: () => s.changes++,
          timeoutMs: opts.timeoutMs,
        }),
      };
      sides.set(id, s);
      return s;
    },
  };
  return net;
}

/** lets every queued message and its async crypto run */
async function settle(rounds = 30) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
}

const kinds = (msgs: Msg[]) => msgs.map((m) => (JSON.parse(m.data) as { k: string }).k);

describe('pairing exchange', () => {
  it('both screens show the same code; the approval A makes checks on N and opens there', async () => {
    const net = network();
    const a = await net.side('dev-a');
    const n = await net.side('dev-n', { accepting: true });
    await a.p.start('dev-n', n.keys.publicKey);
    expect(a.p.outgoing['dev-n']).toMatchObject({ stage: 'connecting' });
    await settle();
    expect(kinds(net.log)).toEqual(['commit', 'nonce', 'reveal']);
    const codeA = a.p.outgoing['dev-n']!.code!;
    expect(codeA).toMatch(/^\d{3} \d{3}$/);
    expect(n.p.incoming).toEqual({ from: 'dev-a', stage: 'code', code: codeA });
    // A's approval: a v2 wrap with the pairing's MAC
    const ap = a.p.approval('dev-n')!;
    const amk = newAmk();
    const keyId = await keyIdOf(amk);
    const macKey = await pairMacKey(a.keys.privateJwk, ap.pn, ap.pid, ap.ra, ap.rn);
    const wrapped = await wrapAmkPaired(amk, keyId, 'dev-n', ap.pn, { by: 'dev-a', pid: ap.pid, macKey });
    const record = n.p.record(ap.pid)!;
    expect(record).toMatchObject({ from: 'dev-a', pa: a.keys.publicKey });
    expect(await pairedWrapChecks(parseWrappedKey(wrapped), record, n.keys.privateJwk)).toBe(true);
    expect([...(await unwrapAmk(wrapped, 'dev-n', n.keys.privateJwk, keyId))]).toEqual([...amk]);
  });

  it('a server that lists another key for N: N refuses the commit (key_mismatch), no code anywhere', async () => {
    const net = network();
    const a = await net.side('dev-a');
    const n = await net.side('dev-n', { accepting: true });
    const middle = await newDeviceKeyPair();
    await a.p.start('dev-n', middle.publicKey);
    await settle();
    expect(n.p.incoming).toBeUndefined();
    expect(n.p.problem).toEqual({ from: 'dev-a', reason: 'key_mismatch' });
    expect(a.p.outgoing['dev-n']).toMatchObject({ stage: 'failed', problem: 'key_mismatch' });
    expect(a.p.approval('dev-n')).toBeUndefined();
  });

  it('a middle that puts N\'s real key back in the commit: the commitment does not check (bad_commit)', async () => {
    const net = network();
    const a = await net.side('dev-a');
    const n = await net.side('dev-n', { accepting: true });
    const middle = await newDeviceKeyPair();
    net.tap = (m) => {
      const msg = JSON.parse(m.data) as Record<string, string>;
      if (msg.k === 'commit') return { ...m, data: JSON.stringify({ ...msg, pn: n.keys.publicKey }) };
      return m;
    };
    await a.p.start('dev-n', middle.publicKey);
    await settle();
    expect(n.p.incoming).toBeUndefined();
    expect(n.p.problem?.reason).toBe('bad_commit');
    expect(a.p.outgoing['dev-n']?.stage).toBe('failed');
    expect(n.p.records).toHaveLength(0);
  });

  it('a middle that swaps A\'s key in the commit: bad_commit', async () => {
    const net = network();
    const a = await net.side('dev-a');
    const n = await net.side('dev-n', { accepting: true });
    const middle = await newDeviceKeyPair();
    net.tap = (m) => {
      const msg = JSON.parse(m.data) as Record<string, string>;
      return msg.k === 'commit' ? { ...m, data: JSON.stringify({ ...msg, pa: middle.publicKey }) } : m;
    };
    await a.p.start('dev-n', n.keys.publicKey);
    await settle();
    expect(n.p.problem?.reason).toBe('bad_commit');
    expect(n.p.records).toHaveLength(0);
  });

  it('a middle that runs its own pairing with each side gets two different codes (one blind guess)', async () => {
    // N pairs with a fake "A" (the middle's key); A pairs with a fake "N" (another middle key)
    const net = network();
    const a = await net.side('dev-a');
    const n = await net.side('dev-n', { accepting: true });
    const fakeN = await net.side('fake-n', { accepting: true });
    const fakeA = await net.side('fake-a');
    // A's messages go to the fake N; the fake A's go to N (as if from A); answers come back the same way
    net.tap = (m) => {
      if (m.from === 'dev-a') return { ...m, to: 'fake-n' };
      if (m.from === 'fake-n') return { ...m, to: 'dev-a', from: 'dev-n' };
      if (m.from === 'fake-a') return { ...m, from: 'dev-a', to: 'dev-n' };
      if (m.from === 'dev-n') return { ...m, to: 'fake-a', from: 'dev-n' };
      return m;
    };
    await a.p.start('dev-n', fakeN.keys.publicKey);
    await fakeA.p.start('dev-n', n.keys.publicKey);
    await settle(60);
    const codeA = a.p.outgoing['dev-n']?.code;
    const codeN = n.p.incoming?.code;
    expect(codeA).toMatch(/^\d{3} \d{3}$/);
    expect(codeN).toMatch(/^\d{3} \d{3}$/);
    // the middle had to commit before it saw the other side's random number: the codes do not match
    expect(codeA).not.toBe(codeN);
    // and what N would check an approval against is the middle's key, not A's
    expect(n.p.records[0]!.pa).toBe(fakeA.keys.publicKey);
  });

  it('a withheld reveal: A shows a code, N never does; N gives up (3 minutes) and an approval made anyway is refused', async () => {
    expect(PAIR_TIMEOUT_MS).toBe(3 * 60_000);
    const net = network();
    // A waits longer than N here, so N's give-up is what ends it
    const a = await net.side('dev-a', { timeoutMs: 5000 });
    const n = await net.side('dev-n', { accepting: true, timeoutMs: 300 });
    net.tap = (m) => ((JSON.parse(m.data) as { k: string }).k === 'reveal' ? null : m);
    await a.p.start('dev-n', n.keys.publicKey);
    await settle();
    expect(a.p.outgoing['dev-n']?.stage).toBe('code');
    expect(n.p.incoming).toMatchObject({ stage: 'checking' });
    expect(n.p.incoming?.code).toBeUndefined();
    // approved anyway: N has no record of this pairing, the MAC cannot be checked
    const ap = a.p.approval('dev-n')!;
    expect(n.p.record(ap.pid)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 350));
    await settle();
    expect(n.p.incoming).toBeUndefined();
    expect(n.p.problem?.reason).toBe('timeout');
    expect(kinds(n.sent).at(-1)).toBe('abort');
    // A hears it and stops showing its code
    expect(a.p.outgoing['dev-n']).toMatchObject({ stage: 'failed', problem: 'timeout' });
  });

  it('a replayed reveal (old pid, or the same one twice) and a nonce with a wrong pid change nothing', async () => {
    const net = network();
    const a = await net.side('dev-a');
    const n = await net.side('dev-n', { accepting: true });
    await a.p.start('dev-n', n.keys.publicKey);
    await settle();
    const first = net.log.find((m) => (JSON.parse(m.data) as { k: string }).k === 'reveal')!;
    const firstCode = n.p.incoming!.code;
    // A starts again (the person tapped Try again): a new pid; the middle withholds the new reveal and replays the old
    net.tap = (m) => ((JSON.parse(m.data) as { k: string }).k === 'reveal' ? first : m);
    a.p.cancel('dev-n');
    await settle();
    await a.p.start('dev-n', n.keys.publicKey);
    await settle();
    expect(n.p.incoming).toMatchObject({ stage: 'checking' });
    expect(n.p.incoming?.code).toBeUndefined();
    // the same reveal again inside its own pairing: ignored
    net.tap = undefined;
    await n.p.onMessage('dev-a', first.data);
    expect(n.p.incoming?.code).toBeUndefined();
    // a nonce for a pid A does not run: ignored
    const before = a.p.outgoing['dev-n'];
    await a.p.onMessage('dev-n', JSON.stringify({ k: 'nonce', pid: fill(16, 7), rn: fill(32, 7) }));
    expect(a.p.outgoing['dev-n']).toEqual(before);
    expect(firstCode).toMatch(/^\d{3} \d{3}$/);
  });

  it('one pairing at a time on N: a second approver hears busy; the first one starting again replaces its own', async () => {
    const net = network();
    const a = await net.side('dev-a');
    const b = await net.side('dev-b');
    const n = await net.side('dev-n', { accepting: true });
    await a.p.start('dev-n', n.keys.publicKey);
    await settle();
    await b.p.start('dev-n', n.keys.publicKey);
    await settle();
    expect(b.p.outgoing['dev-n']).toMatchObject({ stage: 'failed', problem: 'busy' });
    expect(n.p.incoming?.from).toBe('dev-a');
    await a.p.start('dev-n', n.keys.publicKey); // still running: nothing new
    a.p.cancel('dev-n');
    await settle();
    expect(n.p.incoming).toBeUndefined();
    // cancelled by the approver: not shown as a problem on N
    expect(n.p.problem).toBeUndefined();
    await b.p.start('dev-n', n.keys.publicKey);
    await settle();
    expect(n.p.incoming).toMatchObject({ from: 'dev-b', stage: 'code' });
  });

  it('a device that is not asking answers not_pending; the hub\'s refusals end A\'s pairing', async () => {
    const net = network();
    const a = await net.side('dev-a');
    const n = await net.side('dev-n', { accepting: false });
    await a.p.start('dev-n', n.keys.publicKey);
    await settle();
    expect(a.p.outgoing['dev-n']).toMatchObject({ stage: 'failed', problem: 'not_pending' });
    await a.p.start('dev-x', n.keys.publicKey);
    a.p.onFailed('dev-x', 'offline');
    expect(a.p.outgoing['dev-x']).toMatchObject({ stage: 'offline', problem: 'offline' });
  });

  it('the MAC check refuses another pid, another approver, a changed box and a wrap the server made', async () => {
    const net = network();
    const a = await net.side('dev-a');
    const n = await net.side('dev-n', { accepting: true });
    await a.p.start('dev-n', n.keys.publicKey);
    await settle();
    const ap = a.p.approval('dev-n')!;
    const record = n.p.record(ap.pid)!;
    const amk = newAmk();
    const keyId = await keyIdOf(amk);
    const macKey = await pairMacKey(a.keys.privateJwk, ap.pn, ap.pid, ap.ra, ap.rn);
    const good = parseWrappedKey(await wrapAmkPaired(amk, keyId, 'dev-n', ap.pn, { by: 'dev-a', pid: ap.pid, macKey }));
    expect(await pairedWrapChecks(good, record, n.keys.privateJwk)).toBe(true);
    expect(await pairedWrapChecks({ ...good, pid: fill(16, 3) }, record, n.keys.privateJwk)).toBe(false);
    expect(await pairedWrapChecks({ ...good, by: 'dev-x' }, record, n.keys.privateJwk)).toBe(false);
    expect(await pairedWrapChecks({ ...good, box: good.box.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }, record, n.keys.privateJwk)).toBe(false);
    expect(await pairedWrapChecks({ v: 1, epk: good.epk, box: good.box }, record, n.keys.privateJwk)).toBe(false);
    // the server knows N's public key and the pid, not A's private key: its MAC key is another one
    const server = await newDeviceKeyPair();
    const forged = parseWrappedKey(
      await wrapAmkPaired(newAmk(), keyId, 'dev-n', n.keys.publicKey, { by: 'dev-a', pid: ap.pid, macKey: await pairMacKey(server.privateJwk, n.keys.publicKey, ap.pid, ap.ra, ap.rn) }),
    );
    expect(await pairedWrapChecks(forged, record, n.keys.privateJwk)).toBe(false);
  });

  it('records are kept 15 minutes and survive a restart', async () => {
    const net = network();
    const n = await net.side('dev-n', { accepting: true });
    const now = Date.now();
    const rec: PairRecord = { pid: fill(16, 1), from: 'dev-a', pa: hexB64(G), ra: fill(32, 1), rn: fill(32, 2), at: now - 60_000 };
    const old: PairRecord = { ...rec, pid: fill(16, 2), at: now - PAIR_RECORD_TTL_MS - 1 };
    n.p.restoreRecords([rec, old]);
    expect(n.p.records.map((r) => r.pid)).toEqual([rec.pid]);
    n.p.forgetRecords();
    expect(n.p.records).toHaveLength(0);
  });
});
