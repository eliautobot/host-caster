// "Add to a playlist" beside the like heart (player bar, Now Playing): opens the playlist picker for the song.
import { ListPlus } from 'lucide-react';
import type { Track } from '@/core/types';
import { IconButton } from '../components';
import { dialogs } from '../library/dialogs';

/** Internet radio (an endless stream) has no button. */
export function AddToPlaylistButton({ track, size = 'sm', className }: { track: Track | undefined; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  if (!track || track.source === 'stream') return null;
  return (
    <IconButton
      icon={ListPlus}
      label="Add to a playlist"
      size={size}
      className={className}
      aria-haspopup="dialog"
      data-add-to-playlist
      onClick={() => dialogs.addToPlaylist([track])}
    />
  );
}
