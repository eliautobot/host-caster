// "Play only an artist or album": a search over the station's own songs with suggestions grouped Artists / Albums
// (song counts and covers). Picking one adds a chip (core/radio/focusStore.ts); the station's Up next follows.
import { useDeferredValue, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { Disc3, MicVocal, Search } from 'lucide-react';
import { focusSuggestions, samePick, type FocusSuggestion } from '@/core/radio/focus';
import { addPick } from '@/core/radio/focusStore';
import type { Station } from '@/core/types';
import { plural } from '@/core/library/text';
import { useStationFocus } from '@/state/focus';
import { runAction } from '../../actions';
import { Artwork, TextField, cx } from '../../components';
import { useStationSongs } from './useStationSongs';

function Option({ o, id, active, onPick }: { o: FocusSuggestion; id: string; active: boolean; onPick: () => void }) {
  const album = o.pick.kind === 'album';
  const songs = plural(o.count, 'song');
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      aria-label={album ? `${o.pick.name}, album by ${o.sub}, ${songs}` : `${o.pick.name}, artist, ${songs}`}
      className={cx('aw-focus-opt', active && 'is-active')}
      // keeps the field focused: the click picks it
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
    >
      <Artwork artworkId={o.artworkId} src={o.artworkId ? undefined : o.artUrl} size={36} radius={album ? 6 : 18} icon={album ? Disc3 : MicVocal} />
      <span className="aw-focus-opt__text">
        <span className="aw-focus-opt__name aw-truncate">{o.pick.name}</span>
        <span className="aw-focus-opt__sub aw-truncate">{album && o.sub ? `${o.sub} · ${songs}` : songs}</span>
      </span>
    </div>
  );
}

export function FocusSearch({ station, className }: { station: Station; className?: string }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const songs = useStationSongs(station, open);
  const focus = useStationFocus(station.id);
  const listId = useId();
  // the field shows each key at once; the suggestions follow (focusSuggestions indexes the songs once, then filters)
  const found = useDeferredValue(q);
  const groups = useMemo(() => {
    if (!songs) return undefined;
    const s = focusSuggestions(songs, found);
    const fresh = (list: FocusSuggestion[]) => list.filter((o) => !focus?.picks.some((p) => samePick(p, o.pick)));
    return { artists: fresh(s.artists), albums: fresh(s.albums) };
  }, [songs, found, focus]);
  const options = groups ? [...groups.artists, ...groups.albums] : [];
  const at = Math.min(active, Math.max(0, options.length - 1));
  const optId = (i: number) => `${listId}-o${i}`;

  const pick = (o: FocusSuggestion) => {
    void runAction(() => addPick(station.id, o.pick));
    setQ('');
    setActive(0);
    // the list closes so the chips and the songs that now play show; on a touch screen the keyboard goes too
    setOpen(false);
    if (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches && document.activeElement instanceof HTMLElement) document.activeElement.blur();
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      if (options.length) setActive((at + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
    } else if (e.key === 'Enter' && open && options[at]) {
      e.preventDefault();
      pick(options[at]!);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };
  const shown = open && Boolean(groups);
  const group = (label: string, list: FocusSuggestion[], offset: number) =>
    list.length > 0 && (
      <div role="group" aria-label={label} className="aw-focus-search__group">
        <p className="aw-focus-search__head" aria-hidden>
          {label}
        </p>
        {list.map((o, i) => (
          <Option key={`${o.pick.kind}:${o.pick.name}:${o.pick.artist ?? ''}`} o={o} id={optId(offset + i)} active={offset + i === at} onPick={() => pick(o)} />
        ))}
      </div>
    );

  return (
    <div className={cx('aw-focus-search', className)} data-focus-search>
      <TextField
        icon={Search}
        type="search"
        placeholder="Play only an artist or album"
        aria-label="Play only an artist or album"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={listId}
        aria-activedescendant={shown && options.length ? optId(at) : undefined}
        autoComplete="off"
        value={q}
        onChange={(v) => {
          setQ(v);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKey}
      />
      <div id={listId} role="listbox" aria-label="Artists and albums on this station" className="aw-focus-search__pop" hidden={!open}>
        {!groups ? (
          <p className="aw-focus-search__note">Looking through this station's songs...</p>
        ) : options.length === 0 ? (
          <p className="aw-focus-search__note">{found.trim() ? `Nothing on this station matches "${found.trim()}".` : 'Every artist and album here is picked.'}</p>
        ) : (
          <>
            {group('Artists', groups.artists, 0)}
            {group('Albums', groups.albums, groups.artists.length)}
          </>
        )}
      </div>
    </div>
  );
}
