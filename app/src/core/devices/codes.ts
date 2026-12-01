// Your devices: the codes people read. The pairing code (a new device and the approving one show the same 6 digits,
// made by pairing.ts from both devices' keys and both sides' random numbers) and the recovery key text (120 bits as
// Crockford base32, 6 groups of 4). Contract: .work/device-share.md, "Crypto".

/** 6 digits shown as two groups: '482 913' */
export function formatPairCode(n: number): string {
  const digits = String(Math.floor(Math.abs(n)) % 1e6).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

// ---- recovery key text ----------------------------------------------------------------------------------------------

export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RECOVERY_BYTES = 15;
const RECOVERY_CHARS = 24;

/** 15 bytes -> 'K7QX-2M9T-...' (24 Crockford base32 characters in 6 groups of 4) */
export function recoveryText(secret: Uint8Array): string {
  if (secret.length !== RECOVERY_BYTES) throw new Error('A recovery key has 120 bits');
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of secret) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return out.match(/.{4}/g)!.join('-');
}

/** Why a typed recovery key cannot be read (undefined: it can). */
export function recoveryTextProblem(text: string): string | undefined {
  const clean = normalizeRecovery(text);
  if (!clean) return 'Enter your recovery key';
  const bad = [...clean].find((c) => !CROCKFORD.includes(c));
  if (bad) return `A recovery key has no "${bad}"`;
  if (clean.length < RECOVERY_CHARS) return `That is ${clean.length} of the 24 letters and digits`;
  if (clean.length > RECOVERY_CHARS) return 'That is longer than a recovery key (24 letters and digits)';
  return undefined;
}

/** Uppercase, no spaces or dashes, O read as 0 and I/L as 1 (what people mistype). */
const normalizeRecovery = (text: string): string =>
  String(text ?? '')
    .toUpperCase()
    .replace(/[\s\-_.]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');

/** Typed recovery key -> its 15 bytes. Throws with a readable message. */
export function parseRecoveryText(text: string): Uint8Array<ArrayBuffer> {
  const problem = recoveryTextProblem(text);
  if (problem) throw new Error(problem);
  const clean = normalizeRecovery(text);
  const out = new Uint8Array(RECOVERY_BYTES);
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const c of clean) {
    value = (value << 5) | CROCKFORD.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out[at++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return out;
}
