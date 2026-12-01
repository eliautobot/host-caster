// "Open Host-Caster when I sign in to this computer" (Settings, Desktop app; off by default). It starts in the tray
// (--hidden), so the music is ready for the person's other devices without a window popping up.
//   Windows: the system's login items (app.setLoginItemSettings: a Run entry for this executable with --hidden).
//   macOS:   the system's login items; the app asks app.getLoginItemSettings().wasOpenedAtLogin to start hidden.
//   Linux:   an XDG autostart entry, ~/.config/autostart/host-caster.desktop ($XDG_CONFIG_HOME/autostart), that starts
//            this AppImage (the file itself, not its temporary mount) or executable with --hidden; removed when off,
//            rewritten at start when the AppImage moved.
// No Electron imports (unit tested with node --test; the Electron `app` is passed in).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const AUTOSTART_FILE = 'host-caster.desktop';
export const HIDDEN_ARG = '--hidden';

export function autostartDir(env = process.env, home = homedir()) {
  const config = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config');
  return join(config, 'autostart');
}

/** What starts this app: the AppImage file itself, else the executable (a development run adds its app folder). */
export function launchCommand({ env = process.env, execPath, appPath, isPackaged }) {
  if (env.APPIMAGE && isAbsolute(env.APPIMAGE)) return [env.APPIMAGE];
  return isPackaged || !appPath ? [execPath] : [execPath, appPath];
}

/** One argument of Exec=, quoted by the Desktop Entry rules (quoting, then %% and the string escapes). */
export function execArg(arg) {
  const s = String(arg);
  if (/[\n\r\t]/.test(s)) throw new Error('A path with a line break cannot start at sign-in');
  const quoted = /^[A-Za-z0-9_@+=:,./-]+$/.test(s) ? s : `"${s.replace(/["`$\\]/g, (c) => `\\${c}`)}"`;
  return quoted.replace(/%/g, '%%').replace(/\\/g, '\\\\');
}

/** A plain string value of a .desktop file (TryExec=) */
const stringValue = (s) => String(s).replace(/\\/g, '\\\\');

/** The autostart entry for `command` (absolute path first). */
export function desktopEntry(command) {
  const exec = [...command, HIDDEN_ARG].map(execArg).join(' ');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=Host-Caster',
    'Comment=Starts Host-Caster in the tray, so your music plays and your other devices can play it',
    `Exec=${exec}`,
    ...(isAbsolute(command[0]) ? [`TryExec=${stringValue(command[0])}`] : []),
    'Icon=host-caster',
    'Terminal=false',
    'Categories=AudioVideo;Audio;',
    'X-GNOME-Autostart-enabled=true',
    'X-HostCaster-Autostart=1',
    '',
  ].join('\n');
}

/** { enabled, exec } of an autostart entry: Hidden=true or X-GNOME-Autostart-enabled=false switch it off. */
export function readEntry(text) {
  const values = {};
  let inEntry = false;
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('[')) inEntry = t === '[Desktop Entry]';
    else if (inEntry && t && !t.startsWith('#') && t.includes('=')) {
      const i = t.indexOf('=');
      values[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    }
  }
  const off = values.Hidden === 'true' || values['X-GNOME-Autostart-enabled'] === 'false';
  return { enabled: Boolean(values.Exec) && !off, exec: values.Exec ?? null };
}

/**
 * Open at sign-in for this platform. `app` is Electron's (Windows, macOS); Linux needs only the paths.
 * Returns { available, get(), set(on) -> boolean, refresh(), openedAtLogin(), needsApproval() }.
 */
export function createAutostart({ platform = process.platform, app, env = process.env, home = homedir(), execPath = process.execPath, appPath, isPackaged = true, log } = {}) {
  if (platform === 'linux') {
    const dir = autostartDir(env, home);
    const file = join(dir, AUTOSTART_FILE);
    let entry = null;
    try {
      entry = desktopEntry(launchCommand({ env, execPath, appPath, isPackaged }));
    } catch (err) {
      log?.warn?.(`autostart unavailable: ${err.message}`);
    }
    const read = () => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return null;
      }
    };
    const write = () => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, entry, { mode: 0o644 });
      renameSync(tmp, file);
    };
    const get = () => {
      const text = read();
      return text !== null && readEntry(text).enabled;
    };
    return {
      available: entry !== null,
      file,
      get,
      set(on) {
        if (on) {
          if (!entry) throw new Error('This computer cannot start Host-Caster at sign-in');
          write();
        } else if (existsSync(file)) {
          rmSync(file, { force: true });
        }
        return get();
      },
      /** the AppImage moved or the app was reinstalled elsewhere: point the entry at where it is now */
      refresh() {
        const text = read();
        if (!entry || text === null || !readEntry(text).enabled) return;
        if (readEntry(text).exec !== readEntry(entry).exec) {
          write();
          log?.info?.('autostart entry updated');
        }
      },
      openedAtLogin: () => false,
      needsApproval: () => false,
    };
  }

  if (platform === 'win32' || platform === 'darwin') {
    // Windows: the Run entry names this executable and --hidden (a development run adds its app folder first)
    const options = platform === 'win32' ? { path: execPath, args: [...(isPackaged || !appPath ? [] : [appPath]), HIDDEN_ARG] } : {};
    const available = platform === 'win32' || isPackaged;
    const settings = () => {
      try {
        return app.getLoginItemSettings(options) ?? {};
      } catch {
        return {};
      }
    };
    // macOS 13+: a new login item can wait for the person's approval in System Settings (it is on, not yet allowed)
    const needsApproval = () => platform === 'darwin' && settings().status === 'requires-approval';
    const get = () => Boolean(settings().openAtLogin) || needsApproval();
    return {
      available,
      get,
      set(on) {
        if (!available) throw new Error('This copy of Host-Caster cannot start at sign-in');
        app.setLoginItemSettings({ openAtLogin: Boolean(on), ...options });
        return get();
      },
      refresh() {},
      openedAtLogin: () => platform === 'darwin' && Boolean(settings().wasOpenedAtLogin),
      needsApproval,
    };
  }

  return { available: false, get: () => false, set: () => false, refresh() {}, openedAtLogin: () => false, needsApproval: () => false };
}
