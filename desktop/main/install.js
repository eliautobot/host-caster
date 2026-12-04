// "Update now" (Windows installer, Linux AppImage and .deb): the file for this computer from the release manifest
// (updates.js) is downloaded into <temp>/host-caster-update/<version>/ and its size and SHA-256 are checked against the
// manifest (download.js). That happens in the background as soon as an update is found ("Download updates by
// themselves", prepare) or at the person's click; either way the file is checked again right before it is installed,
// and it installs only when the person chooses Restart to update (Update now):
//   Windows (installed with the Setup): the installer runs silently over this install and starts the new version
//            (electron-builder NSIS: --updated /S --force-run), then this app quits, also out of the tray.
//   AppImage: the new AppImage replaces this one (written next to it under a temp name, synced, renamed over it: never a
//            half-written file) and starts once this one has quit. A folder that can't be written: saved to Downloads.
//   .deb:    the system's package installer opens the file; the person chooses Install or Upgrade (no sudo here).
// macOS (ad-hoc signed: it can't update itself safely) and the Windows zip keep the Download page.
// The data folder is never touched: only temp, the AppImage file (or Downloads) and the one-line marker in it that lets
// the new version say "Updated to x.y.z" once.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, chmod, constants, copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { downloadUpdate, REASONS, sha256File, UpdateError } from './download.js';
import { versionCode } from './updates.js';

export { MAX_DOWNLOAD, REASONS, UpdateError } from './download.js';

/** <temp>/host-caster-update/<version>/<file> */
export const UPDATE_DIR = 'host-caster-update';
/** in the data folder: { from, to, method, at }, written just before the install, read and removed at the next start */
export const MARKER = 'update-installed.json';
/**
 * electron-builder's NSIS installer (app-builder-lib 26.18: templates/nsis/installSection.nsh, common.nsh StartApp,
 * include/allowOnlyOneInstallerInstance.nsh): --updated = an update (waits for this app to quit, keeps the data, passes
 * --updated on to the app), /S = silent, --force-run = start the app after a silent install. The per-user installer
 * reuses the folder it was installed in (multiUser.nsh, InstallLocation).
 */
export const NSIS_ARGS = ['--updated', '/S', '--force-run'];
/** next to Host-Caster.exe in a copy installed by the Setup (common.nsh UNINSTALL_FILENAME); the zip has none */
export const UNINSTALLER = 'Uninstall Host-Caster.exe';
/** dpkg's file list for the .deb (packageName in electron-builder.config.cjs) */
export const DPKG_LIST = '/var/lib/dpkg/info/host-caster.list';
const APPIMAGE_TEMP = '.host-caster-update-';
/** an AppImage that waits this long for the old one to quit starts anyway */
const RELAUNCH_WAIT_S = 60;
/** the .deb marker waits this long for the person to finish in the system's installer */
const PENDING_MARKER_MS = 14 * 24 * 60 * 60 * 1000;

const EXT = { windows: '.exe', appimage: '.AppImage', deb: '.deb' };

const pathOf = (url) => {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return '';
  }
};

/** This copy can update itself (installed with the Windows Setup, an AppImage, the .deb), whatever the release. */
export function updatesItself({ platform = process.platform, env = process.env, execPath = process.execPath, isPackaged = true, exists = existsSync } = {}) {
  if (!isPackaged) return false;
  if (platform === 'win32') return exists(join(dirname(execPath), UNINSTALLER));
  if (platform === 'linux') return Boolean(env.APPIMAGE) || env.HOSTCASTER_INSTALLED_FROM === 'deb' || (execPath.startsWith('/opt/') && exists(DPKG_LIST));
  return false;
}

/**
 * How this copy updates itself: 'windows' (installed with the Setup), 'appimage' (runs as an AppImage), 'deb'
 * (installed from the .deb) or undefined = the Download page (macOS, the Windows zip, a run from source, a release
 * without a size and SHA-256 for this computer's file).
 */
export function installMethod(
  update,
  { platform = process.platform, env = process.env, execPath = process.execPath, isPackaged = true, exists = existsSync } = {},
) {
  if (!update?.file || !update.sha256 || !update.size || !isPackaged) return undefined;
  let method;
  if (platform === 'win32') {
    if (update.file.startsWith('windows-') && exists(join(dirname(execPath), UNINSTALLER))) method = 'windows';
  } else if (platform === 'linux') {
    if (env.APPIMAGE) method = update.file.endsWith('-appimage') ? 'appimage' : undefined;
    // HOSTCASTER_INSTALLED_FROM=deb: tests run an unpacked .deb as if dpkg had installed it
    else if (update.file.endsWith('-deb') && (env.HOSTCASTER_INSTALLED_FROM === 'deb' || (execPath.startsWith('/opt/') && exists(DPKG_LIST)))) method = 'deb';
  }
  // the file must be what the method runs (a Setup .exe, an .AppImage, a .deb)
  return method && pathOf(update.url).endsWith(EXT[method]) ? method : undefined;
}

/** The file's name in the download folder: the release's own name when it is a plain one. */
export function updateFileName(update, method) {
  const name = basename(pathOf(update.url));
  if (/^[A-Za-z0-9][A-Za-z0-9._+-]{0,150}$/.test(name) && name.endsWith(EXT[method])) return name;
  return `Host-Caster-${safeVersion(update.version)}${EXT[method]}`;
}

const safeVersion = (v) => (/^[0-9A-Za-z.+-]{1,40}$/.test(String(v)) && !String(v).includes('..') ? String(v) : 'next');

/** The folder one version downloads into. */
export const downloadDir = (tempDir, version) => join(tempDir, UPDATE_DIR, safeVersion(version));

/** <temp>/host-caster-update is a real folder of this person's (not a link someone else put in a shared /tmp). */
async function ownFolder(path, platform) {
  const st = await lstat(path);
  return st.isDirectory() && (platform === 'win32' || !process.getuid || st.uid === process.getuid());
}

/**
 * Makes <temp>/host-caster-update for this person only (mode 700): Linux's /tmp is shared, and nobody else may put or
 * swap a file in it between the check and the install. One that belongs to someone else (or is a link) is refused.
 */
export async function privateUpdateRoot(tempDir, platform = process.platform) {
  const root = join(tempDir, UPDATE_DIR);
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await ownFolder(root, platform))) throw new UpdateError('disk', 'the temp folder is not ours');
    if (platform !== 'win32' && ((await stat(root)).mode & 0o077) !== 0) await chmod(root, 0o700);
  } catch (err) {
    throw err instanceof UpdateError ? err : new UpdateError('disk', err?.code);
  }
  return root;
}

/** Starts a detached program; resolves once it runs (rejects when it can't be started). */
function startDetached(spawnImpl, cmd, args, options) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(cmd, args, { detached: true, stdio: 'ignore', ...options });
    } catch (err) {
      reject(err);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve(child);
    });
  });
}

/** Windows: the installer, silently, over this install (it waits for this app to quit, then starts the new one). */
export async function runWindowsInstaller(file, { spawn = nodeSpawn } = {}) {
  try {
    await startDetached(spawn, file, NSIS_ARGS, { windowsHide: false });
  } catch (err) {
    throw new UpdateError('start', err?.code ?? err?.message);
  }
}

const fsyncPath = async (path) => {
  const fh = await open(path, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
};

const NOT_WRITABLE = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOENT']);

/**
 * AppImage: the new file replaces the running one in one step: copied next to it under a temp name, synced, the
 * permissions of the old file kept (at least 755), checked again, renamed over it. The running copy keeps its open
 * file, so nothing breaks until it quits. A folder Host-Caster can't write to (or a read-only disk): the new AppImage
 * goes to Downloads instead and the old one stays as it was.
 * @returns {Promise<{ replaced: string } | { saved: string }>}
 */
export async function swapAppImage({ file, target, sha256, downloadsDir }) {
  const dir = dirname(target);
  const tmp = join(dir, `${APPIMAGE_TEMP}${process.pid}.AppImage`);
  let mode = 0o755;
  try {
    mode = ((await stat(target)).mode & 0o777) | 0o755;
    await access(dir, constants.W_OK);
    await copyFile(file, tmp);
    await chmod(tmp, mode);
    await fsyncPath(tmp);
    if ((await sha256File(tmp)) !== sha256) throw new UpdateError('hash');
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    if (err instanceof UpdateError) throw err;
    if (!NOT_WRITABLE.has(err?.code)) throw new UpdateError('disk', err?.code);
    return { saved: await saveToDownloads({ file, downloadsDir, mode }) };
  }
  await fsyncPath(dir).catch(() => {});
  return { replaced: target };
}

/** A copy in Downloads (complete or not at all), ready to open. */
export async function saveToDownloads({ file, downloadsDir, mode = 0o755 }) {
  if (!downloadsDir) throw new UpdateError('disk', 'no Downloads folder');
  const out = join(downloadsDir, basename(file));
  const part = `${out}.part`;
  try {
    await mkdir(downloadsDir, { recursive: true });
    await copyFile(file, part);
    await chmod(part, mode);
    await fsyncPath(part);
    await rename(part, out);
    return out;
  } catch (err) {
    await rm(part, { force: true }).catch(() => {});
    throw new UpdateError('disk', err?.code);
  }
}

/** The AppImage runtime's variables and the old mount's paths: the new AppImage must not use the old one's files. */
export function cleanAppImageEnv(env) {
  const out = { ...env };
  const mount = env.APPDIR;
  for (const k of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD']) delete out[k];
  if (mount) {
    for (const [k, v] of Object.entries(out)) {
      if (typeof v !== 'string' || !v.includes(mount)) continue;
      const kept = v.split(':').filter((p) => p && p !== mount && !p.startsWith(`${mount}/`));
      if (kept.length) out[k] = kept.join(':');
      else delete out[k];
    }
  }
  return out;
}

/**
 * The relauncher's script. First it closes every file it got from this app (Chromium keeps some open without
 * close-on-exec, e.g. the data folder's database files; spawn passes them on), so the new version starts clean; dash
 * can close only 3-9, bash all of them. Then it waits for this app's pid to go (at most a minute) and starts the new one.
 */
export const RELAUNCH_SCRIPT = [
  'pid=$1; app=$2; shift 2',
  'for f in /proc/$$/fd/*; do n=${f##*/}; case $n in [3-9]) eval "exec $n>&-";; [1-9][0-9]*) [ -n "$BASH_VERSION" ] && eval "exec $n>&-";; esac; done',
  `i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt ${RELAUNCH_WAIT_S * 5} ]; do sleep 0.2; i=$((i+1)); done`,
  'sleep 0.5; exec "$app" "$@"',
].join('\n');

/**
 * Starts the new AppImage once this process has gone: its window, IndexedDB and single-instance lock are free by then.
 * `args` = how this one was started (e.g. --no-sandbox).
 */
export async function relaunchAppImage({ target, args = [], pid = process.pid, env = process.env, spawn = nodeSpawn, exists = existsSync }) {
  const shell = exists('/bin/bash') ? '/bin/bash' : '/bin/sh';
  try {
    await startDetached(spawn, shell, ['-c', RELAUNCH_SCRIPT, 'host-caster-update', String(pid), target, ...args], {
      env: cleanAppImageEnv(env),
      cwd: dirname(target),
    });
  } catch (err) {
    throw new UpdateError('start', err?.code ?? err?.message);
  }
}

/**
 * .deb: the system's package installer opens the file (xdg-open; HOSTCASTER_XDG_OPEN names another program, tests).
 * xdg-open hands the file over and exits; an exit code other than 0 means nothing could open it.
 */
export async function openWithSystemInstaller(file, { env = process.env, spawn = nodeSpawn, waitMs = 10_000 } = {}) {
  const cmd = env.HOSTCASTER_XDG_OPEN || 'xdg-open';
  let child;
  try {
    child = await startDetached(spawn, cmd, [file], { env: cleanAppImageEnv(env) });
  } catch (err) {
    throw new UpdateError('opener', err?.code ?? err?.message);
  }
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(0), waitMs);
    timer.unref?.();
    child.once('exit', (c) => {
      clearTimeout(timer);
      resolve(c ?? 0);
    });
  });
  if (code !== 0) throw new UpdateError('opener', `exit ${code}`);
}

// ---- the marker: "Updated to x.y.z" once -----------------------------------------------------------------------------

export async function writeMarker(userData, { from, to, method }) {
  await writeFile(join(userData, MARKER), `${JSON.stringify({ from, to, method, at: Date.now() })}\n`);
}

export const removeMarker = (userData) => rm(join(userData, MARKER), { force: true }).catch(() => {});

/**
 * At start: the version this app was just updated to (once), else undefined. A marker for a newer version than this
 * one waits while the person may still finish it (the .deb in the system's installer, an AppImage saved to Downloads),
 * at most 14 days; every other marker is removed.
 */
export async function takeMarker(userData, current, now = Date.now()) {
  let m;
  try {
    m = JSON.parse(await readFile(join(userData, MARKER), 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') await removeMarker(userData);
    return undefined;
  }
  const to = typeof m?.to === 'string' ? m.to : '';
  const pending = versionCode(to) > versionCode(current) && ['deb', 'saved'].includes(m.method) && now - Number(m.at) < PENDING_MARKER_MS;
  if (pending) return undefined;
  await removeMarker(userData);
  return to && to === current ? { version: to, ...(typeof m.from === 'string' ? { from: m.from } : {}) } : undefined;
}

/**
 * At start (and later, for files a running installer still held): the download folders, and an AppImage temp file
 * that a crash left next to the AppImage. `keep` = the folder of an update that is on its way; `current` (a
 * versionCode) keeps the folders of newer versions too: a download made before this start (complete or not) is used
 * again instead of starting over. Folders of this version or older go.
 */
export async function cleanup({ tempDir, appImage, keep, current, platform = process.platform } = {}) {
  const root = join(tempDir, UPDATE_DIR);
  // never through a link or into someone else's folder
  const ours = await ownFolder(root, platform).catch(() => false);
  const entries = ours ? await readdir(root).catch(() => []) : [];
  let kept = 0;
  for (const e of entries) {
    const path = join(root, e);
    if (path === keep || (current && versionCode(e) > current)) kept++;
    else await rm(path, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
  if (!kept && ours) await rm(root, { recursive: true, force: true }).catch(() => {});
  if (appImage) {
    const dir = dirname(appImage);
    for (const e of await readdir(dir).catch(() => [])) {
      if (e.startsWith(APPIMAGE_TEMP) && e.endsWith('.AppImage')) await rm(join(dir, e), { force: true }).catch(() => {});
    }
  }
}

// ---- the whole "Update now" ----------------------------------------------------------------------------------------

/**
 * The state the page shows: idle, downloading (received/total bytes), verifying ("Checking the file"), ready (downloaded
 * and checked in the background: Restart to update), restarting (the new version starts by itself), saved (path: an
 * AppImage in Downloads to open), opened (path: the .deb in the system's installer), failed (code, message; the page
 * offers Try again and Download instead). `background: true` = the download nobody clicked for (prepare).
 */
export function createInstaller(opts) {
  const {
    version,
    tempDir,
    userData,
    downloadsDir,
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    isPackaged = true,
    exists = existsSync,
    spawn = nodeSpawn,
    /** the AppImage's own arguments for the new one (main.js: without links and --hidden) */
    relaunchArgs = () => [],
    quit,
    onState,
    log,
    progressEveryMs = 250,
  } = opts;
  let state = { phase: 'idle' };
  /** Update now (Restart to update) is running */
  let installing = false;
  /** the background download: { version, promise, abort } */
  let preparing;
  /** the file the background download got ready */
  let readyFile;
  let lastSent = 0;
  const set = (next, { force = true } = {}) => {
    state = next;
    const now = Date.now();
    if (!force && now - lastSent < progressEveryMs) return;
    lastSent = now;
    onState?.(state);
  };
  const method = (update) => installMethod(update, { platform, env, execPath, isPackaged, exists });

  /**
   * The update's file in its download folder, checked (size and SHA-256): one already there (the background download,
   * or one from before this start) is checked again and used; else it is downloaded, going on from what an earlier try
   * left. Its progress is `background` until the person chose Update now.
   */
  async function fetchFile(update, how, { background = false, signal } = {}) {
    const base = { version: update.version, method: how };
    const tag = () => (background && !installing ? { background: true } : {});
    await privateUpdateRoot(tempDir, platform);
    const dir = downloadDir(tempDir, update.version);
    const file = join(dir, updateFileName(update, how));
    if ((await stat(file).catch(() => undefined))?.size === update.size) {
      set({ ...base, ...tag(), phase: 'verifying' });
      if ((await sha256File(file).catch(() => '')) === update.sha256) return file;
      await rm(file, { force: true }).catch(() => {});
    }
    set({ ...base, ...tag(), phase: 'downloading', received: 0, total: update.size });
    return downloadUpdate({
      url: update.url,
      sha256: update.sha256,
      size: update.size,
      dir,
      name: updateFileName(update, how),
      fetch: opts.fetch,
      followRedirects: opts.followRedirects,
      keepPart: true,
      signal,
      retryDelaysMs: opts.retryDelaysMs,
      onRetry: (attempt, received) => {
        log?.warn(`update: the connection dropped at ${received} bytes, trying again (${attempt})`);
        set({ ...base, ...tag(), phase: 'downloading', received, total: update.size, retry: attempt }, { force: true });
      },
      onProgress: (received, total) => set({ ...base, ...tag(), phase: 'downloading', received, total }, { force: received === total }),
      onVerify: () => set({ ...base, ...tag(), phase: 'verifying' }),
    });
  }

  /** the other versions' download folders (a newer release replaced the one downloaded before) */
  async function dropOtherDownloads(keep) {
    const root = join(tempDir, UPDATE_DIR);
    for (const e of await readdir(root).catch(() => [])) {
      if (join(root, e) !== keep) await rm(join(root, e), { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
  }

  /**
   * Downloads and checks the update in the background, without installing it ("Download updates by themselves"): the
   * page then says it is ready and Restart to update installs it at once. Quiet when this computer can't update itself
   * or Update now already runs; one at a time. Resolves the state once it is done (ready, failed or idle when stopped).
   */
  function prepare(update) {
    const how = method(update);
    if (!how || installing) return Promise.resolve(state);
    if (preparing) return preparing.version === update.version ? preparing.promise : Promise.resolve(state);
    // already done for this version: ready (checked once; Update now checks it again), or handed over (the .deb opened
    // in the system's installer, the AppImage saved to Downloads)
    if (state.version === update.version && ['ready', 'saved', 'opened', 'restarting'].includes(state.phase)) {
      if (state.phase !== 'ready' || readyFile === join(downloadDir(tempDir, update.version), updateFileName(update, how))) return Promise.resolve(state);
    }
    const base = { version: update.version, method: how };
    const ctrl = new AbortController();
    const promise = (async () => {
      try {
        log?.info(`update: downloading ${update.version} in the background (${how})`);
        const file = await fetchFile(update, how, { background: true, signal: ctrl.signal });
        readyFile = file;
        await dropOtherDownloads(dirname(file));
        log?.info(`update: ${update.version} downloaded and checked, ready to install`);
        if (!installing) set({ ...base, phase: 'ready' });
      } catch (err) {
        const e = err instanceof UpdateError ? err : new UpdateError('start', err?.message);
        if (ctrl.signal.aborted) {
          log?.info('update: the background download was stopped');
          if (!installing) set({ phase: 'idle' });
        } else {
          log?.warn(`update: the background download failed: ${e.code}${e.detail ? ` (${e.detail})` : ''}`);
          if (!installing) set({ ...base, background: true, phase: 'failed', code: e.code, message: e.message });
        }
      } finally {
        preparing = undefined;
      }
      return state;
    })();
    preparing = { version: update.version, promise, abort: () => ctrl.abort() };
    return promise;
  }

  async function install(update) {
    if (installing) return state;
    const how = method(update);
    if (!how) {
      set({ phase: 'failed', version: update?.version, code: 'no_method', message: REASONS.no_method });
      return state;
    }
    installing = true;
    let marked = false;
    const base = { version: update.version, method: how };
    try {
      if (preparing) {
        // the background download is on its way: Update now waits for it (its progress shows) instead of starting over
        if (state.background) {
          const { background: _bg, ...rest } = state;
          set(rest);
        }
        await preparing.promise;
      }
      log?.info(`update: installing ${update.version} (${how})`);
      const file = await fetchFile(update, how);
      log?.info(`update: ${update.version} checked (size and SHA-256)`);
      // before the install: the new version reads it at its start
      await writeMarker(userData, { from: version, to: update.version, method: how });
      marked = true;
      if (how === 'windows') {
        await runWindowsInstaller(file, { spawn });
        set({ ...base, phase: 'restarting' });
        quit();
      } else if (how === 'appimage') {
        const r = await swapAppImage({ file, target: env.APPIMAGE, sha256: update.sha256, downloadsDir });
        if (r.saved) {
          log?.info('update: AppImage folder not writable, saved to Downloads');
          // the person opens it later: the marker waits for that
          await writeMarker(userData, { from: version, to: update.version, method: 'saved' }).catch(() => {});
          set({ ...base, phase: 'saved', path: r.saved });
        } else {
          marked = false; // replaced: the new version is what starts next, whatever happens now
          await relaunchAppImage({ target: r.replaced, args: relaunchArgs(), env, spawn }).catch((err) => {
            throw new UpdateError('relaunch', err?.detail ?? err?.message);
          });
          set({ ...base, phase: 'restarting' });
          quit();
        }
      } else {
        await openWithSystemInstaller(file, { env, spawn });
        set({ ...base, phase: 'opened', path: file });
      }
      log?.info(`update: ${update.version} ${state.phase}`);
    } catch (err) {
      const e = err instanceof UpdateError ? err : new UpdateError('start', err?.message);
      log?.warn(`update failed: ${e.code}${e.detail ? ` (${e.detail})` : ''}`);
      if (marked) await removeMarker(userData);
      set({ ...base, phase: 'failed', code: e.code, message: e.message });
    } finally {
      installing = false;
    }
    return state;
  }

  return {
    method,
    /** Update now works on this computer (Settings shows "Download updates by themselves") */
    updatesItself: updatesItself({ platform, env, execPath, isPackaged, exists }),
    prepare,
    install,
    /** stops the background download (its bytes stay for the next try); Update now is not stopped */
    stopPreparing: () => preparing?.abort(),
    get state() {
      return state;
    },
    get busy() {
      return installing || Boolean(preparing);
    },
    /** download folders left over: this version's and older ones (newer ones and the one on its way stay) */
    cleanup: () =>
      cleanup({
        tempDir,
        appImage: platform === 'linux' ? env.APPIMAGE : undefined,
        keep: preparing ? downloadDir(tempDir, preparing.version) : undefined,
        current: versionCode(version),
        platform,
      }),
  };
}
