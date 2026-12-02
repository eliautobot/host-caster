// What the update card says and offers in the desktop app (the notice and Settings, Desktop app): Update now where this
// computer can update itself (desktop/main/install.js), its progress, and what to do when it can't. No React: unit tested.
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
  const busy = st?.phase === 'downloading' || st?.phase === 'verifying' || st?.phase === 'restarting';
  const failed = st?.phase === 'failed' && st.code !== 'no_update';
  const view: UpdateNowView = {
    offered,
    canStart: offered && !busy && !callLive,
    busy,
    tone: 'neutral',
    failed,
    downloadLabel: failed ? 'Download instead' : 'Download',
    later: !busy && !update?.required,
    hint: offered ? updateNowHint(update?.install, update?.size) : DOWNLOAD_HINT,
  };
  switch (st?.phase) {
    case 'downloading': {
      const total = st.total ?? update?.size ?? 0;
      const received = Math.min(st.received ?? 0, total || Infinity);
      view.percent = total > 0 ? Math.floor((received / total) * 100) : 0;
      view.line = total > 0 ? `Downloading: ${view.percent}% (${formatBytes(received)} of ${formatBytes(total)})` : 'Downloading…';
      break;
    }
    case 'verifying':
      view.line = 'Checking the file…';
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
      view.tone = 'error';
      break;
  }
  if (callLive && offered && !busy && st?.phase !== 'saved' && st?.phase !== 'opened') {
    view.line = failed ? `${view.line} ${CALL_FIRST}` : CALL_FIRST;
    if (!failed) view.tone = 'neutral';
  }
  return view;
}
