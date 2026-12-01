// The desktop app's own state: its settings (ChatGPT plan on this computer, update checks, keychain, the tray and open
// at sign-in) and a newer version when there is one. Empty everywhere else.
import { create } from 'zustand';
import { desktop, type DesktopSettings, type DesktopTraySettings, type DesktopUpdate } from '@/core/native';

interface DesktopState {
  settings?: DesktopSettings;
  update?: DesktopUpdate;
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
  void desktop.getSettings().then((settings) => useDesktop.setState({ settings }));
  void desktop.lastUpdate().then((u) => tell(u ?? undefined));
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
