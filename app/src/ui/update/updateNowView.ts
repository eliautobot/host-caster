// What the update card says and offers in the desktop app (the notice and Settings, Desktop app): Update now where this
// computer can update itself (desktop/main/install.js), the background download and Restart to update once it is
// ready, its progress, and what to do when it can't. No React: unit tested.
import type { DesktopUpdate, DesktopUpdateInstall } from '@/core/native';
import { formatBytes } from '@/core/library/text';

export interface UpdateNowView {
  /** Update now is offered on this computer (else Download only) */
  offered: boolean;
  /** the Update now button can be pressed (not while it runs, not during a call) */
  canStart: boolean;
  /** on its way: downloading, checking the file, restarting */
  busy: boolean;
  /** 0-100 while downloading */
  percent?: number;
  /** the state in a sentence: progress, checking, restarting, saved, opened, failed, finish the call first */
  line?: string;
  tone: 'neutral' | 'success' | 'error';
  /** failed: Try again (Update now again) and Download instead */
  failed: boolean;
  /** "Download" next to Update now, "Download instead" after a failure; the only button without Update now */
  downloadLabel: 'Download' | 'Download instead';
  /** the main button: Update now, Try again, or (downloaded and checked in the background) Restart to update / Install */
  startLabel: 'Update now' | 'Try again' | 'Restart to update' | 'Install';
  /** downloaded and checked in the background ("Download updates by themselves"): it installs at once */
  ready: boolean;
  /** the background download is on its way (nobody clicked): Update now and Later stay, Update now waits for it */
  quiet: boolean;
  /** Later can be offered (not while it runs, not for a required update) */
  later: boolean;
  /** what Update now (or Download) does, and that the person's things stay */
  hint: string;
  /** the .deb: the same install from a terminal */
  command?: string;
}

const KEEPS = 'Your stations, hosts, library and sign-in stay.';

export const DOWNLOAD_HINT = 'Download opens the download page in your browser. Install it over this version: your stations, hosts and sign-in stay.';

/** What Update now does on this computer. */
export function updateNowHint(install: DesktopUpdate['install'], size?: number): string {
  const sized = size ? ` (${formatBytes(size)})` : '';
  if (install === 'deb') return `Update now downloads it${sized}, checks it and opens your system's installer. ${KEEPS}`;
  return `Update now downloads it${sized}, checks it and restarts Host-Caster with the new version. ${KEEPS}`;
}

/** What the button does once the background download got the update ready. */
export function readyHint(install: DesktopUpdate['install']): string {
  if (install === 'deb') return `Install opens your system's installer with it. ${KEEPS}`;
  return `Restart to update installs it and restarts Host-Caster in a few seconds. ${KEEPS}`;
}

export const QUIET_HINT = `It's downloading in the background. Update now installs it as soon as the download is done. ${KEEPS}`;

export const CALL_FIRST = 'Finish your call first: updating restarts Host-Caster.';

/**
 * The card for `update` with Update now's state `install` (only a state for this version counts; "restarting" also
 * without an update). `callLive` = a call is on: Update now waits.
 */
export function updateNowView({
  update,
  install,
  callLive = false,
}: {
  update?: DesktopUpdate;
  install?: DesktopUpdateInstall;
  callLive?: boolean;
}): UpdateNowView {
  const offered = Boolean(update?.install);
  const st = install && install.phase !== 'idle' && (!update || !install.version || install.version === update.version) ? install : undefined;
  // the background download: on its way without anyone's click, so the card stays calm and Update now stays pressable
  const quiet = Boolean(st?.background) && (st?.phase === 'downloading' || st?.phase === 'verifying');
  const busy = (!quiet && (st?.phase === 'downloading' || st?.phase === 'verifying')) || st?.phase === 'restarting';
  const failed = st?.phase === 'failed' && st.code !== 'no_update';
  const ready = st?.phase === 'ready' && offered;
  const view: UpdateNowView = {
    offered,
    canStart: offered && !busy && !callLive,
    busy,
    tone: 'neutral',
    failed,
    downloadLabel: failed ? 'Download instead' : 'Download',
    startLabel: failed ? 'Try again' : ready ? (update?.install === 'deb' ? 'Install' : 'Restart to update') : 'Update now',
    ready,
    quiet,
    later: !busy && !update?.required,
    hint: !offered ? DOWNLOAD_HINT : ready ? readyHint(update?.install) : quiet ? QUIET_HINT : updateNowHint(update?.install, update?.size),
  };
  switch (st?.phase) {
    case 'downloading': {
      const total = st.total ?? update?.size ?? 0;
      const received = Math.min(st.received ?? 0, total || Infinity);
      view.percent = total > 0 ? Math.floor((received / total) * 100) : 0;
      const what = quiet ? 'Downloading in the background' : 'Downloading';
      view.line = total > 0 ? `${what}: ${view.percent}% (${formatBytes(received)} of ${formatBytes(total)})` : `${what}…`;
      // the connection dropped: it goes on by itself from where it stopped
      if (st.retry) view.line += ' · The connection dropped, trying again…';
      break;
    }
    case 'verifying':
      view.line = 'Checking the file…';
      break;
    case 'ready':
      if (ready) {
        view.line = 'Downloaded and checked: ready to install.';
        view.tone = 'success';
      }
      break;
    case 'restarting':
      view.line = st.method === 'windows' ? 'Installing. Host-Caster restarts by itself in a moment.' : 'Restarting with the new version…';
      view.tone = 'success';
      break;
    case 'saved':
      view.line = `Saved to ${st.path}. Open it to finish (Host-Caster can't change the folder it runs from).`;
      view.tone = 'success';
      break;
    case 'opened':
      view.line = "Your system's installer opened: choose Install or Upgrade, then start Host-Caster again.";
      view.tone = 'success';
      if (st.path) view.command = `sudo apt install ${st.path.includes(' ') ? `'${st.path}'` : st.path}`;
      break;
    case 'failed':
      view.line = st.message ?? 'The update could not be installed.';
      // the background download: it is tried again by itself too
      if (st.background) view.line += ' Host-Caster tries again by itself later.';
      view.tone = 'error';
      break;
  }
  if (callLive && offered && !busy && !quiet && st?.phase !== 'saved' && st?.phase !== 'opened') {
    view.line = failed ? `${view.line} ${CALL_FIRST}` : CALL_FIRST;
    if (!failed) view.tone = 'neutral';
  }
  return view;
}
