// Your devices (C1 "keys and catalogs"): the `devices` singleton the UI and the links code use, and the helpers C2
// needs (the hub, opening signals, this device's served songs and covers, remote ids). The state machine lives in
// ./service.ts. Contract: .work/device-share.md.
import { api } from '../api/client';
import { sync } from '../api/sync';
import { setSyncKeySource, syncKeysChanged } from '../api/syncLock';
import { devicePlatform } from '../library/device/scanners';
import { desktop, desktopOsName, hasPlugin, isDesktop, isNative, onForeground, platform } from '../native';
import { createDevicesClient } from './api';
import type { ArtFetcher } from './catalog';
import { cryptoSupported } from './crypto';
import { DevicesService } from './service';
import type { AccountDevicePlatform, DeviceHub, OpenedSignal } from './types';

export * from './types';
export { DevicesService, approvalProblemText, pairingProblemText, type DevicesDeps } from './service';
export type { ArtFetcher } from './catalog';
export { formatPairCode, recoveryTextProblem } from './codes';
export { catalogSongId, isRemoteTrack, parseRemoteRef, remoteArtId, remoteRef, remoteTrackId } from './remoteTracks';

const FORCE_KEY = 'hostcaster:devices:forceServe';
const DEBUG = import.meta.env.VITE_HOSTCASTER_DEBUG === '1';

function thisPlatform(): AccountDevicePlatform {
  if (isDesktop) return 'desktop';
  if (isNative) return platform === 'ios' ? 'ios' : 'android';
  return 'web';
}

/** the desktop app and the Android app share their music; the website only plays */
const canServeHere = (): boolean => isDesktop || (isNative && platform === 'android');

/** WebCrypto (https), WebRTC and WebSocket */
const supported = (): boolean =>
  cryptoSupported() && typeof RTCPeerConnection !== 'undefined' && typeof WebSocket !== 'undefined';

/** 'Chrome on Windows' */
export function browserDeviceName(ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''): string {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\/|FxiOS/.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS/.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPad/.test(ua)
      ? 'iPad'
      : /iPhone|iPod/.test(ua)
        ? 'iPhone'
        : /Android/.test(ua)
          ? 'Android'
          : /CrOS/.test(ua)
            ? 'Chromebook'
            : /Mac OS X|Macintosh/.test(ua)
              ? 'Mac'
              : /Linux/.test(ua)
                ? 'Linux'
                : '';
  return os ? `${browser} on ${os}` : browser;
}

let androidRemote: { deviceName(): Promise<{ name?: string }> } | undefined;

/** The name a device starts with (people rename it): the computer's or phone's own name when the app knows it. */
async function defaultName(): Promise<string> {
  try {
    if (desktop) {
      const name = await (desktop as unknown as { deviceName?: () => Promise<string> }).deviceName?.();
      if (name?.trim()) return name.trim();
      const os = desktopOsName();
      return os === 'Mac' ? 'Mac' : os === 'desktop' ? 'Computer' : `${os} PC`;
    }
    if (isNative && platform === 'android') {
      if (hasPlugin('HostCasterRemote')) {
        if (!androidRemote) {
          const { registerPlugin } = await import('@capacitor/core');
          androidRemote = registerPlugin<{ deviceName(): Promise<{ name?: string }> }>('HostCasterRemote');
        }
        const { name } = await androidRemote.deviceName();
        if (name?.trim()) return name.trim();
      }
      return 'Android phone';
    }
    if (isNative) return 'iPhone';
  } catch {
    // the plain names below
  }
  return browserDeviceName();
}

function onWake(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('online', cb);
  const offForeground = onForeground(cb);
  return () => {
    window.removeEventListener('online', cb);
    offForeground();
  };
}

/** a line for the console and, in the desktop app, its log file (logs/desktop.log) */
function devicesLog(line: string): void {
  console.warn(`[hostcaster] devices: ${line}`);
  desktop?.log?.('warn', `devices: ${line}`);
}

/** The app's Your devices. Start it after sign-in (`devices.start()`), stop it at sign-out. */
export const devices = new DevicesService({
  client: createDevicesClient(),
  userId: () => api.session?.user.id,
  supported,
  platform: thisPlatform,
  canServe: canServeHere,
  defaultName,
  songPlatform: () => devicePlatform(),
  baseUrl: () => api.baseUrl,
  onWake,
  // the desktop and phone apps have one window: a replaced hub socket is never another tab of theirs
  singleWindow: () => isNative || isDesktop,
  visible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  log: devicesLog,
  onReachable: (cb) => api.on('probe', () => api.available && cb()),
});

// the server forgot this session (expired, signed out elsewhere): the key and the other devices' songs go here; this
// device's identity stays so the same account takes its row and its key back after signing in again
api.on('unauthorized', () => void devices.sessionEnded());

// Locked synced lists (builder V, core/api/syncLock.ts): sync seals with K(sync) while this device holds the key, and
// runs a round when that may have changed.
setSyncKeySource(() => devices.syncKey());
// another device stored synced data: pull now rather than at the next focus or 5-minute round
devices.hub.on('sync', () => sync.nudged());
let holdsKey = false;
devices.on('change', (s) => {
  const now = s.phase === 'ready';
  if (now !== holdsKey) {
    holdsKey = now;
    syncKeysChanged();
  }
});

// ---- for C2 (links and streaming) -------------------------------------------------------------------------------------

/** The hub: presence, sealed signals (`signal` raw, `opened` already opened), relay frames. */
export const deviceHub: DeviceHub = devices.hub;

/** Opens a sealed signal from another device; undefined when it is not valid, stale or replayed. */
export const openSignal = (from: string, data: string): Promise<OpenedSignal | undefined> => devices.openSignal(from, data);

/** A song of this device's published catalog (the track to serve), else undefined. */
export const localSong = (songId: string) => devices.localSong(songId);

/** A cover of a song in this device's published catalog. */
export const localArt = (artKey: string) => devices.localArt(artKey);

/** C2 registers its fetchArt: covers of remote songs are filled after each pull (3 at a time, online devices). */
export const setArtFetcher = (fn: ArtFetcher | undefined): void => devices.setArtFetcher(fn);

// ---- debug builds: window.__hostcaster.devices (two-browser e2e) --------------------------------------------------------

if (DEBUG && typeof window !== 'undefined') {
  const w = window as unknown as { __hostcaster?: Record<string, unknown> };
  const remember = (on: boolean) => {
    try {
      if (on) localStorage.setItem(FORCE_KEY, '1');
      else localStorage.removeItem(FORCE_KEY);
    } catch {
      // no storage: this page only
    }
  };
  try {
    if (localStorage.getItem(FORCE_KEY) === '1') devices.forceServe(true);
  } catch {
    // no storage
  }
  (w.__hostcaster ??= {}).devices = {
    devices,
    hub: devices.hub,
    /** this browser shares like the desktop app (registers as 'desktop'); call before setup()/join() */
    forceServe(on = true) {
      devices.forceServe(on);
      remember(on);
    },
  };
}

// C2 (links and streaming, ./stream.ts): the links and the bridges run while this device has the account key (loaded
// apart from the main bundle)
if (typeof window !== 'undefined') void import('./stream').then((m) => m.wireLinks(devices));
