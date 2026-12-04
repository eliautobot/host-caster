// A remote song that did not play is logged (codes and timings, no titles): in the desktop app through the page log
// (desktop.log 'page: devices: ...' lines), elsewhere on the console with the [hostcaster] prefix.
import { afterEach, describe, expect, it, vi } from 'vitest';

const desktopLog = vi.fn();
vi.mock('../native/desktop', async (orig) => ({ ...(await orig<typeof import('../native/desktop')>()), desktop: { log: desktopLog }, isDesktop: true }));

const { logRemote, setRemoteLog } = await import('./remoteInfo');
const { startLinks, stopLinks } = await import('./stream');
const { createEmitter } = await import('../util/emitter');

afterEach(() => {
  stopLinks();
  desktopLog.mockReset();
  vi.restoreAllMocks();
});

function context() {
  const hubEvents = createEmitter<import('./types').DeviceHubEvents>();
  return {
    hub: {
      connected: true,
      me: 'me',
      iceServers: [],
      relay: false,
      online: () => true,
      signal: async () => true,
      sendBinary: () => true,
      on: (event: never, cb: never) => hubEvents.on(event, cb),
    },
    sharing: () => false,
    localSong: async () => undefined,
    localArt: async () => undefined,
    deviceName: () => undefined,
    isOnline: () => true,
  } as unknown as import('./link/context').LinkContext;
}

describe('the log of remote songs that did not play', () => {
  it('goes to the desktop log while the links run, and to the console otherwise', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    startLinks(context());
    logRemote('remote song 12345678/s1 failed: busy (link 3 ms direct, no head, 40 ms in all, 1 try, from byte 0)');
    expect(desktopLog).toHaveBeenCalledWith('warn', 'devices: remote song 12345678/s1 failed: busy (link 3 ms direct, no head, 40 ms in all, 1 try, from byte 0)');
    expect(warn).not.toHaveBeenCalled();
    stopLinks();
    logRemote('remote song 12345678/s1 failed: offline (no link after 2 ms)');
    expect(warn).toHaveBeenCalledWith('[hostcaster] devices: remote song 12345678/s1 failed: offline (no link after 2 ms)');
    setRemoteLog(undefined);
  });
});
