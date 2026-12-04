// The desktop app (Windows, Mac, Linux; Electron, desktop/ in the repo). Its preload exposes window.hostcasterDesktop:
// the online server it uses, system browser, hostcaster:// links, window state, desktop settings, updates, and the
// LOCAL HELPER on 127.0.0.1 (per-launch secret) that runs "Use your ChatGPT plan" on this PC and carries 'device'
// brain and voice calls (no CORS, plain http on the home network); for Your devices the remote stream bridge
// (app://host-caster/_remote/), the tray settings and this computer's suggested name. Undefined in the browser and the
// phone apps.
import type { DesktopRemoteBridge } from '../devices/types';

export interface DesktopWindowState {
  /** on screen: shown and not minimized */
  visible: boolean;
  minimized: boolean;
  focused: boolean;
}

export interface DesktopSettings {
  chatgptPlan: boolean;
  checkUpdates: boolean;
  /** "Download updates by themselves" (desktop 0.1.21+): a new version downloads in the background, installs on a click */
  downloadUpdates?: boolean;
  /** this copy can update itself (installed with the Windows Setup, an AppImage, the .deb; desktop 0.1.21+) */
  updatesItself?: boolean;
  updateSnooze: { versionCode: number; until: number } | null;
  /** what keeps the ChatGPT sign-in safe on this computer; weak = Linux without a keyring */
  keychain: { available: boolean; backend: string; weak: boolean };
}

export interface DesktopUpdate {
  version: string;
  versionCode: number;
  notes: string[];
  released?: string;
  url: string;
  page?: string;
  size?: number;
  sha256?: string;
  /** the manifest key of the file for this computer (windows-x64, mac-universal, linux-x64-appimage...) */
  file?: string;
  required: boolean;
  /**
   * How Update now installs it on this computer (desktop 0.1.13+): the Setup silently over this install, the new
   * AppImage over this one, or the .deb in the system's installer. Absent: Download only (macOS, the Windows zip, a
   * release without a checked file for this computer).
   */
  install?: 'windows' | 'appimage' | 'deb';
}

/**
 * Update now, as it goes (main/install.js): downloading (received/total bytes), verifying (size and SHA-256), ready
 * (downloaded and checked in the background: Restart to update), restarting (the new version starts by itself), saved
 * (an AppImage in Downloads to open: `path`), opened (the .deb in the system's installer: `path`), failed (`message` in
 * plain words; Try again or Download instead).
 */
export interface DesktopUpdateInstall {
  phase: 'idle' | 'downloading' | 'verifying' | 'ready' | 'restarting' | 'saved' | 'opened' | 'failed';
  /** the background download, nobody clicked (desktop 0.1.21+) */
  background?: boolean;
  version?: string;
  method?: 'windows' | 'appimage' | 'deb';
  received?: number;
  total?: number;
  /** the connection dropped and the download tries again by itself (the try number; desktop 0.1.21+) */
  retry?: number;
  path?: string;
  code?: string;
  message?: string;
}

export interface DesktopUpdateCheck {
  checked: boolean;
  update?: DesktopUpdate;
  latest?: string;
  error?: string;
}

type Off = () => void;

/** A music folder on the computer (Find music, desktop app). */
export interface DesktopMusicFolder {
  id: string;
  path: string;
}

/** A song file in a music folder: `rel` inside the folder, '/' separated. */
export interface DesktopMusicFile {
  folder: string;
  rel: string;
  size: number;
  modifiedAt: number;
}

/** Music folders (main/deviceMusic.js); the files play from app://host-caster/_device/<folder>/<rel>. */
export interface DesktopMusicBridge {
  folders(): Promise<DesktopMusicFolder[]>;
  /** the system Music folder when it exists */
  suggested(): Promise<string | null>;
  /** `path` = the suggested folder; without it a folder picker opens (null = cancelled) */
  addFolder(path?: string): Promise<DesktopMusicFolder | null>;
  removeFolder(id: string): Promise<void>;
  scan(): Promise<DesktopMusicFile[]>;
  /** 0.1.18: scan() plus what could not be read right now ('' rel = the whole folder) */
  scanReport?(): Promise<{
    files: DesktopMusicFile[];
    problems: { folder: string; rel: string; code: string; file?: boolean }[];
    /** 0.1.23: music files of kinds that do not play here (.wma ...), per folder */
    unsupported?: { folder: string; ext: string; count: number }[];
  }>;
  /** 0.1.18: the folder moved; the picker chooses its new place (null = cancelled) */
  relocateFolder?(id: string): Promise<DesktopMusicFolder | null>;
}

/**
 * "Keep running in the tray when I close the window" (default on) and "Open Host-Caster when I sign in to this
 * computer" (default off; it starts in the tray). main/tray.js, main/autostart.js.
 */
export interface DesktopTraySettings {
  keepInTray: boolean;
  openAtLogin: boolean;
  /** this desktop shows tray icons (false: some Linux desktops, e.g. GNOME without the AppIndicator extension; closing the window quits) */
  trayAvailable: boolean;
  /** this copy can start at sign-in (false: e.g. a Mac app run from outside a bundle) */
  openAtLoginAvailable: boolean;
  /** macOS 13+: on, but waits for the person to allow it in System Settings, General, Login Items */
  openAtLoginNeedsApproval?: boolean;
}

export interface DesktopTrayBridge {
  get(): Promise<DesktopTraySettings>;
  set(patch: Partial<Pick<DesktopTraySettings, 'keepInTray' | 'openAtLogin'>>): Promise<DesktopTraySettings>;
}

/** Where the desktop app plays a song of another device from: app://host-caster/_remote/<deviceId>/<songId> */
export const DESKTOP_REMOTE_PATH = '/_remote/';

export interface DesktopBridge {
  version: string;
  platform: 'win32' | 'darwin' | 'linux' | string;
  arch: string;
  /** the Host-Caster server this build uses until someone picks another one */
  defaultServer: string;
  site: string;
  helper: { url: string; token: string };
  openExternal(url: string): Promise<boolean>;
  launchLinks(): Promise<string[]>;
  onDeepLink(cb: (url: string) => void): Off;
  windowState(): Promise<DesktopWindowState>;
  onWindowState(cb: (s: DesktopWindowState) => void): Off;
  getSettings(): Promise<DesktopSettings>;
  setSettings(patch: Partial<Omit<DesktopSettings, 'keychain'>>): Promise<DesktopSettings>;
  onSettings(cb: (s: DesktopSettings) => void): Off;
  checkForUpdate(): Promise<DesktopUpdateCheck>;
  lastUpdate(): Promise<DesktopUpdate | null>;
  snoozeUpdate(): Promise<void>;
  openUpdate(): Promise<boolean>;
  onUpdate(cb: (u: DesktopUpdate | null) => void): Off;
  /** Update now (desktop 0.1.13+): starts the download, check and install of the update shown; answers its state */
  installUpdate?(): Promise<DesktopUpdateInstall>;
  updateInstallState?(): Promise<DesktopUpdateInstall>;
  onUpdateInstall?(cb: (s: DesktopUpdateInstall) => void): Off;
  /** the version this start was just updated to, once ("Updated to x.y.z"); null otherwise */
  takeUpdated?(): Promise<{ version: string; from?: string } | null>;
  /** desktop 0.1.5+ */
  music?: DesktopMusicBridge;
  /** 0.1.18: a line in the app's log file (logs/desktop.log) */
  log?(level: 'info' | 'warn' | 'error', message: string): void;
  /**
   * Your devices (desktop 0.2+): the media element's range requests for app://host-caster/_remote/<deviceId>/<songId>
   * come in as onRequest ({req, song, start, end?}); the page answers head (within 30 s, else the media element gets
   * 504), chunk (Uint8Array; a small view is fine, the preload copies just its bytes), end or fail (codes as the wire
   * protocol: not_found 404, bad_range 416, busy 503, not_sharing 403, others 502). onConsumed reports bytes the media
   * element read (grant credit); onCancel = it let go (seek, next song). A window reload ends every open request.
   */
  remote?: DesktopRemoteBridge;
  /** desktop 0.2+ */
  tray?: DesktopTrayBridge;
  /** the name this computer suggests in Your devices ("Linux PC", or the computer's own name); desktop 0.2+ */
  deviceName?: () => string;
}

export const desktop: DesktopBridge | undefined =
  typeof window !== 'undefined' ? (window as unknown as { hostcasterDesktop?: DesktopBridge }).hostcasterDesktop : undefined;

/** Running in the desktop app. */
export const isDesktop: boolean = Boolean(desktop);

/** The remote stream bridge (Your devices), when this desktop app has it. */
export function desktopRemote(): DesktopRemoteBridge | undefined {
  return desktop?.remote;
}

/** The tray settings bridge, when this desktop app has it. */
export function desktopTray(): DesktopTrayBridge | undefined {
  return desktop?.tray;
}

/** This computer's suggested device name ("Linux PC", "Studio PC"...), undefined outside the desktop app. */
export function desktopDeviceName(): string | undefined {
  try {
    return desktop?.deviceName?.() || undefined;
  } catch {
    return undefined;
  }
}

/** Human name of this computer's system, for text like "Host-Caster for Windows". */
export function desktopOsName(platform = desktop?.platform): string {
  return platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'Mac' : platform === 'linux' ? 'Linux' : 'desktop';
}

const HELPER_HEADER = 'x-hc-helper';

/** A request to the local helper (its own routes: /api/chatgpt/*, /api/ai/*, /health). */
export function helperFetch(path: string, init: RequestInit = {}): Promise<Response> {
  if (!desktop) return Promise.reject(new Error('Not in the desktop app'));
  const headers = new Headers(init.headers);
  headers.set(HELPER_HEADER, desktop.helper.token);
  return fetch(`${desktop.helper.url}${path}`, { ...init, headers, credentials: 'omit' });
}

/** True for an address the page cannot call itself (another origin over http(s)). */
function isRemoteHttp(url: string): boolean {
  if (!/^https?:/i.test(url)) return false;
  try {
    return new URL(url).origin !== location.origin;
  } catch {
    return false;
  }
}

/** The helper's own failure (the provider was not reached), not an answer from the provider. */
export const PROXY_ERROR_HEADER = 'x-hc-proxy-error';

/**
 * fetch() for brains and voices on the 'device' transport: in the desktop app the call leaves from this PC through
 * the helper (like the phone apps' native HTTP), so LAN and localhost models work and no CORS is needed.
 */
export function desktopFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = String(input);
  if (!desktop || !isRemoteHttp(url)) return fetch(input, init);
  return helperFetch(`/proxy?url=${encodeURIComponent(url)}`, init);
}
