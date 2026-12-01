// Your devices: the words and view models the screens show (pure, tested in view.test.ts). Contract:
// .work/device-share.md ("Words in the UI", "UI").
import { isRemoteTrack, parseRemoteRef } from '@/core/devices/remoteTracks';
import type { AccountDevice, AccountDevicePlatform, DevicesState } from '@/core/devices/types';
import type { Track } from '@/core/types';

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "1 song", "1,234 songs" */
export const songsText = (n: number): string => plural(n, 'song');

/** "Shares 1,234 songs" or "Not sharing" */
export function sharesText(d: Pick<AccountDevice, 'serves' | 'catalog' | 'status'>): string {
  if (d.status !== 'approved' || !d.serves) return 'Not sharing';
  const n = d.catalog?.count;
  return n === undefined ? 'Sharing' : `Shares ${songsText(n)}`;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "Last seen just now", "Last seen 5 min ago", "Last seen 2 h ago", "Last seen yesterday", "Last seen 3 days ago", "Last seen Nov 3". */
export function lastSeenText(ms: number | undefined, now = Date.now()): string {
  if (!ms) return 'Offline';
  const ago = Math.max(0, now - ms);
  if (ago < MIN) return 'Last seen just now';
  if (ago < HOUR) return `Last seen ${Math.floor(ago / MIN)} min ago`;
  if (ago < DAY) return `Last seen ${Math.floor(ago / HOUR)} h ago`;
  const days = calendarDaysBetween(ms, now);
  if (days <= 1) return 'Last seen yesterday';
  if (days < 7) return `Last seen ${days} days ago`;
  const then = new Date(ms);
  const sameYear = then.getFullYear() === new Date(now).getFullYear();
  return `Last seen ${then.toLocaleDateString('en-US', sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

function calendarDaysBetween(a: number, b: number): number {
  const da = new Date(a);
  const db = new Date(b);
  const ua = Date.UTC(da.getFullYear(), da.getMonth(), da.getDate());
  const ub = Date.UTC(db.getFullYear(), db.getMonth(), db.getDate());
  return Math.round((ub - ua) / DAY);
}

/** "Online" or the last-seen line */
export const presenceText = (d: Pick<AccountDevice, 'online' | 'lastSeenAt'>, now = Date.now()): string =>
  d.online ? 'Online' : lastSeenText(d.lastSeenAt, now);

/** "Reset just now", "Reset 5 min ago", "Reset yesterday", "Reset Nov 3" */
export const resetWhenText = (ms: number, now = Date.now()): string => lastSeenText(ms, now).replace(/^Last seen /, 'Reset ');

/** "Asked just now", "Asked 4 min ago" */
export function askedText(ms: number | undefined, now = Date.now()): string {
  if (!ms) return 'Wants to join';
  const ago = Math.max(0, now - ms);
  if (ago < MIN) return 'Asked just now';
  if (ago < HOUR) return `Asked ${Math.floor(ago / MIN)} min ago`;
  if (ago < DAY) return `Asked ${Math.floor(ago / HOUR)} h ago`;
  return `Asked ${lastSeenText(ms, now).replace(/^Last seen /, '')}`;
}

export const PLATFORM_LABEL: Record<AccountDevicePlatform, string> = {
  desktop: 'Computer',
  android: 'Android',
  web: 'Web browser',
  ios: 'iPhone or iPad',
};

/** The note under "Share music from this device" for this platform. */
export function servesNote(platform: AccountDevicePlatform): string {
  if (platform === 'desktop') return "Your other devices can play this computer's music while Host-Caster runs, also in the tray.";
  if (platform === 'android') return "Your other devices can play this phone's music while Host-Caster is open or playing.";
  return 'This browser plays music from your devices. It does not share its own.';
}

/** this device can share (desktop and Android apps only) */
export const platformServes = (p: AccountDevicePlatform): boolean => p === 'desktop' || p === 'android';

/** The account's devices other than this one: pending asks first (newest first), then approved ones (online first, then by name). */
export function otherDevices(state: Pick<DevicesState, 'devices' | 'me'>): { pending: AccountDevice[]; approved: AccountDevice[] } {
  const others = state.devices.filter((d) => d.id !== state.me?.id);
  const pending = others.filter((d) => d.status === 'pending').sort((a, b) => (b.requestedAt ?? b.createdAt) - (a.requestedAt ?? a.createdAt));
  const approved = others
    .filter((d) => d.status === 'approved')
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { pending, approved };
}

/** Devices that can have music to play: the desktop and Android apps (and any that shares now). */
export const musicDevices = (list: AccountDevice[]): AccountDevice[] => list.filter((d) => d.serves || platformServes(d.platform));

/** "Living room PC", "Living room PC and Pixel 8", "Living room PC, Pixel 8 and 2 more"; the same name twice reads
 *  "Chrome on Windows (2)" */
export function namesText(all: string[]): string {
  const counts = new Map<string, number>();
  for (const n of all) counts.set(n, (counts.get(n) ?? 0) + 1);
  const names = [...counts].map(([n, c]) => (c > 1 ? `${n} (${c})` : n));
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/** "Pixel 8 is online now.", "Pixel 8 and Office laptop are online now." */
export function onlineNowText(names: string[]): string {
  if (!names.length) return '';
  return `${namesText(names)} ${names.length === 1 ? 'is' : 'are'} online now.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Approval prompt (app-wide): a pending device that asked within 15 minutes, not dismissed with "Not now".

/** kv key: the person hid the Library invite to set up Your devices (device data) */
export const INVITE_HIDDEN_KEY = 'ui:devices:invite-hidden';

export const PROMPT_WINDOW_MS = 15 * MIN;
/** kv key of the "Not now" answers: { [deviceId]: when } (ui: keys are device data, kept at sign-out) */
export const DISMISSED_KEY = 'ui:devices:dismissed';
const DISMISS_KEEP_MS = 30 * DAY;

export type Dismissed = Record<string, number>;

/** Pending devices the app-wide prompt asks about, newest first. Only on a device that has the key (ready). */
export function promptCandidates(state: Pick<DevicesState, 'phase' | 'devices' | 'me'>, dismissed: Dismissed, now = Date.now()): AccountDevice[] {
  if (state.phase !== 'ready') return [];
  return otherDevices(state).pending.filter((d) => {
    if (!d.requestedAt || now - d.requestedAt > PROMPT_WINDOW_MS) return false;
    const no = dismissed[d.id];
    // "Not now" holds for that ask; the same device asking again later is asked about again
    return no === undefined || no < d.requestedAt;
  });
}

/** Adds a "Not now" and forgets old ones. */
export function withDismissal(dismissed: Dismissed, deviceId: string, now = Date.now()): Dismissed {
  const next: Dismissed = {};
  for (const [id, at] of Object.entries(dismissed)) if (now - at < DISMISS_KEEP_MS) next[id] = at;
  next[deviceId] = now;
  return next;
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery key text: 24 Crockford base32 characters, shown as 6 groups of 4. Typing accepts lowercase, spaces,
// dashes, O for 0 and I or L for 1.

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_KEY_LENGTH = 24;

/** Uppercase, no spaces or dashes, O -> 0, I/L -> 1. */
export function normalizeRecoveryKey(text: string): string {
  return text
    .toUpperCase()
    .replace(/[\s\-‐-―_.]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

/** ['K7QX', '2M9T', ...] */
export function recoveryKeyGroups(key: string): string[] {
  const clean = normalizeRecoveryKey(key);
  const groups: string[] = [];
  for (let i = 0; i < clean.length; i += 4) groups.push(clean.slice(i, i + 4));
  return groups;
}

export const formatRecoveryKey = (key: string): string => recoveryKeyGroups(key).join('-');

export type RecoveryKeyCheck = { ok: true; key: string } | { ok: false; message: string };

/** Checks the shape of a typed recovery key (whether it opens the account key is the core's job). */
export function checkRecoveryKey(text: string): RecoveryKeyCheck {
  const clean = normalizeRecoveryKey(text);
  if (!clean) return { ok: false, message: 'Type or paste your recovery key.' };
  const bad = [...clean].find((c) => !CROCKFORD.includes(c));
  if (bad === 'U') return { ok: false, message: 'Recovery keys never use the letter U. Check for a typo.' };
  if (bad) return { ok: false, message: 'A recovery key has only letters and numbers. Check for a typo.' };
  if (clean.length < RECOVERY_KEY_LENGTH) {
    return { ok: false, message: `That is ${clean.length} of ${RECOVERY_KEY_LENGTH} letters and numbers. Check that nothing is missing.` };
  }
  if (clean.length > RECOVERY_KEY_LENGTH) {
    return { ok: false, message: `That is ${clean.length} letters and numbers. A recovery key has ${RECOVERY_KEY_LENGTH}.` };
  }
  return { ok: true, key: formatRecoveryKey(clean) };
}

/** The .txt the person downloads. */
export function recoveryKeyFile(key: string, opts: { account?: string; at: number }): string {
  const made = new Date(opts.at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  return [
    'Host-Caster recovery key',
    '',
    formatRecoveryKey(key),
    '',
    ...(opts.account ? [`Account: ${opts.account}`] : []),
    `Made: ${made}`,
    '',
    'With this key you can connect a new device to Your devices when none of your other devices is at hand',
    '(Settings, Your devices, Use recovery key). Keep it somewhere safe, like a password manager, and do not',
    'share it. A new recovery key or Start over makes this one stop working.',
    '',
  ].join('\n');
}

export const RECOVERY_KEY_FILE_NAME = 'host-caster-recovery-key.txt';

// ---------------------------------------------------------------------------------------------------------------
// Remote songs (Track source 'remote', ref '<deviceId>/<songId>').

export interface RemotePlace {
  deviceId: string;
  name: string;
  online: boolean;
  platform?: AccountDevicePlatform;
}

export { isRemoteTrack };

/** the device id in a remote ref ('<deviceId>/<songId>') */
export const remoteDeviceId = (ref: string): string | undefined => parseRemoteRef(ref)?.deviceId;

/** Where a remote song lives ("On <name>"; "<name> is offline"); undefined for songs of this device. */
export function remotePlace(
  t: Pick<Track, 'source' | 'ref'>,
  devices: readonly (Pick<AccountDevice, 'id' | 'name' | 'online'> & Partial<Pick<AccountDevice, 'platform'>>)[],
  fallbackName?: (id: string) => string | undefined,
): RemotePlace | undefined {
  if (!isRemoteTrack(t)) return undefined;
  const deviceId = remoteDeviceId(t.ref);
  if (!deviceId) return undefined;
  const d = devices.find((x) => x.id === deviceId);
  return { deviceId, name: d?.name ?? fallbackName?.(deviceId) ?? 'another device', online: Boolean(d?.online), platform: d?.platform };
}

export const onDeviceText = (p: Pick<RemotePlace, 'name'>): string => `On ${p.name}`;
/** "<name> is offline" (a sentence: the first letter is a capital) */
export const offlineText = (p: Pick<RemotePlace, 'name'>): string => `${p.name.charAt(0).toUpperCase()}${p.name.slice(1)} is offline`;

// ---------------------------------------------------------------------------------------------------------------
// Library: the "Your devices" card at the top.

export type LibraryCard =
  | { kind: 'none' }
  /** the account has no key yet, or this device is not connected: points to Settings (invite: no other device yet,
   *  the person may hide it) */
  | { kind: 'setup'; title: string; text: string; invite?: boolean }
  /** this device waits for approval */
  | { kind: 'pending'; title: string; text: string }
  /** ready with other devices that can share: points to the devices list (`shown`: the tiles, online sharing first) */
  | { kind: 'devices'; title: string; text: string; online: AccountDevice[]; songs: number; shown: AccountDevice[] };

/** What the Library shows at its top for the devices state. Signed out, unsupported, loading or error: nothing. */
export function libraryCard(state: Pick<DevicesState, 'phase' | 'devices' | 'me'>): LibraryCard {
  const { pending, approved } = otherDevices(state);
  switch (state.phase) {
    case 'off':
    case 'join': {
      const sharing = approved.filter((d) => d.serves);
      if (approved.length || pending.length) {
        const names = (sharing.length ? sharing : approved.length ? approved : pending).map((d) => d.name);
        return {
          kind: 'setup',
          title: 'Play music from your other devices',
          text: state.phase === 'join' ? `Connect this device to play music from ${namesText(names)}.` : `Set up Your devices to play music from ${namesText(names)}.`,
        };
      }
      return { kind: 'setup', title: 'Your devices', text: 'Play the music on your computer and phone wherever you use Host-Caster.', invite: true };
    }
    case 'reset':
      return { kind: 'setup', title: 'Your devices was reset', text: 'Connect this device again to play music from your other devices.' };
    case 'pending': {
      const names = approved.map((d) => d.name);
      return {
        kind: 'pending',
        title: 'Waiting for approval',
        text: names.length ? `Approve this device on ${namesText(names)}, or use your recovery key.` : 'Approve this device on one of your devices, or use your recovery key.',
      };
    }
    case 'ready': {
      // browsers only play: a Library entry needs a computer or phone that can share
      const able = musicDevices(approved);
      if (!able.length) return { kind: 'none' };
      const online = able.filter((d) => d.online && d.serves);
      const songs = online.reduce((n, d) => n + (d.catalog?.count ?? 0), 0);
      const sharing = able.filter((d) => d.serves);
      let text: string;
      if (online.length === 1) text = `${online[0]!.name} · ${songsText(songs)}`;
      else if (online.length > 1) text = `${online.length} devices online · ${songsText(songs)}`;
      else if (sharing.length === 1) text = offlineText(sharing[0]!);
      else if (sharing.length > 1) text = 'Your devices that share music are offline';
      else text = able.length === 1 ? `${able[0]!.name} is not sharing its music` : 'Your devices are not sharing their music';
      return { kind: 'devices', title: 'Your devices', text, online, songs, shown: (online.length ? online : able).slice(0, 3) };
    }
    default:
      return { kind: 'none' };
  }
}
