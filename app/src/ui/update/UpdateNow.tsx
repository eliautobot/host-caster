// Update now in the desktop app (the notice and Settings, Desktop app): the button, its progress and what to do next.
// The words and states come from updateNow.ts; the main process does the work (desktop/main/install.js).
import { useState } from 'react';
import { Download, RefreshCw, RotateCw } from 'lucide-react';
import { desktop, type DesktopUpdate } from '@/core/native';
import { installDesktopUpdate, useDesktop } from '@/state/desktop';
import { useLiveCall } from '@/state/call';
import { Button, toast } from '../components';
import { updateNowView, type UpdateNowView } from './updateNowView';

/** The card's state for `update`: Update now's progress and whether a call is on. */
export function useUpdateNowView(update: DesktopUpdate | undefined): UpdateNowView {
  const install = useDesktop((s) => s.install);
  const callLive = useLiveCall((s) => s.open && s.status !== 'ended');
  return updateNowView({ update, install, callLive });
}

/** The state line (with the progress bar while downloading) and the buttons: Update now / Try again, Download, Later. */
export function UpdateNowControls({
  view,
  size = 'md',
  onDownload,
  onLater,
  laterLabel = 'Later',
}: {
  view: UpdateNowView;
  size?: 'sm' | 'md';
  /** after Download opened the page (the notice puts itself away) */
  onDownload?: () => void;
  /** Later (or Not now): shown while nothing is on its way */
  onLater?: () => void;
  laterLabel?: string;
}) {
  const [starting, setStarting] = useState(false);
  const start = async () => {
    setStarting(true);
    try {
      await installDesktopUpdate();
    } catch (err) {
      toast.error('Could not start the update', err instanceof Error ? err.message : undefined);
    } finally {
      setStarting(false);
    }
  };
  const download = () => {
    void desktop?.openUpdate();
    onDownload?.();
  };
  return (
    <div className="aw-update-now" data-update-phase={view.busy ? 'busy' : view.failed ? 'failed' : view.quiet ? 'background' : view.ready ? 'downloaded' : 'ready'}>
      {view.line && (
        <p className={`aw-update-now__line aw-update-now__line--${view.tone}`} role={view.tone === 'error' ? 'alert' : 'status'}>
          {view.line}
        </p>
      )}
      {view.percent !== undefined && (
        <div className="aw-update-now__bar" role="progressbar" aria-label="Download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={view.percent}>
          <span style={{ width: `${view.percent}%` }} />
        </div>
      )}
      {view.command && (
        <p className="aw-update-now__command">
          Or in a terminal: <code>{view.command}</code>
        </p>
      )}
      <div className="aw-update-now__actions">
        {view.offered && (
          <Button
            variant="primary"
            size={size}
            icon={view.failed ? RotateCw : RefreshCw}
            loading={starting || view.busy}
            data-update-ready={view.ready || undefined}
            disabled={!view.canStart}
            onClick={() => void start()}
            data-update-now
          >
            {view.startLabel}
          </Button>
        )}
        {!view.busy && (
          <Button variant={view.offered ? 'ghost' : 'primary'} size={size} icon={Download} onClick={download}>
            {view.offered ? view.downloadLabel : 'Download'}
          </Button>
        )}
        {onLater && !view.busy && (
          <Button variant="ghost" size={size} onClick={onLater}>
            {laterLabel}
          </Button>
        )}
      </div>
    </div>
  );
}
