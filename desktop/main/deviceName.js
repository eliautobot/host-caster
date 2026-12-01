// The name this computer suggests for itself in "Your devices" (the person can rename it there): the computer's own
// name when it says something ("Sam's MacBook Pro" -> "Sams MacBook Pro", "studio-pc"), else "Windows PC", "Mac" or
// "Linux PC" (names a system makes up by itself: localhost, ubuntu, DESKTOP-4F2K9QX, container ids). No Electron
// imports (unit tested with node --test).
import { hostname as osHostname } from 'node:os';

const GENERIC = new Set([
  'localhost',
  'localdomain',
  'ubuntu',
  'kubuntu',
  'xubuntu',
  'debian',
  'fedora',
  'linux',
  'arch',
  'archlinux',
  'manjaro',
  'mint',
  'linuxmint',
  'pop-os',
  'popos',
  'kali',
  'raspberrypi',
  'centos',
  'rocky',
  'almalinux',
  'opensuse',
  'suse',
  'nixos',
  'endeavouros',
  'garuda',
  'zorin',
  'elementary',
  'steamdeck',
  'deck',
  'user',
  'pc',
  'computer',
  'desktop',
  'laptop',
  'host',
  'mypc',
  'my-pc',
  'none',
  '(none)',
  'unknown',
  'macbook',
  'macbook-pro',
  'macbook-air',
  'imac',
  'mac',
  'mac-mini',
  'mac-studio',
]);

export function fallbackDeviceName(platform = process.platform) {
  return platform === 'win32' ? 'Windows PC' : platform === 'darwin' ? 'Mac' : 'Linux PC';
}

/** Names a system makes up by itself (or that say nothing about this computer). */
export function isGenericHostname(name) {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n || GENERIC.has(n)) return true;
  if (/^(desktop|laptop|win|pc|mininint)-[a-z0-9]{5,}$/.test(n)) return true; // Windows' own DESKTOP-4F2K9QX
  if (/^ip-\d{1,3}(-\d{1,3}){3}$/.test(n)) return true; // cloud machines
  if (/^[0-9a-f]{12,}$/.test(n) || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(n)) return true; // containers
  return /^\d+$/.test(n);
}

export function deviceName({ hostname, platform = process.platform } = {}) {
  let raw;
  try {
    raw = hostname ?? osHostname();
  } catch {
    raw = '';
  }
  // the computer's own part of the name ("Sams-MacBook-Pro.local" -> "Sams-MacBook-Pro"), printable characters only
  let name = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .split('.')[0]
    .trim();
  if (isGenericHostname(name)) return fallbackDeviceName(platform);
  // macOS makes the host name from the Computer Name with spaces as dashes
  if (platform === 'darwin') name = name.replace(/-+/g, ' ').trim();
  return name.slice(0, 60).trim() || fallbackDeviceName(platform);
}
