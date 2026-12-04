// "A new version is ready": in the Android APK downloaded from the website (core/update/directUpdate.ts) and in the
// desktop app (its main process reads the site's desktop manifest, state/desktop.ts). Android: Download opens the
// browser and Android's installer puts the new version over this one, data kept. Desktop: Update now where this
// computer can update itself (UpdateNow.tsx), else Download; after an update, "Updated to x.y.z" once. Nothing installs
// without the person's click.
import { useEffect, useId, useState, type ReactNode } from 'react';
import { App } from '@capacitor/app';
import { Download, RotateCw } from 'lucide-react';
import { desktop, distribution, isNative, onAppResume, openExternal, platform, type DesktopUpdate } from '@/core/native';
import { checkForUpdate, snoozeUpdate, type ReleaseManifest, type UpdateDecision } from '@/core/update/directUpdate';
import { snoozeDesktopUpdate, takeDesktopUpdated, useDesktop } from '@/state/desktop';
import { Button, toast } from '../components';
import { UpdateNowControls, useUpdateNowView } from './UpdateNow';
import { newerOnServer } from './webUpdate';
import './UpdateNotice.css';

export const checksForUpdates = isNative && platform === 'android' && distribution === 'direct';
/** a browser tab: it asks its server whether a newer Host-Caster runs there (webUpdate.ts) */
const webTab = !isNative && !desktop;
/** the web tab asks at most this often (and when it comes back after a while) */
const WEB_EVERY_MS = 30 * 60_000;

// the versionCode put away in this session ("Later", "Not now" or Download); kept outside the component because the
// shell mounts it again when the layout changes (sign-in screen to the app)
let putAwayCode = 0;

/** a check by hand (Settings) hands its answer to the notice, which shows it even if it was put away before */
const answers = new Set<(d: UpdateDecision) => void>();

/**
 * Check for updates (Android, downloaded from the website): asks the site now. Resolves the answer ('failed' when the
 * site could not be reached); a new version shows the notice at once.
 */
export async function checkUpdatesNow(): Promise<UpdateDecision | 'failed'> {
  try {
    const installed = Number((await App.getInfo()).build) || 0;
    const d = await checkForUpdate({ installedCode: installed, force: true, throwOnFail: true });
    putAwayCode = 0;
    for (const give of answers) give(d);
    return d;
  } catch {
    return 'failed';
  }
}

/** Mount once (AppShell). Renders nothing outside a direct Android build and the desktop app. */
export function UpdateNotice() {
  const [decision, setDecision] = useState<UpdateDecision>({ kind: 'none' });
  const [putAway, setPutAwayState] = useState(putAwayCode);
  const setPutAway = (code: number) => {
    putAwayCode = code;
    setPutAwayState(code);
  };
  const desktopUpdate = useDesktop((s) => s.update);
  // the web tab: the newer version its server runs, and the one put away (Later) in this tab
  const [webNewer, setWebNewer] = useState<string>();
  const [webLater, setWebLater] = useState<string>();
  useEffect(() => {
    if (!webTab) return;
    let live = true;
    let last = 0;
    const ask = async () => {
      last = Date.now();
      const v = await newerOnServer();
      if (live) setWebNewer(v);
    };
    const first = setTimeout(() => void ask(), 15_000);
    const every = setInterval(() => void ask(), WEB_EVERY_MS);
    const back = () => {
      if (document.visibilityState === 'visible' && Date.now() - last > 10 * 60_000) void ask();
    };
    document.addEventListener('visibilitychange', back);
    return () => {
      live = false;
      clearTimeout(first);
      clearInterval(every);
      document.removeEventListener('visibilitychange', back);
    };
  }, []);

  useEffect(() => {
    if (!checksForUpdates) return;
    let live = true;
    let installed = 0;
    const run = async () => {
      try {
        if (!installed) installed = Number((await App.getInfo()).build) || 0;
        const d = await checkForUpdate({ installedCode: installed });
        if (live) setDecision(d);
      } catch {
        // quiet: the next launch or resume tries again
      }
    };
    // after the first screen is up, then whenever the app comes back (checkForUpdate asks the site every hour)
    const first = setTimeout(() => void run(), 4000);
    const off = onAppResume(() => void run());
    const take = (d: UpdateDecision) => {
      if (!live) return;
      setPutAway(0);
      setDecision(d);
    };
    answers.add(take);
    return () => {
      live = false;
      clearTimeout(first);
      off();
      answers.delete(take);
    };
  }, []);

  // the desktop app after an update: "Updated to x.y.z", once (the main process tells it a single time)
  useEffect(() => {
    if (!desktop?.takeUpdated) return;
    void takeDesktopUpdated().then(
      (u) => u && toast({ tone: 'success', title: `Updated to ${u.version}`, description: 'Your stations, hosts and settings are all here.', duration: 8000 }),
    );
  }, []);

  if (desktop && desktopUpdate) {
    return (
      <DesktopUpdateNotice
        update={desktopUpdate}
        putAway={desktopUpdate.versionCode === putAway}
        onPutAway={() => setPutAway(desktopUpdate.versionCode)}
      />
    );
  }
  if (webTab && webNewer && webNewer !== webLater) {
    return (
      <UpdateCard
        release={{ version: webNewer, versionCode: 0, url: '', sha256: '', notes: [], minimumSupported: 0 }}
        required={false}
        text={`Host-Caster ${webNewer} is ready. Reload this page to use it.`}
        hint="Your stations, hosts, library and settings stay as they are."
        onDownload={() => location.reload()}
        onLater={() => setWebLater(webNewer)}
        actions={
          <div className="aw-update__actions">
            <Button variant="primary" size="sm" icon={RotateCw} onClick={() => location.reload()}>
              Reload
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setWebLater(webNewer)}>
              Later
            </Button>
          </div>
        }
      />
    );
  }
  if (decision.kind === 'none' || decision.release.versionCode === putAway) return null;
  return (
    <UpdateCard
      release={decision.release}
      required={decision.kind === 'required'}
      onDownload={() => {
        void openExternal(decision.release.url);
        setPutAway(decision.release.versionCode);
      }}
      onLater={() => {
        if (decision.kind === 'available') void snoozeUpdate(decision.release.versionCode);
        setPutAway(decision.release.versionCode);
      }}
    />
  );
}

/** The desktop app's card: Update now (with its progress) where this computer can, Download, Later. */
function DesktopUpdateNotice({ update, putAway, onPutAway }: { update: DesktopUpdate; putAway: boolean; onPutAway: () => void }) {
  const view = useUpdateNowView(update);
  // put away (Later, Not now), unless Update now is on its way (the card stays for its progress)
  if (putAway && !view.busy) return null;
  return (
    <UpdateCard
      release={{ ...update, sha256: update.sha256 ?? '', minimumSupported: 0 }}
      required={update.required}
      text={
        !view.offered
          ? undefined
          : update.required
            ? `This version is no longer supported. Update to Host-Caster ${update.version} to keep listening.`
            : view.ready
              ? `Host-Caster ${update.version} is downloaded and ready to install.`
              : view.quiet
                ? `Host-Caster ${update.version} is out and downloading in the background.`
                : `Host-Caster ${update.version} is ready to install.`
      }
      hint={view.hint}
      onDownload={() => undefined}
      onLater={() => undefined}
      actions={
        <UpdateNowControls
          view={view}
          size="sm"
          onDownload={() => {
            if (!view.offered) onPutAway();
          }}
          laterLabel={update.required ? 'Not now' : 'Later'}
          onLater={() => {
            if (!update.required) void snoozeDesktopUpdate();
            onPutAway();
          }}
        />
      }
    />
  );
}

export function UpdateCard({
  release,
  required,
  onDownload,
  onLater,
  hint = 'It opens in your browser. Install it over this app: your stations, hosts and settings stay.',
  text,
  actions,
}: {
  release: ReleaseManifest;
  required: boolean;
  onDownload: () => void;
  onLater: () => void;
  hint?: string;
  /** replaces "Host-Caster x.y.z is ready to download." */
  text?: string;
  /** replaces Download and Later (the desktop app's Update now) */
  actions?: ReactNode;
}) {
  const titleId = useId();
  return (
    <section className="aw-update" role="status" aria-labelledby={titleId} data-update-notice={required ? 'required' : 'available'}>
      <span className="aw-update__icon" aria-hidden>
        <Download />
      </span>
      <div className="aw-update__body">
        <h2 id={titleId} className="aw-update__title">
          {required ? 'Please update Host-Caster' : 'A new version is ready'}
        </h2>
        <p className="aw-update__text">
          {text ??
            (required
              ? `This version is no longer supported. Download Host-Caster ${release.version} to keep listening.`
              : `Host-Caster ${release.version} is ready to download.`)}
        </p>
        {release.notes.length > 0 && (
          <ul className="aw-update__notes">
            {release.notes.slice(0, 3).map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        <p className="aw-update__hint">{hint}</p>
        {actions ?? (
          <div className="aw-update__actions">
            <Button variant="primary" size="sm" icon={Download} onClick={onDownload}>
              Download
            </Button>
            <Button variant="ghost" size="sm" onClick={onLater}>
              {required ? 'Not now' : 'Later'}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
