// Your devices: proof that a device still holds its private key before its row moves to another session (rebind).
// POST /api/devices/challenge gives an ephemeral P-256 server key (2 minutes, one use, bound to the session); the
// device answers with mac = HMAC-SHA-256(HKDF(ECDH(sk_device, serverKey), salt = te(challenge id), info =
// te('hc-rebind')), te(deviceId)). Only the holder of the device's private key can make it: a copied session token or
// a public key read from the device list is not enough to take a device's row (and its wrapped key) to a new session.
import { createECDH, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export const CHALLENGE_TTL_MS = 2 * 60_000;
/** open challenges per session (a client asks one per rebind; more is a loop) */
const PER_SESSION = 5;
const MAX_OPEN = 10_000;
const INFO = Buffer.from('hc-rebind');

/** base64url, or standard base64 with or without padding, to bytes; undefined when it is neither */
function bytesOf(value) {
  if (typeof value !== 'string' || !value || value.length > 128) return undefined;
  if (/^[A-Za-z0-9_-]+$/.test(value)) return Buffer.from(value, 'base64url');
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return Buffer.from(value, 'base64');
  return undefined;
}

/** The mac a device makes (also what tests and the app compute): base64url. */
export function rebindMac({ sharedSecret, challengeId, deviceId }) {
  const k = Buffer.from(hkdfSync('sha256', sharedSecret, Buffer.from(challengeId), INFO, 32));
  return createHmac('sha256', k).update(Buffer.from(deviceId)).digest('base64url');
}

export function createChallenges({ now = () => Date.now() } = {}) {
  /** challenge id -> { userId, sessionId, ecdh, expires } */
  const open = new Map();

  function sweep(t) {
    for (const [id, c] of open) if (c.expires <= t) open.delete(id);
  }

  return {
    /** A new challenge for this session: { id, serverKey, expiresAt }. */
    issue({ userId, sessionId }) {
      const t = now();
      sweep(t);
      const mine = [...open].filter(([, c]) => c.sessionId === sessionId);
      if (mine.length >= PER_SESSION) open.delete(mine[0][0]);
      if (open.size >= MAX_OPEN) open.delete(open.keys().next().value);
      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      const id = randomBytes(16).toString('base64url');
      const expires = t + CHALLENGE_TTL_MS;
      open.set(id, { userId, sessionId, ecdh, expires });
      return { id, serverKey: ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url'), expiresAt: expires };
    },

    /**
     * Checks a rebind proof for `deviceId` with the device's public key (raw P-256, base64url). The challenge is used
     * up by any attempt. Returns undefined when the proof holds, else the reason: 'missing' | 'unknown' (never issued,
     * used, or another session's) | 'expired' | 'bad_mac'.
     */
    check(proof, { userId, sessionId, deviceId, publicKey }) {
      if (!proof || typeof proof !== 'object' || typeof proof.challenge !== 'string' || typeof proof.mac !== 'string') return 'missing';
      const c = open.get(proof.challenge);
      if (!c) return 'unknown';
      open.delete(proof.challenge);
      if (c.userId !== userId || c.sessionId !== sessionId) return 'unknown';
      if (c.expires <= now()) return 'expired';
      const mac = bytesOf(proof.mac);
      if (!mac || mac.length !== 32) return 'bad_mac';
      let shared;
      try {
        shared = c.ecdh.computeSecret(Buffer.from(publicKey, 'base64url'));
      } catch {
        return 'bad_mac';
      }
      const want = Buffer.from(rebindMac({ sharedSecret: shared, challengeId: proof.challenge, deviceId }), 'base64url');
      return timingSafeEqual(mac, want) ? undefined : 'bad_mac';
    },

    get size() {
      return open.size;
    },
  };
}
