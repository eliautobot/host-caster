// "On <device name>" for a song that plays from another device of the account (Now Playing, the player bar, the
// mini player). Offline: "<device name> is offline".
import type { Track } from '@/core/types';
import { cx } from '../components';
import { PLATFORM_ICON } from './icons';
import { useRemotePlace } from './source';
import { offlineText, onDeviceText } from './view';
import './remote.css';

export function OnDevice({ track, variant, className }: { track?: Pick<Track, 'source' | 'ref'>; variant: 'np' | 'bar'; className?: string }) {
  const place = useRemotePlace(track);
  if (!place) return null;
  const Icon = place.platform ? PLATFORM_ICON[place.platform] : undefined;
  const text = place.online ? onDeviceText(place) : offlineText(place);
  return (
    <span className={cx('aw-onremote', `aw-onremote--${variant}`, !place.online && 'is-offline', className)} title={text} data-testid="on-device">
      {Icon ? <Icon aria-hidden /> : <span className="aw-onremote__dot" aria-hidden />}
      <span className="aw-onremote__text">{text}</span>
    </span>
  );
}

/** " · On <name>" after the artist in one-line places (mini player); empty for songs of this device. */
export function useOnDeviceSuffix(track?: Pick<Track, 'source' | 'ref'>): string {
  const place = useRemotePlace(track);
  if (!place) return '';
  return ` · ${place.online ? onDeviceText(place) : offlineText(place)}`;
}
