// The tray icon (Windows notification area, macOS menu bar, Linux status notifiers): Show Host-Caster and Quit.
// With "Keep running in the tray when I close the window" on (Settings, Desktop app; default on) and a tray this desktop
// shows, closing the window hides it and Host-Caster keeps playing and sharing its music with the person's other
// devices; Quit (here, or File > Quit) really quits. The first close says so once with a system notification. Linux
// desktops without a tray (GNOME without the AppIndicator extension): closing quits, and Settings says so. Electron's
// Tray, Menu, nativeImage and Notification are passed in (unit tested with fakes).
import { execFile } from 'node:child_process';

export const TRAY_TOOLTIP = 'Host-Caster';
const SNI_WATCHER = 'org.kde.StatusNotifierWatcher';

const run = (cmd, args, env) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout: 2000, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

/** Does a D-Bus name have an owner on the session bus? null = cannot tell (no bus, no dbus-send or gdbus). */
export async function busNameHasOwner(name, env = process.env, exec = run) {
  if (!env.DBUS_SESSION_BUS_ADDRESS && !env.XDG_RUNTIME_DIR) return null;
  try {
    const out = await exec('dbus-send', ['--session', '--dest=org.freedesktop.DBus', '--type=method_call', '--print-reply', '/org/freedesktop/DBus', 'org.freedesktop.DBus.NameHasOwner', `string:${name}`], env);
    const m = /boolean\s+(true|false)/.exec(out);
    if (m) return m[1] === 'true';
  } catch {
    // no dbus-send: try gdbus
  }
  try {
    const out = await exec('gdbus', ['call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.NameHasOwner', name], env);
    const m = /\((true|false),?\)/.exec(out);
    if (m) return m[1] === 'true';
  } catch {
    // cannot tell
  }
  return null;
}

/**
 * Can this Linux desktop show a tray icon? HOSTCASTER_TRAY=on|off decides when set. A status notifier host on the
 * session bus (KDE, Ubuntu's GNOME, Xfce, Cinnamon, waybar...) = yes. GNOME or Pantheon without one = no (they show
 * tray icons only through an extension). Wayland without one = no. Other X11 desktops have a classic tray area.
 */
export async function linuxTraySupport({ env = process.env, hasOwner = busNameHasOwner } = {}) {
  const forced = String(env.HOSTCASTER_TRAY ?? '').trim().toLowerCase();
  if (['1', 'on', 'true', 'yes'].includes(forced)) return true;
  if (['0', 'off', 'false', 'no'].includes(forced)) return false;
  const watcher = await Promise.resolve(hasOwner(SNI_WATCHER, env)).catch(() => null);
  if (watcher === true) return true;
  const desktop = `${env.XDG_CURRENT_DESKTOP ?? ''}:${env.DESKTOP_SESSION ?? ''}`.toLowerCase();
  if (/gnome|pantheon/.test(desktop)) return false;
  if (String(env.XDG_SESSION_TYPE ?? '').toLowerCase() === 'wayland') return false;
  return Boolean(env.DISPLAY);
}

/** Show Host-Caster / Quit */
export function trayMenuTemplate({ onShow, onQuit }) {
  return [
    { label: 'Show Host-Caster', click: () => onShow() },
    { type: 'separator' },
    { label: 'Quit', click: () => onQuit() },
  ];
}

/**
 * The app icon as a macOS menu bar template: black where the logo is light (the waves and the dot), clear where it is
 * dark (its tile), so the menu bar tints it like the system's own icons. `bitmap` is BGRA or RGBA, changed in place.
 */
export function templatePixels(bitmap) {
  for (let i = 0; i + 3 < bitmap.length; i += 4) {
    const light = Math.max(bitmap[i], bitmap[i + 1], bitmap[i + 2]);
    const alpha = Math.round(bitmap[i + 3] * Math.min(1, Math.max(0, (light - 70) / 120)));
    bitmap[i] = 0;
    bitmap[i + 1] = 0;
    bitmap[i + 2] = 0;
    bitmap[i + 3] = alpha;
  }
  return bitmap;
}

/** the tray image from the first icon file that loads; null when none does (an empty image = an invisible icon) */
export function trayImageFrom(nativeImage, iconPaths, platform) {
  for (const path of iconPaths) {
    if (!path) continue;
    const base = nativeImage.createFromPath(path);
    if (!base.isEmpty()) return trayImage(nativeImage, base, platform);
  }
  return null;
}

function trayImage(nativeImage, base, platform) {
  if (platform === 'darwin') {
    const size = 36; // 18 pt at 2x
    const bitmap = templatePixels(Buffer.from(base.resize({ width: size, height: size, quality: 'best' }).toBitmap()));
    const img = nativeImage.createFromBitmap(bitmap, { width: size, height: size, scaleFactor: 2 });
    img.setTemplateImage(true);
    return img;
  }
  if (platform === 'win32') {
    // the notification area is 16 px at 100%: sharper representations for 150% and 200%
    const img = base.resize({ width: 16, height: 16, quality: 'best' });
    for (const scaleFactor of [1.5, 2]) {
      const px = Math.round(16 * scaleFactor);
      img.addRepresentation({ scaleFactor, width: px, height: px, buffer: base.resize({ width: px, height: px, quality: 'best' }).toPNG() });
    }
    return img;
  }
  return base.resize({ width: 64, height: 64, quality: 'best' });
}

/**
 * The tray icon. show()/hide() follow the setting; onShow brings the window back, onQuit quits for real.
 * iconPaths: tried in order (the packaged icon, then the one in the source tree for a run without staging); when none
 * loads, or the system refuses the icon, show() fails (false, `failed`): closing the window must not hide it then.
 */
export function createTray({ electron, platform = process.platform, iconPath, iconPaths, onShow, onQuit, log }) {
  const { Tray, Menu, nativeImage } = electron;
  const paths = iconPaths ?? [iconPath];
  let tray = null;
  let failed = false;
  return {
    get shown() {
      return tray !== null;
    },
    /** the last show() could not make the icon */
    get failed() {
      return failed;
    },
    /** true when the icon is there */
    show() {
      if (tray) return true;
      let made = null;
      try {
        const image = trayImageFrom(nativeImage, paths, platform);
        if (!image) throw new Error('no icon image for the tray');
        made = new Tray(image);
        made.setToolTip(TRAY_TOOLTIP);
        made.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate({ onShow, onQuit })));
        // Windows and Linux: a click on the icon opens the window (macOS opens the menu)
        if (platform !== 'darwin') made.on('click', () => onShow());
        tray = made;
        failed = false;
      } catch (err) {
        log?.warn?.(`tray: ${err.message}`);
        try {
          made?.destroy();
        } catch {
          // gone already
        }
        tray = null;
        failed = true;
      }
      return tray !== null;
    },
    hide() {
      tray?.destroy();
      tray = null;
      failed = false;
    },
    /**
     * Windows: the tray icon's own balloon (shown as a notification by Windows 10/11, also for a copy without a Start
     * menu shortcut, where an app notification is dropped). Resolves true once Windows says it showed.
     */
    balloon({ title, content, icon }, timeoutMs = 4000) {
      const t = tray;
      if (!t || platform !== 'win32' || typeof t.displayBalloon !== 'function') return Promise.resolve(false);
      return new Promise((resolve) => {
        let timer;
        const done = (ok) => {
          clearTimeout(timer);
          t.removeListener?.('balloon-show', shownNow);
          resolve(ok);
        };
        const shownNow = () => done(true);
        timer = setTimeout(() => done(false), timeoutMs);
        t.on('balloon-show', shownNow);
        try {
          t.displayBalloon({ title, content, iconType: icon ? 'custom' : 'info', ...(icon ? { icon } : {}) });
        } catch (err) {
          log?.warn?.(`tray balloon: ${err.message}`);
          done(false);
        }
      });
    },
  };
}

/**
 * What closing the window does: 'close' (it closes; the app quits when it was the last window) or 'hide' (it hides,
 * the music and sharing go on). quitting: a real quit is under way. sessionEnding: Windows asked whether the session
 * may end (sign-out, shutdown); it may still be cancelled, so it is its own flag and not `quitting`.
 * keepsRunning: "Keep running in the tray" is on AND the tray icon is really there.
 */
export function closeAction({ platform, quitting, sessionEnding, keepsRunning }) {
  if (quitting || sessionEnding) return 'close';
  // macOS: closing the window keeps the app going, like Music; Quit ends it
  if (platform === 'darwin') return 'hide';
  return keepsRunning ? 'hide' : 'close';
}

/**
 * The one-time "still running" notice. Windows: the tray balloon first (works without a Start menu shortcut), then an
 * app notification; elsewhere the notification. Resolves true only when one was really shown ('balloon-show' or the
 * notification's 'show'), so the caller marks it as shown only then.
 */
export async function showClosedNotice({ platform = process.platform, Notification, tray, iconPath, log, timeoutMs = 4000 }) {
  const notice = closedToTrayNotice(platform);
  if (platform === 'win32' && tray && (await tray.balloon({ title: notice.title, content: notice.body }, timeoutMs))) return true;
  try {
    if (!Notification || typeof Notification.isSupported !== 'function' || !Notification.isSupported()) return false;
    return await new Promise((resolve) => {
      const n = new Notification({ ...notice, silent: true, ...(iconPath ? { icon: iconPath } : {}) });
      const timer = setTimeout(() => resolve(false), timeoutMs);
      n.on('show', () => {
        clearTimeout(timer);
        resolve(true);
      });
      n.on('failed', (_e, error) => {
        clearTimeout(timer);
        log?.warn?.(`tray notice: ${error ?? 'failed'}`);
        resolve(false);
      });
      n.show();
    });
  } catch (err) {
    log?.warn?.(`tray notice: ${err.message}`);
    return false;
  }
}

/** The one-time note when the window first closes to the tray. */
export function closedToTrayNotice(platform = process.platform) {
  const where = platform === 'darwin' ? 'menu bar' : 'tray';
  return {
    title: 'Host-Caster is still running',
    body: `It keeps playing, and your other devices can play this computer's music. Open it from the ${where} icon; Quit there closes it.`,
  };
}
