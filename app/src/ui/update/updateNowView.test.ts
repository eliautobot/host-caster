import { describe, expect, it } from 'vitest';
import type { DesktopUpdate, DesktopUpdateInstall } from '@/core/native';
import { CALL_FIRST, DOWNLOAD_HINT, QUIET_HINT, readyHint, updateNowView } from './updateNowView';

const MB = 1024 * 1024;
const update = (over: Partial<DesktopUpdate> = {}): DesktopUpdate => ({
  version: '0.1.13',
  versionCode: 11300,
  notes: [],
  url: 'https://github.com/o/r/releases/download/v0.1.13/Host-Caster-Setup-0.1.13-x64.exe',
  size: 150 * MB,
  sha256: 'a'.repeat(64),
  file: 'windows-x64',
  required: false,
  install: 'windows',
  ...over,
});
const state = (over: Partial<DesktopUpdateInstall>): DesktopUpdateInstall => ({ phase: 'idle', version: '0.1.13', method: 'windows', ...over });

describe('updateNowView (the desktop update card)', () => {
  it('offers only Download where this computer cannot update itself (macOS, the Windows zip)', () => {
    const v = updateNowView({ update: update({ install: undefined, file: 'mac-universal' }) });
    expect(v).toMatchObject({ offered: false, canStart: false, busy: false, failed: false, downloadLabel: 'Download', later: true, hint: DOWNLOAD_HINT });
    expect(v.line).toBeUndefined();
  });

  it('offers Update now with what it does (restart, or the system installer for the .deb) and that things stay', () => {
    const win = updateNowView({ update: update() });
    expect(win).toMatchObject({ offered: true, canStart: true, later: true, downloadLabel: 'Download' });
    expect(win.hint).toBe('Update now downloads it (150 MB), checks it and restarts Host-Caster with the new version. Your stations, hosts, library and sign-in stay.');
    const deb = updateNowView({ update: update({ install: 'deb', file: 'linux-x64-deb' }) });
    expect(deb.hint).toContain("opens your system's installer");
    expect(updateNowView({ update: update({ required: true }) }).later).toBe(false);
  });

  it('shows the download with percent and MB, then checking the file; nothing else can be pressed meanwhile', () => {
    const v = updateNowView({ update: update(), install: state({ phase: 'downloading', received: 67.5 * MB, total: 150 * MB }) });
    expect(v).toMatchObject({ busy: true, canStart: false, later: false, percent: 45 });
    expect(v.line).toBe('Downloading: 45% (67.5 MB of 150 MB)');
    expect(updateNowView({ update: update(), install: state({ phase: 'downloading', received: 0, total: 0 }) }).line).toBe('Downloading…');
    const check = updateNowView({ update: update(), install: state({ phase: 'verifying' }) });
    expect(check).toMatchObject({ busy: true, line: 'Checking the file…' });
    expect(check.percent).toBeUndefined();
  });

  it('says it restarts (Windows installs first), saved to Downloads, or the system installer opened with the terminal command', () => {
    expect(updateNowView({ update: update(), install: state({ phase: 'restarting' }) }).line).toBe('Installing. Host-Caster restarts by itself in a moment.');
    const app = updateNowView({ update: update({ install: 'appimage' }), install: state({ phase: 'restarting', method: 'appimage' }) });
    expect(app).toMatchObject({ busy: true, tone: 'success', line: 'Restarting with the new version…' });
    const saved = updateNowView({ update: update({ install: 'appimage' }), install: state({ phase: 'saved', path: '/home/a/Downloads/Host-Caster-0.1.13-linux-x86_64.AppImage' }) });
    expect(saved.line).toBe("Saved to /home/a/Downloads/Host-Caster-0.1.13-linux-x86_64.AppImage. Open it to finish (Host-Caster can't change the folder it runs from).");
    expect(saved.busy).toBe(false);
    const opened = updateNowView({ update: update({ install: 'deb' }), install: state({ phase: 'opened', method: 'deb', path: '/tmp/host-caster-update/0.1.13/Host-Caster-0.1.13-linux-amd64.deb' }) });
    expect(opened.line).toBe("Your system's installer opened: choose Install or Upgrade, then start Host-Caster again.");
    expect(opened.command).toBe('sudo apt install /tmp/host-caster-update/0.1.13/Host-Caster-0.1.13-linux-amd64.deb');
    expect(updateNowView({ update: update({ install: 'deb' }), install: state({ phase: 'opened', path: '/tmp/my dir/a.deb' }) }).command).toBe("sudo apt install '/tmp/my dir/a.deb'");
  });

  it('a failure says why and offers Try again and Download instead', () => {
    const v = updateNowView({ update: update(), install: state({ phase: 'failed', code: 'hash', message: "The downloaded file isn't the one this release published (its checksum differs)." }) });
    expect(v).toMatchObject({ failed: true, tone: 'error', canStart: true, busy: false, downloadLabel: 'Download instead', later: true });
    expect(v.line).toContain('checksum');
  });

  it('waits for a call to end, also after a failure', () => {
    const v = updateNowView({ update: update(), callLive: true });
    expect(v).toMatchObject({ canStart: false, line: CALL_FIRST, tone: 'neutral' });
    const failed = updateNowView({ update: update(), callLive: true, install: state({ phase: 'failed', code: 'interrupted', message: 'The download stopped before the end. Check your connection.' }) });
    expect(failed.canStart).toBe(false);
    expect(failed.line).toBe(`The download stopped before the end. Check your connection. ${CALL_FIRST}`);
    // Download only: nothing to wait for
    expect(updateNowView({ update: update({ install: undefined }), callLive: true }).line).toBeUndefined();
  });

  it('the background download stays calm: its progress, Update now and Later stay (Update now waits for it)', () => {
    const v = updateNowView({ update: update(), install: state({ phase: 'downloading', background: true, received: 30 * MB, total: 150 * MB }) });
    expect(v).toMatchObject({ quiet: true, busy: false, canStart: true, later: true, percent: 20, startLabel: 'Update now', hint: QUIET_HINT });
    expect(v.line).toBe('Downloading in the background: 20% (30.0 MB of 150 MB)');
    expect(updateNowView({ update: update(), install: state({ phase: 'verifying', background: true }) })).toMatchObject({ quiet: true, busy: false, line: 'Checking the file…' });
    // a call: the download goes on, its progress stays on the card; installing waits
    const call = updateNowView({ update: update(), callLive: true, install: state({ phase: 'downloading', background: true, received: 30 * MB, total: 150 * MB }) });
    expect(call).toMatchObject({ canStart: false, line: 'Downloading in the background: 20% (30.0 MB of 150 MB)' });
    // after the click it is the person's update: busy as before
    expect(updateNowView({ update: update(), install: state({ phase: 'downloading', received: 30 * MB, total: 150 * MB }) })).toMatchObject({ quiet: false, busy: true, canStart: false });
  });

  it('downloaded and checked: Restart to update (Install for the .deb), what it does, that things stay', () => {
    const v = updateNowView({ update: update(), install: state({ phase: 'ready' }) });
    expect(v).toMatchObject({ ready: true, busy: false, canStart: true, later: true, startLabel: 'Restart to update', tone: 'success', line: 'Downloaded and checked: ready to install.' });
    expect(v.hint).toBe(readyHint('windows'));
    expect(v.hint).toContain('Your stations, hosts, library and sign-in stay.');
    const deb = updateNowView({ update: update({ install: 'deb', file: 'linux-x64-deb' }), install: state({ phase: 'ready', method: 'deb' }) });
    expect(deb).toMatchObject({ startLabel: 'Install' });
    expect(deb.hint).toContain("system's installer");
    expect(updateNowView({ update: update(), callLive: true, install: state({ phase: 'ready' }) })).toMatchObject({ canStart: false, line: CALL_FIRST });
    // the ready file of another version does not count
    expect(updateNowView({ update: update({ version: '0.1.14' }), install: state({ phase: 'ready' }) })).toMatchObject({ ready: false, startLabel: 'Update now' });
  });

  it('a background download that failed says so and that it tries again; Try again and Download instead', () => {
    const v = updateNowView({ update: update(), install: state({ phase: 'failed', background: true, code: 'interrupted', message: 'The download stopped before the end. Check your connection.' }) });
    expect(v).toMatchObject({ failed: true, startLabel: 'Try again', downloadLabel: 'Download instead', canStart: true, later: true });
    expect(v.line).toBe('The download stopped before the end. Check your connection. Host-Caster tries again by itself later.');
  });

  it('ignores the state of another version', () => {
    const v = updateNowView({ update: update({ version: '0.1.14' }), install: state({ phase: 'failed', code: 'hash', message: 'x' }) });
    expect(v).toMatchObject({ failed: false, canStart: true });
    expect(v.line).toBeUndefined();
  });
});
