// Home: one line for the owner of a self-hosted server when a newer Host-Caster is out, with How to update (Settings,
// Server updates). Put away once per version (on this device); a newer version shows it again. Nobody else sees it,
// and nothing here installs anything.
import { useEffect } from 'react';
import { ServerCog, X } from 'lucide-react';
import type { ServerUpdate } from '@/core/api/serverUpdate';
import { dismissServerUpdate, loadServerUpdate, useServerUpdate, useServerUpdateInfo } from '@/state/serverUpdate';
import { navigate } from '@/state/router';
import { useSession } from '@/state/session';
import { Button, IconButton } from '../components';
import '../radio/fallback.css';

/** The version the Home notice is for: the owner, a newer release, not put away for that version. */
export function noticeVersion(owner: boolean, info: ServerUpdate | undefined, dismissed: string): string | undefined {
  const v = info?.latest?.version;
  return owner && info?.available && v && v !== dismissed ? v : undefined;
}

/** The notice itself (Home renders it through ServerUpdateNotice). */
export function ServerUpdateBanner({ version, current, onDismiss }: { version: string; current: string; onDismiss: () => void }) {
  return (
    <div className="aw-fallback-banner" role="status" data-server-update-notice>
      <span className="aw-fallback-banner__icon" aria-hidden>
        <ServerCog />
      </span>
      <span className="aw-fallback-banner__text">
        Host-Caster {version} is out for your server (it runs {current}).
      </span>
      <Button size="sm" variant="primary" onClick={() => navigate('/settings/server')}>
        How to update
      </Button>
      <IconButton icon={X} size="sm" label="Dismiss" onClick={onDismiss} />
    </div>
  );
}

export function ServerUpdateNotice() {
  const owner = useSession((s) => s.config?.edition !== 'online' && Boolean(s.session?.user.serverOwner));
  const info = useServerUpdateInfo();
  const dismissed = useServerUpdate((s) => s.dismissed);
  useEffect(() => {
    if (owner) void loadServerUpdate();
  }, [owner]);
  const version = noticeVersion(owner, info, dismissed);
  if (!version || !info) return null;
  return <ServerUpdateBanner version={version} current={info.current} onDismiss={() => dismissServerUpdate(version)} />;
}
