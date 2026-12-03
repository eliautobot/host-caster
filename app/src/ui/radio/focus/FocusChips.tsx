// The station's focus as chips: "Playing only: [Fleetwood Mac x] [Rumours x]  Play everything" (scope library:
// "From your library: ..."), and the note when a focus ended by itself. Also the small chip on the player, Now
// Playing and Home (FocusChip), which opens Up next.
import { Disc3, ListFilter, MicVocal, X } from 'lucide-react';
import { canFocus, focusSummary, focusWords, type FocusPick } from '@/core/radio/focus';
import { clearFocus, removePick } from '@/core/radio/focusStore';
import type { Station } from '@/core/types';
import { dismissFocusEnded, useFocusStore, useStationFocus } from '@/state/focus';
import { navigate } from '@/state/router';
import { runAction } from '../../actions';
import { Button, Chip, IconButton, cx } from '../../components';
import './focus.css';

const named = (p: FocusPick) => (p.kind === 'album' ? `the album ${p.name}` : p.name);

export function FocusChips({ station, className }: { station: Station; className?: string }) {
  const focus = useStationFocus(station.id);
  const ended = useFocusStore((s) => (s.ended?.stationId === station.id ? s.ended : undefined));
  if (!canFocus(station)) return null;
  if (!focus) {
    if (!ended) return null;
    return (
      <p className={cx('aw-focus-ended', className)} role="status">
        <span>No songs from {ended.words} are left here, so the station plays everything again.</span>
        <IconButton icon={X} size="sm" label="Dismiss" onClick={dismissFocusEnded} />
      </p>
    );
  }
  return (
    <div className={cx('aw-focus-chips', className)} data-focus-chips>
      <span className="aw-focus-chips__label">{focus.scope === 'library' ? 'From your library:' : 'Playing only:'}</span>
      <ul className="aw-focus-chips__list" aria-label={focusSummary(focus)}>
        {focus.picks.map((p) => (
          <li key={`${p.kind}:${p.name}:${p.artist ?? ''}`}>
            <Chip size="sm" icon={p.kind === 'album' ? Disc3 : MicVocal} removeLabel={`Stop playing only ${named(p)}`} onRemove={() => void runAction(() => removePick(station.id, p))}>
              {p.name}
            </Chip>
          </li>
        ))}
      </ul>
      <Button variant="ghost" size="sm" onClick={() => void runAction(() => clearFocus(station.id))}>
        Play everything
      </Button>
      <span className="sr-only" aria-live="polite">
        {focusSummary(focus)}
      </span>
    </div>
  );
}

/** The small chip: "Only Fleetwood Mac" (a tap opens Up next; x plays everything again). */
export function FocusChip({ station, variant }: { station: Station | undefined; variant: 'mini' | 'bar' | 'sheet' | 'home' }) {
  const focus = useStationFocus(station?.id);
  if (!station || !focus || !canFocus(station)) return null;
  const first = focus.picks[0]!;
  const more = focus.picks.length - 1;
  return (
    <span className={cx('aw-focus-chip', `aw-focus-chip--${variant}`)} data-focus-chip>
      <button type="button" className="aw-focus-chip__main" onClick={() => navigate('/now-playing?tab=queue')} aria-label={`${focusSummary(focus)}. Open Up next`} title={focusSummary(focus)}>
        <ListFilter aria-hidden />
        <span className="aw-focus-chip__label aw-truncate">
          {focus.scope === 'library' ? 'Library: ' : 'Only '}
          {first.name}
        </span>
        {more > 0 && <span className="aw-focus-chip__more">+{more}</span>}
      </button>
      {variant !== 'mini' && (
        <button type="button" className="aw-focus-chip__clear" aria-label={`Play everything again (now only ${focusWords(focus)})`} onClick={() => void runAction(() => clearFocus(station.id))}>
          <X aria-hidden />
        </button>
      )}
    </span>
  );
}
