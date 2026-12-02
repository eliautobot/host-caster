// The desktop app's own state: its settings (ChatGPT plan on this computer, update checks, keychain, the tray and open
// at sign-in), a newer version when there is one and Update now as it goes. Empty everywhere else.
import { create } from 'zustand';
import { desktop, type DesktopSettings, type DesktopTraySettings, type DesktopUpdate, type DesktopUpdateInstall } from '@/core/native';

interface DesktopState {
  settings?: DesktopSettings;
  update?: DesktopUpdate;
  /** Update now: downloading, checking, restarting, saved, opened or failed (main/install.js) */
  install?: DesktopUpdateInstall;
  /** "Keep running in the tray", "Open Host-Caster when I sign in" (desktop apps with the tray bridge) */
  tray?: DesktopTraySettings;
}

export const useDesktop = create<DesktopState>(() => ({}));

/** A newer version (or none): the card in UpdateNotice and Settings, Desktop app show it. */
function tell(u: DesktopUpdate | undefined): void {
  useDesktop.setState({ update: u });
}

export function startDesktopStore(): () => void {
  if (!desktop) return () => {};
  const offs = [desktop.onSettings((settings) => useDesktop.setState({ settings })), desktop.onUpdate((u) => tell(u ?? undefined))];
  if (desktop.onUpdateInstall) offs.push(desktop.onUpdateInstall((install) => useDesktop.setState({ install })));
  void desktop.getSettings().then((settings) => useDesktop.setState({ settings }));
  void desktop.lastUpdate().then((u) => tell(u ?? undefined));
  void desktop.updateInstallState?.().then((install) => useDesktop.setState({ install }), () => undefined);
  void loadDesktopTray();
  return () => offs.forEach((off) => off());
}

/** Reads the tray settings again (Linux: whether this desktop shows a tray can change). */
export async function loadDesktopTray(): Promise<DesktopTraySettings | undefined> {
  if (!desktop?.tray) return undefined;
  const tray = await desktop.tray.get().catch(() => undefined);
  if (tray) useDesktop.setState({ tray });
  return tray;
}

/** "Keep running in the tray" / "Open Host-Caster when I sign in": the main process applies and answers the new state. */
export async function setDesktopTray(patch: Partial<Pick<DesktopTraySettings, 'keepInTray' | 'openAtLogin'>>): Promise<DesktopTraySettings | undefined> {
  if (!desktop?.tray) return undefined;
  const tray = await desktop.tray.set(patch);
  useDesktop.setState({ tray });
  return tray;
}

/** Settings, Desktop app: look now (shows an update even when it was put off). */
export async function checkForDesktopUpdate() {
  if (!desktop) return undefined;
  const res = await desktop.checkForUpdate();
  useDesktop.setState({ update: res.update });
  return res;
}

/** Update now: the main process downloads, checks and installs the update shown; its state comes back as it goes. */
export async function installDesktopUpdate(): Promise<DesktopUpdateInstall | undefined> {
  if (!desktop?.installUpdate) return undefined;
  const install = await desktop.installUpdate();
  useDesktop.setState({ install });
  return install;
}

/** The version this start was just updated to, once (the "Updated to x.y.z" toast). */
export async function takeDesktopUpdated(): Promise<{ version: string; from?: string } | undefined> {
  return (await desktop?.takeUpdated?.().catch(() => null)) ?? undefined;
}

/** "Later": this version stays quiet for 3 days. */
export async function snoozeDesktopUpdate(): Promise<void> {
  await desktop?.snoozeUpdate();
  useDesktop.setState({ update: undefined });
}

/** Changes desktop settings (the main process saves them and tells every window). */
export async function setDesktopSettings(patch: Partial<Omit<DesktopSettings, 'keychain'>>): Promise<void> {
  if (!desktop) return;
  useDesktop.setState({ settings: await desktop.setSettings(patch) });
}
