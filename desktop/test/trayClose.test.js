import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { closeAction, createTray, showClosedNotice, trayImageFrom } from '../main/tray.js';

/** a nativeImage whose files are `files` (path -> loads); others load empty */
function images(files) {
  const img = (empty) => ({
    empty,
    isEmpty: () => empty,
    resize: () => img(empty),
    toBitmap: () => Buffer.alloc(36 * 36 * 4),
    toPNG: () => Buffer.alloc(1),
    addRepresentation() {},
    setTemplateImage() {},
  });
  return { createFromPath: (p) => img(!files.includes(p)), createFromBitmap: () => img(false) };
}

class FakeTray extends EventEmitter {
  static made = [];
  static refuse = false;
  constructor(image) {
    super();
    if (FakeTray.refuse) throw new Error('no tray here');
    this.image = image;
    this.balloons = [];
    FakeTray.made.push(this);
  }
  setToolTip() {}
  setContextMenu() {}
  destroy() {
    this.destroyed = true;
  }
  displayBalloon(opts) {
    this.balloons.push(opts);
    if (this.showsBalloons !== false) setTimeout(() => this.emit('balloon-show'), 1);
  }
}

const electron = (files) => ({ Tray: FakeTray, Menu: { buildFromTemplate: (t) => t }, nativeImage: images(files) });

describe('tray icon', () => {
  it('uses the first icon file that loads; with none, show() fails and nothing is made', () => {
    assert.equal(trayImageFrom(images(['/b.png']), ['/a.png', '/b.png'], 'linux')?.empty, false);
    assert.equal(trayImageFrom(images([]), ['/a.png', undefined], 'win32'), null);

    const before = FakeTray.made.length;
    const none = createTray({ electron: electron([]), platform: 'win32', iconPaths: ['/missing.png'], onShow() {}, onQuit() {} });
    assert.equal(none.show(), false);
    assert.equal(none.shown, false);
    assert.equal(none.failed, true);
    assert.equal(FakeTray.made.length, before, 'no invisible icon');

    const dev = createTray({ electron: electron(['/src/build/icon.png']), platform: 'win32', iconPaths: ['/stage/icon.png', '/src/build/icon.png'], onShow() {}, onQuit() {} });
    assert.equal(dev.show(), true);
    assert.equal(dev.shown, true);
    assert.equal(dev.failed, false);
    dev.hide();
  });

  it('a system that refuses the icon is a failure too, and hide() forgets it', () => {
    FakeTray.refuse = true;
    try {
      const t = createTray({ electron: electron(['/i.png']), platform: 'linux', iconPath: '/i.png', onShow() {}, onQuit() {} });
      assert.equal(t.show(), false);
      assert.equal(t.failed, true);
      t.hide();
      assert.equal(t.failed, false);
    } finally {
      FakeTray.refuse = false;
    }
  });
});

describe('closing the window', () => {
  const base = { platform: 'win32', quitting: false, sessionEnding: false, keepsRunning: true };
  it('hides to the tray only while the icon is there; a quit or an ending session closes it', () => {
    assert.equal(closeAction(base), 'hide');
    assert.equal(closeAction({ ...base, keepsRunning: false }), 'close', 'no icon (or the setting off): the window closes');
    assert.equal(closeAction({ ...base, quitting: true }), 'close');
    assert.equal(closeAction({ ...base, sessionEnding: true }), 'close');
    assert.equal(closeAction({ ...base, platform: 'darwin', keepsRunning: false }), 'hide');
    assert.equal(closeAction({ ...base, platform: 'darwin', quitting: true }), 'close');
  });

  it('a cancelled sign-out does not turn the tray off: the session flag is not the quit flag', () => {
    // during the query: closes; after it cleared (cancelled): hides again, as the setting says
    assert.equal(closeAction({ ...base, sessionEnding: true }), 'close');
    assert.equal(closeAction({ ...base, sessionEnding: false }), 'hide');
  });
});

describe('the one-time "still running" notice', () => {
  class FakeNotification extends EventEmitter {
    static supported = true;
    static behaviour = 'show';
    static made = [];
    static isSupported() {
      return FakeNotification.supported;
    }
    constructor(opts) {
      super();
      this.opts = opts;
      FakeNotification.made.push(this);
    }
    show() {
      const b = FakeNotification.behaviour;
      if (b === 'show') setTimeout(() => this.emit('show'), 1);
      if (b === 'failed') setTimeout(() => this.emit('failed', {}, 'no shortcut'), 1);
    }
  }

  it('Windows: the tray balloon, without an app notification', async () => {
    const tray = createTray({ electron: electron(['/i.png']), platform: 'win32', iconPath: '/i.png', onShow() {}, onQuit() {} });
    tray.show();
    FakeNotification.made = [];
    assert.equal(await showClosedNotice({ platform: 'win32', Notification: FakeNotification, tray, timeoutMs: 100 }), true);
    const t = FakeTray.made.at(-1);
    assert.equal(t.balloons.length, 1);
    assert.equal(t.balloons[0].title, 'Host-Caster is still running');
    assert.match(t.balloons[0].content, /tray icon/);
    assert.equal(FakeNotification.made.length, 0);
    tray.hide();
  });

  it('Windows: a balloon that never shows falls back to a notification; nothing shown = false (try again later)', async () => {
    const tray = createTray({ electron: electron(['/i.png']), platform: 'win32', iconPath: '/i.png', onShow() {}, onQuit() {} });
    tray.show();
    FakeTray.made.at(-1).showsBalloons = false;
    FakeNotification.behaviour = 'show';
    assert.equal(await showClosedNotice({ platform: 'win32', Notification: FakeNotification, tray, timeoutMs: 30 }), true);
    FakeNotification.behaviour = 'failed';
    assert.equal(await showClosedNotice({ platform: 'win32', Notification: FakeNotification, tray, timeoutMs: 30 }), false);
    FakeNotification.behaviour = 'silent';
    assert.equal(await showClosedNotice({ platform: 'win32', Notification: FakeNotification, tray, timeoutMs: 30 }), false);
    tray.hide();
  });

  it('elsewhere: the notification, true only once it showed; unsupported = false', async () => {
    FakeNotification.behaviour = 'show';
    assert.equal(await showClosedNotice({ platform: 'linux', Notification: FakeNotification, tray: undefined, timeoutMs: 30 }), true);
    assert.match(FakeNotification.made.at(-1).opts.body, /tray icon/);
    assert.equal(await showClosedNotice({ platform: 'darwin', Notification: FakeNotification, tray: undefined, timeoutMs: 30 }), true);
    assert.match(FakeNotification.made.at(-1).opts.body, /menu bar icon/);
    FakeNotification.supported = false;
    assert.equal(await showClosedNotice({ platform: 'linux', Notification: FakeNotification, tray: undefined, timeoutMs: 30 }), false);
    FakeNotification.supported = true;
  });
});
