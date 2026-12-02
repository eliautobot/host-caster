// "A new version is ready": in the Android APK downloaded from the website (core/update/directUpdate.ts) and in the
// desktop app (its main process reads the site's desktop manifest, state/desktop.ts). Android: Download opens the
// browser and Android's installer puts the new version over this one, data kept. Desktop: Update now where this
// computer can update itself (UpdateNow.tsx), else Download; after an update, "Updated to x.y.z" once. Nothing installs
// without the person's click.
import { useEffect, useId, useState, type ReactNode } from 'react';
import { App } from '@capacitor/app';
import { Download } from 'lucide-react';
import { desktop, distribution, isNative, onAppResume, openExternal, platform, type DesktopUpdate } from '@/core/native';
import { checkForUpdate, snoozeUpdate, type ReleaseManifest, type UpdateDecision } from '@/core/update/directUpdate';
import { snoozeDesktopUpdate, takeDesktopUpdated, useDesktop } from '@/state/desktop';
import { Button, toast } from '../components';
import { UpdateNowControls, useUpdateNowView } from './UpdateNow';
import './UpdateNotice.css';

export const checksForUpdates = isNative && platform === 'android' && distribution === 'direct';

// the versionCode put away in this session ("Later", "Not now" or Download); kept outside the component because the
// shell mounts it again when the layout changes (sign-in screen to the app)
let putAwayCode = 0;

/** Mount once (AppShell). Renders nothing outside a direct Android build and the desktop app. */
export function UpdateNotice() {
  const [decision, setDecision] = useState<UpdateDecision>({ kind: 'none' });
  const [putAway, setPutAwayState] = useState(putAwayCode);
  const setPutAway = (code: number) => {
    putAwayCode = code;
    setPutAwayState(code);
  };
  const desktopUpdate = useDesktop((s) => s.update);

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
    // after the first screen is up, then whenever the app comes back (checkForUpdate asks the site every few hours)
    const first = setTimeout(() => void run(), 4000);
    const off = onAppResume(() => void run());
    return () => {
      live = false;
      clearTimeout(first);
      off();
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
