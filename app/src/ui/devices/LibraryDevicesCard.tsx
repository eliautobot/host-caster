// The "Your devices" entry at the top of Library: the devices online and their songs (-> #/library/devices), or a
// pointer to Settings > Your devices (set up, connect, waiting for approval). Nothing when signed out, unsupported,
// loading or failed. The first-time invite (no other device yet) can be hidden; it stays in Settings.
import { useEffect, useState } from 'react';
import { ChevronRight, Clock3, MonitorSmartphone, X } from 'lucide-react';
import { kvGet, kvSet } from '@/core/db';
import { navigate } from '@/state/router';
import { IconButton, cx, toast } from '../components';
import { DeviceTile } from './parts';
import { useDevicesState } from './source';
import { INVITE_HIDDEN_KEY, libraryCard } from './view';
import './devices.css';

/** undefined while loading */
function useInviteHidden(): [boolean | undefined, () => void] {
  const [hidden, setHidden] = useState<boolean>();
  useEffect(() => {
    let live = true;
    void kvGet<boolean>(INVITE_HIDDEN_KEY).then(
      (r) => live && setHidden(Boolean(r?.value)),
      () => live && setHidden(false),
    );
    return () => {
      live = false;
    };
  }, []);
  const hide = () => {
    setHidden(true);
    void kvSet(INVITE_HIDDEN_KEY, true).catch(() => undefined);
    toast({ title: 'Hidden from Library', description: 'Set it up any time in Settings, Your devices.' });
  };
  return [hidden, hide];
}

export function LibraryDevicesCard() {
  const state = useDevicesState();
  const card = libraryCard(state);
  const [inviteHidden, hideInvite] = useInviteHidden();
  const invite = card.kind === 'setup' && card.invite;
  if (card.kind === 'none' || (invite && inviteHidden !== false)) return null;
  const to = card.kind === 'devices' ? '/library/devices' : '/settings/devices';
  return (
    <div className={cx('aw-devs-libcard', `aw-devs-libcard--${card.kind}`)} data-testid="library-devices-card">
      <a
        href={`#${to}`}
        className="aw-devs-libcard__link"
        onClick={(e) => {
          e.preventDefault();
          navigate(to);
        }}
      >
        <span className="aw-devs-libcard__lead" aria-hidden>
          {card.kind === 'devices' ? (
            <span className="aw-devs-libcard__stack">
              {card.shown.map((d) => (
                <DeviceTile key={d.id} platform={d.platform} online={d.online} size="md" />
              ))}
            </span>
          ) : card.kind === 'pending' ? (
            <span className="aw-devs-tile aw-devs-tile--md aw-devs-tile--pending">
              <Clock3 />
            </span>
          ) : (
            <span className="aw-devs-tile aw-devs-tile--md aw-devs-tile--signal">
              <MonitorSmartphone />
            </span>
          )}
        </span>
        <span className="aw-devs-libcard__text">
          <span className="aw-devs-libcard__title aw-truncate">{card.title}</span>
          <span className="aw-devs-libcard__sub">{card.text}</span>
        </span>
        {!invite && <ChevronRight className="aw-devs-libcard__chev" aria-hidden />}
      </a>
      {invite && <IconButton icon={X} size="sm" label="Hide from Library" className="aw-devs-libcard__hide" onClick={hideInvite} />}
    </div>
  );
}
