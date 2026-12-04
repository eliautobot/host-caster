// The page's only way into the desktop app (sandboxed preload, context isolation): window.hostcasterDesktop.
// No Node and no raw IPC reach the page; every call is a fixed channel the main process checks.
const { contextBridge, ipcRenderer } = require('electron');

const boot = ipcRenderer.sendSync('desktop:boot');

const listen = (channel) => (cb) => {
  const h = (_e, value) => cb(value);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

/** Just the bytes of a chunk: a view into a larger buffer would send the whole buffer over IPC. */
const ownBytes = (b) => {
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  if (!ArrayBuffer.isView(b)) return null;
  const u8 = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? u8 : u8.slice();
};

if (boot) {
  contextBridge.exposeInMainWorld(
    'hostcasterDesktop',
    Object.freeze({
      version: boot.version,
      platform: boot.platform,
      arch: boot.arch,
      defaultServer: boot.defaultServer,
      site: boot.site,
      helper: Object.freeze({ url: boot.helper.url, token: boot.helper.token }),
      openExternal: (url) => ipcRenderer.invoke('desktop:open-external', String(url)),
      launchLinks: () => ipcRenderer.invoke('desktop:launch-links'),
      onDeepLink: listen('desktop:deeplink'),
      windowState: () => ipcRenderer.invoke('desktop:window-state'),
      onWindowState: listen('desktop:window-state'),
      getSettings: () => ipcRenderer.invoke('desktop:settings'),
      setSettings: (patch) => ipcRenderer.invoke('desktop:settings-set', patch),
      onSettings: listen('desktop:settings'),
      checkForUpdate: () => ipcRenderer.invoke('desktop:update-check'),
      lastUpdate: () => ipcRenderer.invoke('desktop:update-last'),
      snoozeUpdate: () => ipcRenderer.invoke('desktop:update-snooze'),
      openUpdate: () => ipcRenderer.invoke('desktop:update-open'),
      // Update now (desktop 0.1.13+): download, check, install; its progress; "Updated to x.y.z" once after the update
      installUpdate: () => ipcRenderer.invoke('desktop:update-install'),
      updateInstallState: () => ipcRenderer.invoke('desktop:update-install-state'),
      onUpdateInstall: listen('desktop:update-install'),
      takeUpdated: () => ipcRenderer.invoke('desktop:update-installed'),
      music: {
        folders: () => ipcRenderer.invoke('desktop:music-folders'),
        suggested: () => ipcRenderer.invoke('desktop:music-suggested'),
        addFolder: (path) => ipcRenderer.invoke('desktop:music-add', path == null ? undefined : String(path)),
        removeFolder: (id) => ipcRenderer.invoke('desktop:music-remove', String(id)),
        scan: () => ipcRenderer.invoke('desktop:music-scan'),
        // 0.1.18: the scan with what could not be read right now; a folder that moved
        scanReport: () => ipcRenderer.invoke('desktop:music-scan-report'),
        relocateFolder: (id) => ipcRenderer.invoke('desktop:music-relocate', String(id)),
      },
      // 0.1.18: a line in the app's log (logs/desktop.log), e.g. what a music folder look changed in the library
      log: (level, message) => ipcRenderer.send('desktop:log', String(level), String(message)),
      onUpdate: listen('desktop:update'),
      // songs from the person's other devices: the media element's range requests for app://host-caster/_remote/...
      // come in as onRequest; the page answers with head, chunks (Uint8Array, no base64) and end or fail
      // (main/remoteStream.js)
      remote: Object.freeze({
        onRequest: listen('hc:remote'),
        head: (req, info) =>
          ipcRenderer.send('hc:remote:head', String(req), {
            total: Number(info?.total),
            start: Number(info?.start),
            end: Number(info?.end),
            mime: String(info?.mime ?? ''),
          }),
        chunk: (req, bytes) => ipcRenderer.send('hc:remote:chunk', String(req), ownBytes(bytes)),
        end: (req) => ipcRenderer.send('hc:remote:end', String(req)),
        fail: (req, code, message) => ipcRenderer.send('hc:remote:fail', String(req), String(code ?? ''), String(message ?? '')),
        onConsumed: listen('hc:remote:consumed'),
        onCancel: listen('hc:remote:cancel'),
      }),
      // "Keep running in the tray when I close the window", "Open Host-Caster when I sign in to this computer"
      tray: Object.freeze({
        get: () => ipcRenderer.invoke('desktop:tray'),
        set: (patch) => ipcRenderer.invoke('desktop:tray-set', patch),
      }),
      /** the name this computer suggests in Your devices ("Linux PC", or the computer's own name) */
      deviceName: () => boot.deviceName,
    }),
  );
}
