import { useEffect, useState } from 'react';
import { AppWindow, HardDrive, KeyRound, Monitor, RefreshCw } from 'lucide-react';
import { desktop, desktopOsName, helperFetch, type DesktopTraySettings } from '@/core/native';
import { checkForDesktopUpdate, loadDesktopTray, setDesktopSettings, setDesktopTray, snoozeDesktopUpdate, useDesktop } from '@/state/desktop';
import { navigate } from '@/state/router';
import { Button, Toggle, toast } from '../../components';
import { ChatGPTMark } from '../../radio/settings/chatgpt/ChatGPTMark';
import { UpdateNowControls, useUpdateNowView } from '../../update/UpdateNow';
import '../../update/UpdateNotice.css';
import { Actions, formatBytes, Hint, SectionCard } from './account/parts';
import './account/account.css';
import './Desktop.css';

const KEYCHAIN: Record<string, string> = {
  keychain: 'the macOS Keychain',
  dpapi: 'Windows (DPAPI)',
  gnome_libsecret: 'your keyring (Secret Service)',
  kwallet: 'KWallet',
  kwallet5: 'KWallet',
  kwallet6: 'KWallet',
};

/** Is the local helper answering (127.0.0.1, this launch's secret)? */
function useHelperUp(): boolean | undefined {
  const [up, setUp] = useState<boolean>();
  useEffect(() => {
    let alive = true;
    void helperFetch('/health')
      .then((r) => alive && setUp(r.ok))
      .catch(() => alive && setUp(false));
    return () => {
      alive = false;
    };
  }, []);
  return up;
}

/**
 * "Keep running in the tray when I close the window" (default on) and "Open Host-Caster when I sign in to this
 * computer" (default off). While it runs, also in the tray, music keeps playing and the person's other devices can
 * play this computer's music.
 */
function TrayCard() {
  const tray = useDesktop((s) => s.tray);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void loadDesktopTray();
  }, []);
  if (!desktop?.tray) return null;
  const mac = desktop.platform === 'darwin';
  const where = mac ? 'menu bar' : 'tray';
  const noTray = tray ? !tray.trayAvailable : false;

  const change = async (patch: Partial<Pick<DesktopTraySettings, 'keepInTray' | 'openAtLogin'>>) => {
    setBusy(true);
    try {
      await setDesktopTray(patch);
    } catch (err) {
      toast.error('Could not change that', err instanceof Error ? err.message : undefined);
      await loadDesktopTray();
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard
      icon={AppWindow}
      tone="neutral"
      title="Keep Host-Caster running"
      status={`While Host-Caster runs, also in the ${where}, your music keeps playing and your other devices can play this computer's music.`}
    >
      <Toggle
        label={`Keep running in the ${where} when I close the window`}
        description={
          noTray
            ? 'This desktop shows no tray icons, so closing the window quits Host-Caster.'
            : mac
              ? 'The menu bar icon opens it again. Off: it stays in the Dock until you quit.'
              : 'Closing the window hides it. Open it again from the tray icon; Quit there closes Host-Caster.'
        }
        checked={noTray ? false : (tray?.keepInTray ?? true)}
        disabled={!tray || noTray || busy}
        onChange={(keepInTray) => void change({ keepInTray })}
      />
      {noTray && <Hint>On GNOME, the AppIndicator extension adds tray icons. Then this switch works.</Hint>}
      {tray?.openAtLoginAvailable !== false && (
        <Toggle
          label="Open Host-Caster when I sign in to this computer"
          description={
            noTray || (tray && !tray.keepInTray && !mac)
              ? 'It starts minimized, ready to play and to share your music.'
              : `It starts in the ${where}, ready to play and to share your music.`
          }
          checked={tray?.openAtLogin ?? false}
          disabled={!tray || busy}
          onChange={(openAtLogin) => void change({ openAtLogin })}
        />
      )}
      {tray?.openAtLogin && tray.openAtLoginNeedsApproval && (
        <Hint>Allow Host-Caster in System Settings, General, Login Items. Until then it does not open by itself.</Hint>
      )}
    </SectionCard>
  );
}

/** Settings -> Desktop app (desktop app only): updates, running in the tray, the ChatGPT plan on this computer, local AI. */
export default function DesktopSettings() {
  const settings = useDesktop((s) => s.settings);
  const update = useDesktop((s) => s.update);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string>();
  const helperUp = useHelperUp();
  const updateView = useUpdateNowView(update);
  if (!desktop) return null;
  const os = desktopOsName();
  const keychain = settings?.keychain;
  const keychainName = keychain ? (KEYCHAIN[keychain.backend] ?? 'this computer') : 'this computer';

  const check = async () => {
    setChecking(true);
    setNote(undefined);
    const res = await checkForDesktopUpdate().catch(() => undefined);
    setChecking(false);
    if (!res?.checked) setNote(res?.error ?? 'Could not check for updates right now.');
    else if (!res.update) setNote(`You have the latest version (${desktop?.version}).`);
  };

  const setPlan = async (on: boolean) => {
    await setDesktopSettings({ chatgptPlan: on });
    toast(on ? { tone: 'success', title: 'ChatGPT plan is on', description: 'Add it in Settings, Brains: Use your ChatGPT plan.' } : { title: 'ChatGPT plan is off' });
  };

  return (
    <div className="aw-desktop-settings">
      <SectionCard
        icon={Monitor}
        tone="warm"
        title={`Host-Caster for ${os}`}
        status={`Version ${desktop.version}. Your account, stations and hosts sync with Host-Caster on the web and your phone.`}
        badge={update ? { label: update.required ? 'Update needed' : 'Update ready', tone: 'warm', dot: true } : undefined}
      >
        {update ? (
          <>
            <p className="aw-acct-card__status">
              Host-Caster {update.version} is {updateView.quiet ? 'out' : 'ready'}
              {update.size && !updateView.offered ? ` (${formatBytes(update.size)})` : ''}. {updateView.hint}
            </p>
            {update.notes.length > 0 && (
              <ul className="aw-desktop-settings__notes">
                {update.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
            <UpdateNowControls view={updateView} onLater={updateView.later ? () => void snoozeDesktopUpdate() : undefined} />
          </>
        ) : (
          <Actions>
            <Button icon={RefreshCw} loading={checking} onClick={() => void check()}>
              Check for updates
            </Button>
          </Actions>
        )}
        {note && <Hint>{note}</Hint>}
        <Toggle
          label="Look for updates by itself"
          description="At start and every few hours. Host-Caster tells you; it installs only when you choose to."
          checked={settings?.checkUpdates ?? true}
          onChange={(checkUpdates) => void setDesktopSettings({ checkUpdates })}
        />
        {settings?.updatesItself && (
          <Toggle
            label="Download updates by themselves"
            description="A new version downloads in the background and is checked, so Restart to update installs it right away. It never installs without you."
            checked={settings.downloadUpdates ?? true}
            onChange={(downloadUpdates) => void setDesktopSettings({ downloadUpdates })}
          />
        )}
      </SectionCard>

      <TrayCard />

      <SectionCard
        icon={KeyRound}
        tone="neutral"
        title={
          <span className="aw-desktop-settings__cgpt">
            <ChatGPTMark /> Use your ChatGPT plan
          </span>
        }
        status="Let your hosts think with your own ChatGPT plan instead of an API key. Only in the desktop app."
        badge={settings?.chatgptPlan ? { label: 'On', tone: 'ok', dot: true } : { label: 'Off', tone: 'neutral' }}
      >
        <Toggle
          label="ChatGPT plan brains on this computer"
          description={`The ChatGPT sign-in stays on this computer, locked by ${keychainName}. Host-Caster's servers never see it.`}
          checked={settings?.chatgptPlan ?? false}
          onChange={(on) => void setPlan(on)}
        />
        <Hint>
          Off unless you turn it on. OpenAI lets open-source apps that run on your own computer use Sign in with ChatGPT and
          asks paid apps to apply first. Until OpenAI confirms that Host-Caster may offer it, this stays your choice.
        </Hint>
        {keychain?.weak && (
          <Hint>
            This computer has no keyring, so the ChatGPT sign-in would be kept with basic protection only. Install and unlock a
            keyring (GNOME Keyring or KWallet) for full protection.
          </Hint>
        )}
        {settings?.chatgptPlan && (
          <Actions>
            <Button onClick={() => navigate('/settings/brains')}>Open Brains</Button>
          </Actions>
        )}
      </SectionCard>

      <SectionCard
        icon={HardDrive}
        tone="ok"
        title="AI on this computer or your network"
        status="Ollama, LM Studio, Kokoro and other models and voices on this computer or your home network work here, without the browser's limits."
        badge={helperUp === undefined ? undefined : helperUp ? { label: 'Ready', tone: 'ok', dot: true } : { label: 'Not running', tone: 'danger' }}
      >
        <Hint>Add them in Brains and Voices with their address (for example http://localhost:11434 for Ollama). They work while this computer can reach them.</Hint>
        <Actions>
          <Button onClick={() => navigate('/settings/brains')}>Brains</Button>
          <Button onClick={() => navigate('/settings/voices')}>Voices</Button>
        </Actions>
      </SectionCard>
    </div>
  );
}
