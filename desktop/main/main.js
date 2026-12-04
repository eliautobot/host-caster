// Host-Caster for Windows, Mac and Linux (Electron main process). The window shows the same app as app.host-caster.com,
// bundled inside (app://host-caster); the account, sync, plans and Host-Caster AI come from the online server like on
// the phones; the local helper (helper/server.js, 127.0.0.1 only) adds what only a PC can do: "Use your ChatGPT plan"
// with the tokens kept here, and brains and voices on this PC or the home network (Ollama, LM Studio, Kokoro).
// First: the file thread pool's size, before anything starts the pool (threadpool.js).
import './threadpool.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, session, shell, Tray } from 'electron';
import { APP_ORIGIN, handleAppProtocol, registerAppScheme } from './appProtocol.js';
import { createAutostart, HIDDEN_ARG } from './autostart.js';
import { startHelper } from './helper/server.js';
import { createDeviceMusic } from './deviceMusic.js';
import { deviceName } from './deviceName.js';
import { createKeychain } from './keychain.js';
import { linksIn, registerLinkHandler } from './links.js';
import { allowedRemoteRequest, createRemoteStream, REMOTE_PREFIX } from './remoteStream.js';
import { createSettings, TRAY_KEYS } from './settings.js';
import { closeAction, createTray, linuxTraySupport, showClosedNotice } from './tray.js';
import { createInstaller, takeMarker } from './install.js';
import { autoUpdaterHook, createUpdates } from './updates.js';

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;

// build-time defaults (scripts/stage.mjs): a fork can point its build at its own server and site
const built = (() => {
  try {
    return JSON.parse(readFileSync(join(here, 'build-config.json'), 'utf8'));
  } catch {
    return {};
  }
})();
const trim = (s) => String(s ?? '').trim().replace(/\/+$/, '');
const SERVER = trim(env.HOSTCASTER_SERVER ?? built.server ?? 'https://app.host-caster.com');
const SITE = trim(env.HOSTCASTER_SITE ?? built.site ?? 'https://host-caster.com');
const UPDATE_URL = env.HOSTCASTER_UPDATE_URL ?? built.updateUrl ?? `${SITE}/download/desktop/latest.json`;

if (env.HOSTCASTER_USER_DATA) app.setPath('userData', env.HOSTCASTER_USER_DATA);
// tests and keyring-less setups: Chromium's own key store ('basic'), so a test run never writes to the real keyring
if (env.HOSTCASTER_PASSWORD_STORE) app.commandLine.appendSwitch('password-store', env.HOSTCASTER_PASSWORD_STORE);
registerAppScheme();

// ---- log (no tokens, no personal data: codes and statuses only) ----------------------------------------------------
const logFile = join(app.getPath('userData'), 'logs', 'desktop.log');
function write(level, args) {
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    if (existsSync(logFile) && statSync(logFile).size > 1_000_000) truncateSync(logFile, 0);
    const text = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    appendFileSync(logFile, `${new Date().toISOString()} ${level} ${text}\n`);
  } catch {
    // logging must never stop the app
  }
}
const log = { info: (...a) => write('info', a), warn: (...a) => write('warn', a), error: (...a) => write('error', a) };

// ---- one app at a time; hostcaster:// links ------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
const pendingLinks = linksIn(process.argv);
let rendererReady = false;
let win;
let helper;
let quitting = false;
/**
 * Windows asked whether the session may end (sign-out, shutdown, restart). Another program can still cancel it, so
 * this is not `quitting`: it lets the window close meanwhile and clears itself (SESSION_END_MS, or the window is used
 * again). 'session-end' (the session really ends) sets `quitting`.
 */
let sessionEnding = false;
let sessionEndTimer;
const SESSION_END_MS = 15_000;
const endingSession = (on) => {
  clearTimeout(sessionEndTimer);
  sessionEnding = on;
  if (on) sessionEndTimer = setTimeout(() => (sessionEnding = false), SESSION_END_MS);
};
// --hidden (open at sign-in, tray.js): the window stays in the tray until the person opens it
let hideAtStart = process.argv.includes(HIDDEN_ARG) || env.HOSTCASTER_START_HIDDEN === '1';

function showWindow() {
  if (!win) {
    if (app.isReady()) createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

function deliverLink(url) {
  log.info(`link ${url.split('?')[0]}`);
  showWindow();
  if (rendererReady && win) win.webContents.send('desktop:deeplink', url);
  else pendingLinks.push(url);
}

app.on('second-instance', (_e, argv) => {
  const links = linksIn(argv);
  if (links.length) for (const l of links) deliverLink(l);
  else if (!argv.includes(HIDDEN_ARG)) showWindow();
});
app.on('will-finish-launching', () => {
  app.on('open-url', (e, url) => {
    e.preventDefault();
    if (linksIn([url]).length) deliverLink(url);
  });
});

// ---- settings, keychain, updates -------------------------------------------------------------------------------------
const settings = createSettings(join(app.getPath('userData'), 'desktop-settings.json'));
const musicDir = () => {
  try {
    return app.getPath('music');
  } catch {
    return null;
  }
};
// music folders: HOSTCASTER_MUSIC_PICK answers the folder picker in tests (no system dialog)
const deviceMusic = createDeviceMusic(join(app.getPath('userData'), 'music-folders.json'), {
  musicDir,
  pickFolder: async () => {
    if (env.HOSTCASTER_MUSIC_PICK) return env.HOSTCASTER_MUSIC_PICK;
    const r = await dialog.showOpenDialog(win, { title: 'Add a music folder', defaultPath: musicDir() ?? undefined, properties: ['openDirectory'] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  },
});
const keychain = createKeychain();
const pathOr = (name, fallback) => {
  try {
    return app.getPath(name);
  } catch {
    return fallback;
  }
};
// "Update now" (install.js): Windows installed with the Setup, the AppImage, the .deb; the others keep Download
const installer = createInstaller({
  version: app.getVersion(),
  tempDir: app.getPath('temp'),
  userData: app.getPath('userData'),
  downloadsDir: pathOr('downloads', join(app.getPath('home'), 'Downloads')),
  isPackaged: app.isPackaged,
  // the new AppImage starts the way this one did (e.g. --no-sandbox), shown (not --hidden), without old links
  relaunchArgs: () => process.argv.slice(1).filter((a) => a !== HIDDEN_ARG && !linksIn([a]).length),
  quit: () => quitForUpdate(),
  onState: (s) => win?.webContents.send('desktop:update-install', s),
  // the browser's network stack (system proxy, IPv4/IPv6 fallback): Node's own fetch timed out connecting to the
  // download server on some networks while everything else worked
  fetch: (url, init) => net.fetch(url, init),
  followRedirects: true,
  log,
});
/** the update as the page sees it: with `install` when Update now works on this computer */
const forPage = (u) => {
  const install = u && installer.method(u);
  return u ? { ...u, ...(install ? { install } : {}) } : u;
};
const updates = createUpdates({
  manifestUrl: UPDATE_URL,
  version: app.getVersion(),
  fetch: (url, init) => net.fetch(url, init),
  settings,
  log,
  onUpdate: (u) => {
    win?.webContents.send('desktop:update', forPage(u) ?? null);
    void downloadInBackground(u);
  },
});
/** a background download that failed is tried again after these waits (and at every check) */
const PREPARE_RETRY_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];
let prepareTimer;
let prepareFails = 0;
/**
 * "Download updates by themselves" (on unless the person turned it off): a new version is downloaded and checked as
 * soon as it is found, so Restart to update installs it at once. Installing still waits for the person's click.
 */
async function downloadInBackground(u) {
  clearTimeout(prepareTimer);
  if (!u || !settings.get().downloadUpdates || !installer.method(u)) return;
  const s = await installer.prepare(u);
  if (s.phase === 'failed' && s.background && updates.last?.versionCode === u.versionCode) {
    prepareTimer = setTimeout(() => void downloadInBackground(updates.last), PREPARE_RETRY_MS[Math.min(prepareFails++, PREPARE_RETRY_MS.length - 1)]);
    prepareTimer.unref?.();
  } else if (s.phase === 'ready') prepareFails = 0;
}
/** the version this start was updated to (once, for the page's "Updated to x.y.z") */
let justUpdated;

/** Only web pages and mail open outside the app. */
function openExternal(url) {
  try {
    const u = new URL(String(url));
    if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) return false;
    void shell.openExternal(u.toString());
    return true;
  } catch {
    return false;
  }
}

const windowState = () => ({
  visible: Boolean(win && win.isVisible() && !win.isMinimized()),
  minimized: Boolean(win?.isMinimized()),
  focused: Boolean(win?.isFocused()),
});

// ---- songs from the person's other devices (app://host-caster/_remote/, fed by the page: remoteStream.js) ---------
const remote = createRemoteStream({
  target: () => (win && !win.webContents.isDestroyed() ? win.webContents : null),
  origin: APP_ORIGIN,
  log,
});

// ---- tray, open at sign-in (tray.js, autostart.js) -------------------------------------------------------------------
/** a tray this desktop shows (some Linux desktops have none: then closing the window quits) */
let trayUsable = process.platform !== 'linux';
const tray = createTray({
  electron: { Tray, Menu, nativeImage },
  // the packaged icon (scripts/stage.mjs copies it in), else the source tree's (a run without staging)
  iconPaths: [join(here, 'icon.png'), join(here, '..', 'build', 'icon.png')],
  onShow: () => showWindow(),
  onQuit: () => app.quit(),
  log,
});
const autostart = createAutostart({
  app,
  appPath: app.getAppPath(),
  isPackaged: app.isPackaged,
  log,
});
/** the setting asks for the tray icon (and this desktop shows one) */
const wantsTray = () => trayUsable && settings.get().keepInTray;
/** closing the window keeps Host-Caster running in the tray: only with an icon that is really there to come back */
const keepsRunning = () => wantsTray() && tray.shown;
const syncTray = () => (wantsTray() ? tray.show() : tray.hide());
const traySettings = () => ({
  keepInTray: settings.get().keepInTray,
  openAtLogin: autostart.available && autostart.get(),
  // no icon could be made (an empty icon, the system refused it): Settings says closing quits
  trayAvailable: trayUsable && !tray.failed,
  openAtLoginAvailable: autostart.available,
  ...(autostart.needsApproval() ? { openAtLoginNeedsApproval: true } : {}),
});
/** the first close to the tray says so, once: marked as shown only after a notice really showed (else next time) */
let noticeBusy = false;
function closedToTray() {
  if (settings.get().trayNoticeShown || noticeBusy) return;
  noticeBusy = true;
  log.info('window closed to the tray (first time)');
  const icon = join(here, 'icon.png');
  void showClosedNotice({ platform: process.platform, Notification, tray, iconPath: existsSync(icon) ? icon : undefined, log })
    .then((shown) => {
      if (shown) settings.set({ trayNoticeShown: true });
      else log.warn('tray notice: could not be shown (will try again next time)');
    })
    .finally(() => (noticeBusy = false));
}
/** desktop settings as the page sees them (the tray ones go through hostcasterDesktop.tray) */
const pageSettings = (s) => {
  const out = { ...s, keychain: keychain.info(), updatesItself: installer.updatesItself };
  for (const k of TRAY_KEYS) delete out[k];
  return out;
};

/**
 * The new version takes over (the installer or the new AppImage starts it): quit for real, also out of the tray and
 * whatever "Keep running in the tray" says. A moment first so the page shows "Restarting"; anything that holds the quit
 * up is ended after a few seconds (the Windows installer would stop it too).
 */
function quitForUpdate() {
  quitting = true;
  log.info('quitting for the update');
  setTimeout(() => app.quit(), 400);
  setTimeout(() => app.exit(0), 6000);
}

// ---- the window ------------------------------------------------------------------------------------------------------
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 380,
    minHeight: 600,
    show: false,
    title: 'Host-Caster',
    backgroundColor: '#0a0a0b',
    autoHideMenuBar: true,
    ...(process.platform === 'linux' && existsSync(join(here, 'icon.png')) ? { icon: join(here, 'icon.png') } : {}),
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
      // the radio keeps preparing breaks and playing while minimized; the YouTube rule uses the window events below
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.once('ready-to-show', () => {
    if (!hideAtStart) win.show();
    else if (!keepsRunning()) {
      // started hidden with no tray to come back from: in the taskbar, minimized
      win.showInactive();
      win.minimize();
    }
    hideAtStart = false;
  });
  // each event says what it means: on some window managers isMinimized()/isVisible() catch up a moment later
  const push = (over) => win?.webContents.send('desktop:window-state', { ...windowState(), ...over });
  win.on('minimize', () => push({ visible: false, minimized: true }));
  win.on('hide', () => push({ visible: false }));
  win.on('restore', () => push({ visible: true, minimized: false }));
  win.on('show', () => push({ visible: !win.isMinimized() }));
  win.on('focus', () => push({ focused: true }));
  win.on('blur', () => push({ focused: false }));
  win.on('close', (e) => {
    // macOS: the window hides (the app and the music go on, like Music; Quit ends it). Elsewhere "Keep running in
    // the tray" hides it when the tray icon is really there; the music and sharing with the other devices go on.
    if (closeAction({ platform: process.platform, quitting, sessionEnding, keepsRunning: keepsRunning() }) !== 'hide') return;
    e.preventDefault();
    win.hide();
    if (process.platform !== 'darwin') closedToTray();
  });
  // Windows asks whether the session may end: the window may close meanwhile; a cancelled sign-out or shutdown
  // leaves "Keep running in the tray" as it was (the flag clears itself)
  win.on('query-session-end', () => endingSession(true));
  win.on('session-end', () => {
    quitting = true;
  });
  win.on('focus', () => sessionEnding && endingSession(false));
  win.on('closed', () => {
    win = undefined;
    rendererReady = false;
  });
  const wc = win.webContents;
  remote.watch(wc);
  wc.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${APP_ORIGIN}/`)) {
      e.preventDefault();
      openExternal(url);
    }
  });
  wc.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  wc.on('render-process-gone', (_e, d) => log.error(`renderer gone: ${d.reason}`));
  void win.loadURL(`${APP_ORIGIN}/`);
}

function buildMenu() {
  const mac = process.platform === 'darwin';
  const template = [
    ...(mac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Host-Caster website', click: () => openExternal(SITE) },
        { label: 'Get help', click: () => openExternal(`${SITE}/support`) },
        { label: 'Check for updates', click: () => void updates.check({ manual: true }).then(() => showWindow()) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- bridge to the page (preload.cjs) ----------------------------------------------------------------------------------
const fromApp = (e) => {
  const url = e.senderFrame?.url ?? '';
  return url === APP_ORIGIN || url.startsWith(`${APP_ORIGIN}/`);
};
function handle(channel, fn) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!fromApp(e)) throw new Error('not allowed');
    return fn(...args);
  });
}

function bridge() {
  ipcMain.on('desktop:boot', (e) => {
    e.returnValue = fromApp(e)
      ? {
          version: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          defaultServer: SERVER,
          site: SITE,
          helper: { url: helper.url, token: helper.token },
          deviceName: deviceName(),
        }
      : null;
  });
  handle('desktop:open-external', (url) => openExternal(url));
  handle('desktop:launch-links', () => {
    rendererReady = true;
    return pendingLinks.splice(0);
  });
  handle('desktop:window-state', () => windowState());
  handle('desktop:settings', () => pageSettings(settings.get()));
  handle('desktop:settings-set', (patch) => {
    const p = { ...(patch && typeof patch === 'object' ? patch : {}) };
    for (const k of TRAY_KEYS) delete p[k];
    const before = settings.get().downloadUpdates;
    const next = settings.set(p);
    // "Download updates by themselves" turned on: the update shown starts downloading; turned off: it stops
    if (next.downloadUpdates !== before) {
      if (next.downloadUpdates) void downloadInBackground(updates.last);
      else {
        clearTimeout(prepareTimer);
        installer.stopPreparing();
      }
    }
    return pageSettings(next);
  });
  // "Keep running in the tray" and "Open Host-Caster when I sign in" (Settings, Desktop app)
  handle('desktop:tray', async () => {
    if (process.platform === 'linux') {
      trayUsable = await linuxTraySupport();
      syncTray();
    }
    return traySettings();
  });
  handle('desktop:tray-set', (patch) => {
    const p = patch && typeof patch === 'object' ? patch : {};
    if (typeof p.keepInTray === 'boolean') {
      settings.set({ keepInTray: p.keepInTray });
      syncTray();
    }
    if (typeof p.openAtLogin === 'boolean' && autostart.available && p.openAtLogin !== autostart.get()) {
      autostart.set(p.openAtLogin);
      log.info(`open at sign-in ${p.openAtLogin ? 'on' : 'off'}`);
    }
    return traySettings();
  });
  remote.listen(ipcMain, fromApp);
  handle('desktop:update-check', async () => {
    const res = await updates.check({ manual: true });
    return res.update ? { ...res, update: forPage(res.update) } : res;
  });
  handle('desktop:update-last', () => forPage(updates.last) ?? null);
  // Update now (Restart to update): installs the update shown, with the file the background download got ready or
  // downloaded now; nothing installs without this click
  handle('desktop:update-install', () => {
    const u = updates.last;
    if (!u) return { phase: 'failed', code: 'no_update', message: 'There is no update to install right now.' };
    void installer.install(u);
    return installer.state;
  });
  handle('desktop:update-install-state', () => installer.state);
  // "Updated to x.y.z": told once
  handle('desktop:update-installed', async () => {
    const told = justUpdated;
    justUpdated = undefined;
    return (await told) ?? null;
  });
  handle('desktop:update-snooze', () => updates.snooze());
  handle('desktop:music-folders', () => deviceMusic.folders());
  handle('desktop:music-suggested', () => deviceMusic.suggested());
  handle('desktop:music-add', (path) => deviceMusic.addFolder(typeof path === 'string' ? path : undefined));
  handle('desktop:music-remove', (id) => deviceMusic.removeFolder(String(id)));
  handle('desktop:music-scan', () => deviceMusic.scan());
  handle('desktop:music-scan-report', () => deviceMusic.scanReport());
  // a line from the page into logs/desktop.log (what a music folder look changed, ...): short, plain text only
  ipcMain.on('desktop:log', (e, level, message) => {
    if (!fromApp(e)) return;
    const write = level === 'warn' ? log.warn : level === 'error' ? log.error : log.info;
    write(`page: ${String(message).replace(/[\r\n]+/g, ' ').slice(0, 500)}`);
  });
  handle('desktop:music-relocate', (id) => deviceMusic.relocateFolder(String(id)));
  // the download page (the file for each system and how to open an unsigned build the first time); the file itself
  // only when the manifest names no page
  handle('desktop:update-open', () => {
    const u = updates.last;
    return u ? openExternal(u.page ?? u.url) : false;
  });
  settings.onChange((s) => win?.webContents.send('desktop:settings', pageSettings(s)));
}

/**
 * YouTube's embedded player must know which app it plays in, through the HTTP Referer (YouTube API Services, Required
 * Minimum Functionality, "API Client Identity": desktop apps add the header themselves). Pages on app:// send none, so
 * the player would refuse with error 153. The app is identified by its app id as a URL.
 */
export const YOUTUBE_REFERER = 'https://com.hostcaster.app/';

function guardSession() {
  const ses = session.defaultSession;
  const allowed = new Set(['media', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection']);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
  // songs from the person's other devices: only the app window's own frames may ask for them (remoteStream.js)
  ses.webRequest.onBeforeRequest({ urls: [`${APP_ORIGIN}${REMOTE_PREFIX}*`] }, (d, cb) => {
    const ok = allowedRemoteRequest(d, win && !win.webContents.isDestroyed() ? win.webContents.id : null, APP_ORIGIN);
    if (!ok) log.warn('remote: refused a request from outside the app window');
    cb({ cancel: !ok });
  });
  ses.webRequest.onBeforeSendHeaders({ urls: ['https://www.youtube.com/embed/*', 'https://www.youtube-nocookie.com/embed/*'] }, (d, cb) => {
    const headers = { ...d.requestHeaders };
    if (!headers.Referer && !headers.referer) headers.Referer = YOUTUBE_REFERER;
    cb({ requestHeaders: headers });
  });
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('com.hostcaster.app');
  // after an update: the marker says so once; the download folders go (again later: a finishing installer holds its file)
  justUpdated = takeMarker(app.getPath('userData'), app.getVersion()).then(
    (u) => {
      if (u) log.info(`updated to ${u.version}${u.from ? ` from ${u.from}` : ''}`);
      return u;
    },
    () => undefined,
  );
  void installer.cleanup();
  setTimeout(() => void installer.cleanup(), 120_000).unref?.();
  const appDir = env.HOSTCASTER_APP_DIR ?? join(app.getAppPath(), 'app-dist');
  handleAppProtocol(appDir, deviceMusic, remote);
  guardSession();
  // the tray: Linux asks the desktop whether it shows one (meanwhile the helper starts)
  const trayCheck = process.platform === 'linux' ? linuxTraySupport().catch(() => false) : Promise.resolve(true);
  // macOS opened at sign-in: start in the menu bar like --hidden
  if (autostart.openedAtLogin()) hideAtStart = true;
  try {
    autostart.refresh();
  } catch (err) {
    log.warn(`autostart: ${err.message}`);
  }
  helper = await startHelper({
    dataDir: app.getPath('userData'),
    keychain,
    keychainInfo: () => keychain.info(),
    chatgptEnabled: () => settings.get().chatgptPlan,
    appOrigin: APP_ORIGIN,
    version: app.getVersion(),
    log,
    chatgpt: {
      ...(env.HOSTCASTER_CHATGPT_ISSUER ? { issuer: env.HOSTCASTER_CHATGPT_ISSUER } : {}),
      ...(env.HOSTCASTER_CHATGPT_API_BASE ? { apiBase: env.HOSTCASTER_CHATGPT_API_BASE } : {}),
      ...(env.HOSTCASTER_CHATGPT_CALLBACK_PORT ? { callbackPort: Number(env.HOSTCASTER_CHATGPT_CALLBACK_PORT) } : {}),
    },
  });
  trayUsable = await trayCheck;
  syncTray();
  bridge();
  buildMenu();
  registerLinkHandler(app, log);
  createWindow();
  // Linux and macOS shutting down: quit for real (the window is not just hidden)
  powerMonitor.on('shutdown', () => {
    quitting = true;
    app.quit();
  });
  if (!(await autoUpdaterHook(log))) {
    updates.start();
    // back from sleep: a fresh check once the network is up again
    powerMonitor.on('resume', () => updates.start(30_000));
  }
  log.info(`started ${app.getVersion()} server=${SERVER} tray=${trayUsable ? 'yes' : 'no'} file-threads=${env.UV_THREADPOOL_SIZE}${process.argv.includes(HIDDEN_ARG) ? ' hidden' : ''}`);
});

app.on('activate', () => {
  if (win) showWindow();
  else if (app.isReady()) createWindow();
});
app.on('before-quit', () => {
  quitting = true;
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('will-quit', () => {
  updates.stop();
  tray.hide();
  void helper?.close();
});
