import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { AUTOSTART_FILE, autostartDir, createAutostart, desktopEntry, execArg, launchCommand, readEntry } from '../main/autostart.js';
import { deviceName, fallbackDeviceName, isGenericHostname } from '../main/deviceName.js';
import { createSettings, DEFAULT_SETTINGS, TRAY_KEYS } from '../main/settings.js';
import { busNameHasOwner, closedToTrayNotice, createTray, linuxTraySupport, templatePixels, trayMenuTemplate } from '../main/tray.js';

const tmp = mkdtempSync(join(tmpdir(), 'hc-tray-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const freshHome = () => {
  const home = join(tmp, `home-${++n}`);
  mkdirSync(home, { recursive: true });
  return home;
};

describe('tray settings', () => {
  it('keep running in the tray is on by default, the notice not shown; both saved', () => {
    const file = join(tmp, 'settings', 'desktop-settings.json');
    const s = createSettings(file);
    assert.equal(s.get().keepInTray, true);
    assert.equal(s.get().trayNoticeShown, false);
    assert.equal(DEFAULT_SETTINGS.keepInTray, true);
    assert.deepEqual([...TRAY_KEYS].sort(), ['keepInTray', 'trayNoticeShown']);
    s.set({ keepInTray: false, trayNoticeShown: true, keepInTrayx: 1 });
    s.set({ keepInTray: 'no' });
    const again = createSettings(file);
    assert.equal(again.get().keepInTray, false);
    assert.equal(again.get().trayNoticeShown, true);
    assert.equal(again.get().chatgptPlan, false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
});

describe('open at sign-in, Linux (XDG autostart)', () => {
  it('writes ~/.config/autostart/host-caster.desktop with --hidden and removes it when off', () => {
    const home = freshHome();
    const a = createAutostart({ platform: 'linux', env: {}, home, execPath: '/opt/Host-Caster/host-caster', isPackaged: true });
    const file = join(home, '.config', 'autostart', AUTOSTART_FILE);
    assert.equal(a.available, true);
    assert.equal(a.file, file);
    assert.equal(a.get(), false);
    assert.equal(a.set(true), true);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /^\[Desktop Entry\]\nType=Application\n/);
    assert.match(text, /\nExec=\/opt\/Host-Caster\/host-caster --hidden\n/);
    assert.match(text, /\nTryExec=\/opt\/Host-Caster\/host-caster\n/);
    assert.match(text, /\nX-GNOME-Autostart-enabled=true\n/);
    assert.equal(a.get(), true);
    assert.equal(a.set(false), false);
    assert.equal(existsSync(file), false);
    assert.equal(a.set(false), false, 'off twice is fine');
  });

  it('points at the AppImage file itself (not its mount), and follows it when it moves', () => {
    const home = freshHome();
    const env = { APPIMAGE: '/home/me/Apps/Host-Caster-0.2.0.AppImage', XDG_CONFIG_HOME: join(home, 'cfg') };
    const a = createAutostart({ platform: 'linux', env, home, execPath: '/tmp/.mount_HostCaXYZ/host-caster', isPackaged: true });
    a.set(true);
    const file = join(home, 'cfg', 'autostart', AUTOSTART_FILE);
    assert.equal(a.file, file);
    assert.match(readFileSync(file, 'utf8'), /\nExec=\/home\/me\/Apps\/Host-Caster-0\.2\.0\.AppImage --hidden\n/);
    const moved = createAutostart({ platform: 'linux', env: { ...env, APPIMAGE: '/home/me/Host Caster/Host-Caster.AppImage' }, home, execPath: '/x', isPackaged: true });
    moved.refresh();
    assert.match(readFileSync(file, 'utf8'), /\nExec="\/home\/me\/Host Caster\/Host-Caster\.AppImage" --hidden\n/);
    // off stays off: refresh never brings it back
    moved.set(false);
    moved.refresh();
    assert.equal(existsSync(file), false);
  });

  it('a development run starts electron with its app folder', () => {
    assert.deepEqual(launchCommand({ env: {}, execPath: '/e/electron', appPath: '/src/stage', isPackaged: false }), ['/e/electron', '/src/stage']);
    assert.deepEqual(launchCommand({ env: {}, execPath: '/e/host-caster', appPath: '/x/app.asar', isPackaged: true }), ['/e/host-caster']);
  });

  it('quotes Exec= arguments by the Desktop Entry rules', () => {
    assert.equal(execArg('/opt/app'), '/opt/app');
    assert.equal(execArg('/home/me/My Apps/x'), '"/home/me/My Apps/x"');
    assert.equal(execArg('/a/$HOME/b'), '"/a/\\\\$HOME/b"');
    assert.equal(execArg('/a/100%/b'), '"/a/100%%/b"');
    assert.equal(execArg('/a/"q"/b'), '"/a/\\\\"q\\\\"/b"');
    assert.equal(execArg('/a\\b'), '"/a\\\\\\\\b"');
    assert.throws(() => execArg('/a\nb'));
    assert.match(desktopEntry(['/x y/app']), /\nExec="\/x y\/app" --hidden\n/);
  });

  it('an entry switched off elsewhere (Hidden=true, GNOME Tweaks) reads as off', () => {
    assert.equal(readEntry('[Desktop Entry]\nExec=/a --hidden\nHidden=true\n').enabled, false);
    assert.equal(readEntry('[Desktop Entry]\nExec=/a --hidden\nX-GNOME-Autostart-enabled=false\n').enabled, false);
    assert.equal(readEntry('[Desktop Entry]\nExec=/a --hidden\n').enabled, true);
    assert.equal(readEntry('[Other]\nExec=/a\n').enabled, false);
    const home = freshHome();
    const a = createAutostart({ platform: 'linux', env: {}, home, execPath: '/a', isPackaged: true });
    mkdirSync(autostartDir({}, home), { recursive: true });
    writeFileSync(a.file, '[Desktop Entry]\nExec=/a --hidden\nHidden=true\n');
    assert.equal(a.get(), false);
  });

  it('XDG_CONFIG_HOME is used only when absolute', () => {
    assert.equal(autostartDir({ XDG_CONFIG_HOME: 'relative' }, '/home/u'), '/home/u/.config/autostart');
    assert.equal(autostartDir({ XDG_CONFIG_HOME: '/c' }, '/home/u'), '/c/autostart');
  });
});

describe('open at sign-in, Windows and macOS (login items)', () => {
  const fakeApp = () => {
    const calls = [];
    let on = false;
    return {
      calls,
      setLoginItemSettings(s) {
        calls.push(s);
        on = s.openAtLogin;
      },
      getLoginItemSettings: () => ({ openAtLogin: on, wasOpenedAtLogin: true }),
    };
  };

  it('Windows: a Run entry for this executable with --hidden', () => {
    const app = fakeApp();
    const a = createAutostart({ platform: 'win32', app, execPath: 'C:\\Apps\\Host-Caster.exe', isPackaged: true });
    assert.equal(a.available, true);
    assert.equal(a.set(true), true);
    assert.deepEqual(app.calls[0], { openAtLogin: true, path: 'C:\\Apps\\Host-Caster.exe', args: ['--hidden'] });
    assert.equal(a.set(false), false);
    assert.equal(a.openedAtLogin(), false, 'Windows uses --hidden instead');
  });

  it('macOS: the login item; opened at login starts hidden', () => {
    const app = fakeApp();
    const a = createAutostart({ platform: 'darwin', app, isPackaged: true });
    assert.equal(a.set(true), true);
    assert.deepEqual(app.calls[0], { openAtLogin: true });
    assert.equal(a.openedAtLogin(), true);
    const dev = createAutostart({ platform: 'darwin', app, isPackaged: false });
    assert.equal(dev.available, false);
    assert.throws(() => dev.set(true));
    assert.equal(a.needsApproval(), false);
  });

  it('macOS 13+: an item waiting for approval reads as on, with the approval note', () => {
    const app = { setLoginItemSettings() {}, getLoginItemSettings: () => ({ openAtLogin: false, status: 'requires-approval' }) };
    const a = createAutostart({ platform: 'darwin', app, isPackaged: true });
    assert.equal(a.set(true), true);
    assert.equal(a.needsApproval(), true);
    const win = createAutostart({ platform: 'win32', app, execPath: 'C:\\x.exe', isPackaged: true });
    assert.equal(win.needsApproval(), false);
    assert.equal(createAutostart({ platform: 'linux', env: {}, home: freshHome(), execPath: '/a' }).needsApproval(), false);
  });
});

describe('tray', () => {
  it('Linux: a status notifier host means a tray; GNOME or Wayland without one means none', async () => {
    const owner = (v) => async () => v;
    assert.equal(await linuxTraySupport({ env: { HOSTCASTER_TRAY: 'off' }, hasOwner: owner(true) }), false);
    assert.equal(await linuxTraySupport({ env: { HOSTCASTER_TRAY: 'on' }, hasOwner: owner(false) }), true);
    assert.equal(await linuxTraySupport({ env: { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }, hasOwner: owner(true) }), true);
    assert.equal(await linuxTraySupport({ env: { XDG_CURRENT_DESKTOP: 'GNOME', DISPLAY: ':0' }, hasOwner: owner(false) }), false);
    assert.equal(await linuxTraySupport({ env: { XDG_CURRENT_DESKTOP: 'Pantheon', DISPLAY: ':0' }, hasOwner: owner(null) }), false);
    assert.equal(await linuxTraySupport({ env: { XDG_CURRENT_DESKTOP: 'sway', XDG_SESSION_TYPE: 'wayland' }, hasOwner: owner(false) }), false);
    assert.equal(await linuxTraySupport({ env: { XDG_CURRENT_DESKTOP: 'XFCE', DISPLAY: ':0' }, hasOwner: owner(false) }), true);
    assert.equal(await linuxTraySupport({ env: {}, hasOwner: owner(null) }), false, 'no display at all');
    assert.equal(await linuxTraySupport({ env: { DISPLAY: ':1' }, hasOwner: async () => Promise.reject(new Error('x')) }), true);
  });

  it('asks the session bus with dbus-send, then gdbus', async () => {
    const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' };
    const seen = [];
    const dbusSend = async (cmd, args) => {
      seen.push(cmd);
      if (cmd === 'dbus-send') return 'method return time=1 sender=org.freedesktop.DBus\n   boolean true\n';
      throw new Error('no');
    };
    assert.equal(await busNameHasOwner('org.kde.StatusNotifierWatcher', env, dbusSend), true);
    const gdbus = async (cmd) => {
      if (cmd === 'gdbus') return '(false,)\n';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    assert.equal(await busNameHasOwner('x', env, gdbus), false);
    assert.equal(await busNameHasOwner('x', env, async () => Promise.reject(new Error('no'))), null);
    assert.equal(await busNameHasOwner('x', {}, dbusSend), null, 'no session bus');
    assert.deepEqual(seen, ['dbus-send']);
  });

  it('Show Host-Caster / Quit; a click shows the window (not on macOS); hide removes it', () => {
    const made = [];
    class FakeTray {
      constructor(image) {
        this.image = image;
        this.handlers = {};
        made.push(this);
      }
      setToolTip(t) {
        this.tip = t;
      }
      setContextMenu(m) {
        this.menu = m;
      }
      on(e, fn) {
        this.handlers[e] = fn;
      }
      destroy() {
        this.destroyed = true;
      }
    }
    const image = { isEmpty: () => false, resize: () => image, toBitmap: () => Buffer.alloc(36 * 36 * 4), toPNG: () => Buffer.alloc(1), addRepresentation() {}, setTemplateImage() {} };
    const electron = {
      Tray: FakeTray,
      Menu: { buildFromTemplate: (t) => t },
      nativeImage: { createFromPath: () => image, createFromBitmap: () => image },
    };
    let shown = 0;
    let quit = 0;
    for (const platform of ['linux', 'win32', 'darwin']) {
      const tray = createTray({ electron, platform, iconPath: '/x.png', onShow: () => shown++, onQuit: () => quit++ });
      tray.show();
      tray.show();
      assert.equal(tray.shown, true);
      const t = made.at(-1);
      assert.equal(t.tip, 'Host-Caster');
      assert.deepEqual(
        t.menu.filter((i) => i.label).map((i) => i.label),
        ['Show Host-Caster', 'Quit'],
      );
      t.menu.find((i) => i.label === 'Quit').click();
      t.menu.find((i) => i.label === 'Show Host-Caster').click();
      assert.equal(typeof t.handlers.click, platform === 'darwin' ? 'undefined' : 'function');
      t.handlers.click?.();
      tray.hide();
      assert.equal(t.destroyed, true);
      assert.equal(tray.shown, false);
    }
    assert.equal(made.length, 3, 'show() twice makes one icon');
    assert.equal(quit, 3);
    assert.equal(shown, 3 + 2);
    assert.deepEqual(
      trayMenuTemplate({ onShow() {}, onQuit() {} }).map((i) => i.type ?? i.label),
      ['Show Host-Caster', 'separator', 'Quit'],
    );
    assert.match(closedToTrayNotice('win32').body, /tray icon/);
    assert.match(closedToTrayNotice('darwin').body, /menu bar icon/);
  });

  it('the macOS menu bar template keeps the light parts of the logo, black, and clears its dark tile', () => {
    const px = Buffer.from([26, 26, 29, 255, 255, 255, 255, 255, 54, 90, 255, 255, 255, 255, 255, 0]);
    templatePixels(px);
    assert.deepEqual([...px], [0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 0]);
  });
});

describe('device name', () => {
  it("the computer's own name, unless the system made it up", () => {
    assert.equal(deviceName({ hostname: 'studio-pc', platform: 'linux' }), 'studio-pc');
    assert.equal(deviceName({ hostname: 'Sams-MacBook-Pro.local', platform: 'darwin' }), 'Sams MacBook Pro');
    assert.equal(deviceName({ hostname: 'SAM-LAPTOP', platform: 'win32' }), 'SAM-LAPTOP');
    assert.equal(deviceName({ hostname: 'DESKTOP-4F2K9QX', platform: 'win32' }), 'Windows PC');
    assert.equal(deviceName({ hostname: 'localhost.localdomain', platform: 'linux' }), 'Linux PC');
    assert.equal(deviceName({ hostname: 'ubuntu', platform: 'linux' }), 'Linux PC');
    assert.equal(deviceName({ hostname: 'MacBook-Pro.local', platform: 'darwin' }), 'Mac');
    assert.equal(deviceName({ hostname: '3f9a2b7c1d4e', platform: 'linux' }), 'Linux PC');
    assert.equal(deviceName({ hostname: '', platform: 'linux' }), 'Linux PC');
    assert.equal(deviceName({ hostname: 'x'.repeat(80), platform: 'linux' }).length, 60);
    assert.equal(fallbackDeviceName('win32'), 'Windows PC');
    assert.equal(isGenericHostname('ip-10-0-0-12'), true);
    assert.equal(typeof deviceName(), 'string');
  });
});
