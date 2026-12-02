// Where a model lives: on this computer, the home network or a tailnet ("local") or somewhere every device reaches.
// A local brain, voice or speech-to-text provider can carry `runsOn` (the device of the account whose network reaches
// it); the other devices then reach it through that device over the Your devices link (core/ai/route.ts).

/** The host of an address (lowercase, IPv6 without brackets); undefined when it is not one. */
export function hostOf(url: string | undefined | null): string | undefined {
  const raw = (url ?? '').trim();
  if (!raw) return undefined;
  // a scheme ('mailto:', 'http://'), not a host with a port ('localhost:11434')
  const scheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(raw);
  if (scheme && !/^https?:\/\//i.test(raw)) return undefined;
  let u: URL;
  try {
    u = new URL(scheme ? raw : `http://${raw}`);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return h || undefined;
}

function ipv4(h: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : undefined;
}

/** 127.0.0.0/8, ::1, localhost: this very device. */
function loopbackHost(h: string): boolean {
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || h === '::') return true;
  const v4 = ipv4(h) ?? mappedV4(h);
  return Boolean(v4 && v4[0] === 127);
}

/** ::ffff:192.168.1.2 (or ::ffff:c0a8:102) as IPv4 */
function mappedV4(h: string): number[] | undefined {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (dotted) return ipv4(dotted[1]!);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (!hex) return undefined;
  const a = parseInt(hex[1]!, 16);
  const b = parseInt(hex[2]!, 16);
  return [a >> 8, a & 255, b >> 8, b & 255];
}

function privateV4([a, b]: number[]): boolean {
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // link-local
    (a === 100 && b! >= 64 && b! <= 127) // 100.64/10: carrier-grade NAT, Tailscale
  );
}

const LOCAL_SUFFIXES = ['.local', '.ts.net', '.home.arpa', '.lan', '.internal'];

/**
 * The address is on this device or a network only some devices reach: localhost, 127.0.0.0/8, ::1, the private ranges
 * (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (169.254/16, fe80::/10), a tailnet (100.64/10, *.ts.net), an
 * mDNS or home name (*.local, *.home.arpa, *.lan, *.internal) or a bare machine name ("studio-pc").
 */
export function isLocalAddress(url: string | undefined | null): boolean {
  const h = hostOf(url);
  if (!h) return false;
  if (loopbackHost(h)) return true;
  const v4 = ipv4(h) ?? mappedV4(h);
  if (v4) return privateV4(v4);
  if (h.includes(':')) {
    // IPv6: unique local fc00::/7, link-local fe80::/10
    return /^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h);
  }
  if (!h.includes('.')) return true;
  return LOCAL_SUFFIXES.some((s) => h.endsWith(s));
}

/** The address is this very device (localhost): never worth a direct try from another device. */
export function isLoopbackAddress(url: string | undefined | null): boolean {
  const h = hostOf(url);
  return Boolean(h && loopbackHost(h));
}
