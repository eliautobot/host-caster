// Pins the contract's crypto formats (.work/device-share.md, "Crypto"): each one is checked against an independent
// implementation with node:crypto, so a change in the layout fails here.
import { createDecipheriv, createECDH, createHmac, hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CROCKFORD, formatPairCode, parseRecoveryText, recoveryText, recoveryTextProblem } from './codes';
import {
  b64u,
  ephemeralPair,
  fromB64u,
  keyIdOf,
  keyRing,
  newAmk,
  newDeviceKeyPair,
  newRecoverySecret,
  NonceCache,
  openCatalog,
  openRecovery,
  openRelayFrame,
  openSignalChecked,
  openSignalWith,
  parseWrappedKey,
  rebindProof,
  relayIv,
  relaySessionKey,
  sealCatalog,
  sealRecovery,
  sealRelayFrame,
  sealSignal,
  unwrapAmk,
  wrapAmk,
  wrapAmkPaired,
} from './crypto';
import type { Catalog, SignalPayload } from './types';

const fixedAmk = () => Uint8Array.from({ length: 32 }, (_, i) => i);
const buf = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength);

/** node:crypto AES-256-GCM open of iv || ct+tag */
function nodeOpen(key: Uint8Array, sealed: Uint8Array, aad: string): Buffer {
  const iv = sealed.subarray(0, 12);
  const tag = sealed.subarray(sealed.length - 16);
  const ct = sealed.subarray(12, sealed.length - 16);
  const d = createDecipheriv('aes-256-gcm', buf(key), buf(iv));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(buf(tag));
  return Buffer.concat([d.update(buf(ct)), d.final()]);
}

const hkdf = (ikm: Uint8Array, salt: Uint8Array | string, info: string) =>
  new Uint8Array(hkdfSync('sha256', buf(ikm), typeof salt === 'string' ? Buffer.from(salt) : buf(salt), Buffer.from(info), 32));

describe('base64url', () => {
  it('round-trips without padding, also large buffers', () => {
    for (const n of [0, 1, 2, 3, 4, 31, 32, 33, 100_000]) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255);
      const text = b64u(bytes);
      expect(text).not.toMatch(/[=+/]/);
      expect(text).toBe(Buffer.from(bytes).toString('base64url'));
      expect([...fromB64u(text)]).toEqual([...bytes]);
    }
  });

  it('refuses what is not base64url', () => {
    expect(() => fromB64u('ab+c')).toThrow();
    expect(() => fromB64u('a')).toThrow();
  });
});

describe('account music key', () => {
  it('keyId = b64(HMAC-SHA-256(AMK, "hc-key-id"))[0..22]', async () => {
    const amk = fixedAmk();
    const expected = createHmac('sha256', buf(amk)).update('hc-key-id').digest('base64url').slice(0, 22);
    expect(await keyIdOf(amk)).toBe(expected);
    expect(expected).toHaveLength(22);
  });

  it('K(purpose) = HKDF(AMK, 32 zero bytes, "hc-" + purpose); sealed = iv || ct+tag', async () => {
    const amk = fixedAmk();
    const ring = await keyRing(amk);
    const catalog: Catalog = { v: 1, device: 'dev-1', at: 1, songs: [] };
    const sealed = fromB64u(await sealCatalog(ring.catalog, 'dev-1', 7, catalog, { gzip: false }));
    const plain = nodeOpen(hkdf(amk, new Uint8Array(32), 'hc-catalog'), sealed, 'hc-catalog|dev-1|7');
    expect(JSON.parse(plain.toString())).toEqual(catalog);
    // the signal key is another key
    expect(() => nodeOpen(hkdf(amk, new Uint8Array(32), 'hc-signal'), sealed, 'hc-catalog|dev-1|7')).toThrow();
  });

  it('keyRing refuses a key that is not the named one', async () => {
    await expect(keyRing(fixedAmk(), 'not-this-key-id-000000')).rejects.toThrow();
    expect((await keyRing(fixedAmk())).keyId).toBe(await keyIdOf(fixedAmk()));
  });
});

describe('wrapping the AMK for a device', () => {
  it('round-trips and matches the contract layout', async () => {
    const amk = newAmk();
    const keyId = await keyIdOf(amk);
    const device = await newDeviceKeyPair();
    expect(fromB64u(device.publicKey)).toHaveLength(65);
    const wrapped = await wrapAmk(amk, keyId, 'device-a', device.publicKey);
    const parsed = JSON.parse(wrapped) as { v: number; epk: string; box: string };
    expect(parsed.v).toBe(1);
    expect(fromB64u(parsed.epk)).toHaveLength(65);
    expect([...(await unwrapAmk(wrapped, 'device-a', device.privateJwk, keyId))]).toEqual([...amk]);

    // independent: ECDH with node, HKDF(shared, salt deviceId, 'hc-wrap'), aad 'hc-wrap|<deviceId>|<keyId>'
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(device.privateJwk.d!, 'base64url'));
    const shared = ecdh.computeSecret(Buffer.from(parsed.epk, 'base64url'));
    const k = hkdf(shared, 'device-a', 'hc-wrap');
    expect([...nodeOpen(k, fromB64u(parsed.box), `hc-wrap|device-a|${keyId}`)]).toEqual([...amk]);
  });

  it('fails with another device key, another device id or another key id', async () => {
    const amk = newAmk();
    const keyId = await keyIdOf(amk);
    const device = await newDeviceKeyPair();
    const other = await newDeviceKeyPair();
    const wrapped = await wrapAmk(amk, keyId, 'device-a', device.publicKey);
    await expect(unwrapAmk(wrapped, 'device-a', other.privateJwk, keyId)).rejects.toThrow();
    await expect(unwrapAmk(wrapped, 'device-b', device.privateJwk, keyId)).rejects.toThrow();
    await expect(unwrapAmk(wrapped, 'device-a', device.privateJwk, await keyIdOf(newAmk()))).rejects.toThrow();
    await expect(unwrapAmk('{"v":2}', 'device-a', device.privateJwk, keyId)).rejects.toThrow();
  });
});

describe('recovery key', () => {
  it('text is 24 Crockford base32 characters in 6 groups of 4 and round-trips', () => {
    for (let i = 0; i < 50; i++) {
      const secret = newRecoverySecret();
      const text = recoveryText(secret);
      expect(text).toMatch(new RegExp(`^([${CROCKFORD}]{4}-){5}[${CROCKFORD}]{4}$`));
      expect([...parseRecoveryText(text)]).toEqual([...secret]);
    }
  });

  it('accepts lowercase, spaces, dashes, O for 0 and I/L for 1', () => {
    const secret = Uint8Array.from({ length: 15 }, (_, i) => i * 17);
    const text = recoveryText(secret);
    const typed = text.toLowerCase().replace(/0/g, 'o').replace(/1/g, 'l').replace(/-/g, ' - ');
    expect([...parseRecoveryText(`  ${typed} `)]).toEqual([...secret]);
    expect([...parseRecoveryText(text.replace(/1/g, 'I').replace(/-/g, ''))]).toEqual([...secret]);
  });

  it('pins the encoding (bytes 0..14)', () => {
    // 120 bits of 0x00 0x01 ... 0x0e, 5 bits at a time, Crockford alphabet
    let bits = '';
    for (let i = 0; i < 15; i++) bits += i.toString(2).padStart(8, '0');
    const expected = bits.match(/.{5}/g)!.map((b) => CROCKFORD[parseInt(b, 2)]).join('');
    expect(recoveryText(Uint8Array.from({ length: 15 }, (_, i) => i)).replace(/-/g, '')).toBe(expected);
  });

  it('says what is wrong with a typed key', () => {
    expect(recoveryTextProblem('')).toBeTruthy();
    expect(recoveryTextProblem('ABCD-EFGH')).toMatch(/8 of the 24/);
    expect(recoveryTextProblem('UUUU-UUUU-UUUU-UUUU-UUUU-UUUU')).toMatch(/"U"/);
    expect(() => parseRecoveryText('ABCD')).toThrow();
  });

  it('opens the recovery blob only with the right recovery key', async () => {
    const amk = newAmk();
    const keyId = await keyIdOf(amk);
    const secret = newRecoverySecret();
    const recovery = await sealRecovery(amk, keyId, secret);
    expect([...(await openRecovery(recovery, keyId, parseRecoveryText(recoveryText(secret))))]).toEqual([...amk]);
    await expect(openRecovery(recovery, keyId, newRecoverySecret())).rejects.toThrow(/recovery key/);
    await expect(openRecovery(recovery, await keyIdOf(newAmk()), secret)).rejects.toThrow();
    // independent: HKDF(secret, 'hc-recovery-salt', 'hc-recovery'), aad 'hc-recovery|<keyId>'
    const rk = hkdf(secret, 'hc-recovery-salt', 'hc-recovery');
    expect([...nodeOpen(rk, fromB64u(recovery), `hc-recovery|${keyId}`)]).toEqual([...amk]);
  });
});

describe('catalog seal', () => {
  const catalog: Catalog = {
    v: 1,
    device: 'dev-9',
    at: 1700000000000,
    songs: [{ id: 's1', t: 'Late Train', a: 'Ada', al: 'Blue', ms: 1000, s: 10, m: 'audio/mpeg', f: 'a.mp3', add: 1 }],
  };

  it('round-trips gzip and plain, and gzip is really gzip', async () => {
    const ring = await keyRing(newAmk());
    for (const gzip of [true, false]) {
      const sealed = await sealCatalog(ring.catalog, 'dev-9', 5, catalog, { gzip });
      expect(await openCatalog(ring.catalog, 'dev-9', 5, sealed)).toEqual(catalog);
    }
    const plain = nodeOpen(hkdf(ring.amk, new Uint8Array(32), 'hc-catalog'), fromB64u(await sealCatalog(ring.catalog, 'dev-9', 5, catalog, { gzip: true })), 'hc-catalog|dev-9|5');
    expect([plain[0], plain[1]]).toEqual([0x1f, 0x8b]);
  });

  it('fails when the aad (device or rev) or the key differs', async () => {
    const ring = await keyRing(newAmk());
    const sealed = await sealCatalog(ring.catalog, 'dev-9', 5, catalog);
    await expect(openCatalog(ring.catalog, 'dev-9', 6, sealed)).rejects.toThrow();
    await expect(openCatalog(ring.catalog, 'dev-8', 5, sealed)).rejects.toThrow();
    await expect(openCatalog((await keyRing(newAmk())).catalog, 'dev-9', 5, sealed)).rejects.toThrow();
    await expect(openCatalog(ring.signal, 'dev-9', 5, sealed)).rejects.toThrow();
  });
});

describe('signal seal', () => {
  const payload: SignalPayload = { kind: 'offer', sid: 'sid-1', sdp: 'v=0' };

  it('opens once, for the right pair, inside the 120 s window', async () => {
    const ring = await keyRing(newAmk());
    const now = 1_800_000_000_000;
    const nonces = new NonceCache();
    const data = await sealSignal(ring.signal, 'a', 'b', payload, now);
    expect(await openSignalWith(ring.signal, 'b', 'a', data, new NonceCache(), now)).toBeUndefined();
    expect(await openSignalWith(ring.signal, 'a', 'b', data, nonces, now + 1000)).toEqual(payload);
    // the same signal again (replayed nonce)
    expect(await openSignalWith(ring.signal, 'a', 'b', data, nonces, now + 2000)).toBeUndefined();
    // aad 'hc-signal|a|b', the JSON carries ts and nonce
    const body = JSON.parse(nodeOpen(hkdf(ring.amk, new Uint8Array(32), 'hc-signal'), fromB64u(data), 'hc-signal|a|b').toString()) as Record<string, unknown>;
    expect(body).toMatchObject({ ...payload, ts: now });
    expect(typeof body.nonce).toBe('string');
  });

  it('drops stale and future signals and other keys', async () => {
    const ring = await keyRing(newAmk());
    const now = 1_800_000_000_000;
    const data = await sealSignal(ring.signal, 'a', 'b', payload, now);
    expect(await openSignalWith(ring.signal, 'a', 'b', data, new NonceCache(), now + 120_001)).toBeUndefined();
    expect(await openSignalWith(ring.signal, 'a', 'b', data, new NonceCache(), now - 120_001)).toBeUndefined();
    expect(await openSignalWith(ring.signal, 'a', 'b', data, new NonceCache(), now + 119_000)).toEqual(payload);
    expect(await openSignalWith((await keyRing(newAmk())).signal, 'a', 'b', data, new NonceCache(), now)).toBeUndefined();
    expect(await openSignalWith(ring.signal, 'a', 'b', 'not-sealed', new NonceCache(), now)).toBeUndefined();
  });

  it('forgets old nonces and stays bounded', () => {
    const cache = new NonceCache(1000, 10);
    expect(cache.add('n1', 0)).toBe(true);
    expect(cache.add('n1', 10)).toBe(false);
    cache.prune(2000);
    expect(cache.add('n1', 2000)).toBe(true);
    for (let i = 0; i < 30; i++) cache.add(`x${i}`, 2000);
    expect(cache.size).toBeLessThanOrEqual(10);
  });
});

describe('pairing code text', () => {
  it('is 6 digits in two groups', () => {
    expect(formatPairCode(482913)).toBe('482 913');
    expect(formatPairCode(7)).toBe('000 007');
    expect(formatPairCode(1_000_000 + 5)).toBe('000 005');
  });
});

describe('approval wrap v2 (MAC from the pairing)', () => {
  it('adds by, pid and mac = HMAC(macKey, epk + "." + box); the box opens like v1', async () => {
    const amk = fixedAmk();
    const keyId = await keyIdOf(amk);
    const device = await newDeviceKeyPair();
    const macRaw = new Uint8Array(32).fill(7);
    const macKey = await crypto.subtle.importKey('raw', macRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const json = await wrapAmkPaired(amk, keyId, 'dev-1', device.publicKey, { by: 'dev-a', pid: 'p'.repeat(22), macKey });
    const w = parseWrappedKey(json);
    expect(w).toMatchObject({ v: 2, by: 'dev-a', pid: 'p'.repeat(22) });
    expect(w.mac).toBe(createHmac('sha256', buf(macRaw)).update(`${w.epk}.${w.box}`).digest('base64url'));
    expect([...(await unwrapAmk(json, 'dev-1', device.privateJwk, keyId))]).toEqual([...amk]);
    expect(() => parseWrappedKey(JSON.stringify({ v: 2, epk: w.epk, box: w.box }))).toThrow(/format/);
    expect(() => parseWrappedKey(JSON.stringify({ v: 3, epk: w.epk, box: w.box }))).toThrow(/format/);
  });
});

describe('rebind proof', () => {
  it('= b64(HMAC(HKDF(ECDH(device, serverKey), salt te(challenge id), info "hc-rebind"), te(deviceId)))', async () => {
    const device = await newDeviceKeyPair();
    const server = createECDH('prime256v1');
    server.generateKeys();
    const serverKey = server.getPublicKey().toString('base64url');
    const challenge = 'AbCdEfGhIjKlMnOpQrStUv';
    const mac = await rebindProof(device.privateJwk, serverKey, challenge, 'dev-1');
    const shared = server.computeSecret(Buffer.from(device.publicKey, 'base64url'));
    const k = hkdf(new Uint8Array(shared), challenge, 'hc-rebind');
    expect(mac).toBe(createHmac('sha256', buf(k)).update('dev-1').digest('base64url'));
    expect(await rebindProof(device.privateJwk, serverKey, challenge, 'dev-2')).not.toBe(mac);
    expect(await rebindProof((await newDeviceKeyPair()).privateJwk, serverKey, challenge, 'dev-1')).not.toBe(mac);
  });
});

describe('signal failures', () => {
  it('say why: another key, the time window (with the skew), a replay', async () => {
    const ring = await keyRing(newAmk());
    const other = await keyRing(newAmk());
    const p: SignalPayload = { kind: 'bye', sid: 's', reason: 'closed' };
    const now = 1_700_000_000_000;
    const sealed = await sealSignal(ring.signal, 'a', 'b', p, now);
    expect(await openSignalChecked(other.signal, 'a', 'b', sealed, new NonceCache(), now)).toEqual({ fail: 'seal' });
    expect(await openSignalChecked(ring.signal, 'a', 'b', sealed, new NonceCache(), now - 5 * 60_000)).toEqual({ fail: 'time', skewMs: 5 * 60_000 });
    const nonces = new NonceCache();
    expect(await openSignalChecked(ring.signal, 'a', 'b', sealed, nonces, now)).toEqual({ payload: p });
    expect(await openSignalChecked(ring.signal, 'a', 'b', sealed, nonces, now)).toEqual({ fail: 'replay' });
  });
});

describe('relay session', () => {
  it('both sides derive the same key; frames need the right direction and counter', async () => {
    const a = await ephemeralPair();
    const b = await ephemeralPair();
    const ka = await relaySessionKey(a.privateKey, b.epk, 'sid-7');
    const kb = await relaySessionKey(b.privateKey, a.epk, 'sid-7');
    const frame = await sealRelayFrame(ka, 1, 0, new TextEncoder().encode('hello'));
    expect(new TextDecoder().decode(await openRelayFrame(kb, 1, 0, frame))).toBe('hello');
    await expect(openRelayFrame(kb, 1, 1, frame)).rejects.toThrow();
    await expect(openRelayFrame(kb, 2, 0, frame)).rejects.toThrow();
    await expect(openRelayFrame(await relaySessionKey(b.privateKey, a.epk, 'sid-8'), 1, 0, frame)).rejects.toThrow();
    expect([...relayIv(2, 2 ** 32 + 5)]).toEqual([0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, 5]);
  });
});
