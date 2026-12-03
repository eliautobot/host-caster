// "Add to a playlist": one picker for the player bar, Now Playing (beside the like heart) and the song menu. A sheet
// on phones, a dialog on desktop. A check mark shows the playlists that already have the song (a dash: some of the
// songs); a tap adds the songs or takes them out again (Undo in the toast). "New playlist" makes one with the songs.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Minus, Plus, Search } from 'lucide-react';
import {
  addSongsToPlaylist,
  createPlaylistWith,
  pickAction,
  pickList,
  plural,
  removeSongsFromPlaylist,
  restoreToPlaylist,
  type PickRow,
  type PickState,
} from '@/core/library';
import type { Track } from '@/core/types';
import { useLibrary } from '@/state/library';
import { runAction } from '../actions';
import { Button, Sheet, TextField, cx, toast } from '../components';
import { useIsDesktop } from '../hooks/useMediaQuery';
import { PlaylistCover } from './covers';
import './PlaylistPicker.css';

/** a tap's result shown at once, until the playlist itself changes (its updatedAt) */
type Optimistic = Record<string, { state: PickState; since: number }>;

export function PlaylistPicker({ open, tracks, onClose }: { open: boolean; tracks: Track[]; onClose: () => void }) {
  const playlists = useLibrary((s) => s.playlists);
  const desktop = useIsDesktop();
  const [query, setQuery] = useState('');
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [made, setMade] = useState<string[]>([]);
  const [optimistic, setOptimistic] = useState<Optimistic>({});
  const [busy, setBusy] = useState<string[]>([]);
  const [said, setSaid] = useState('');
  const newBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setNaming(false);
    setName('');
    setMade([]);
    setOptimistic({});
    setBusy([]);
    setSaid('');
  }, [open]);

  const ids = useMemo(() => tracks.map((t) => t.id), [tracks]);
  const list = useMemo(() => pickList(playlists, ids, query, made), [playlists, ids, query, made]);
  const one = tracks.length === 1;
  const what = one ? `"${tracks[0]!.title}"` : plural(tracks.length, 'song');

  const stateOf = (row: PickRow): PickState => {
    const o = optimistic[row.playlist.id];
    return o && o.since === row.playlist.updatedAt ? o.state : row.state;
  };

  const toggle = (row: PickRow) => {
    const p = row.playlist;
    if (row.lockedReason || busy.includes(p.id)) return;
    const action = pickAction(stateOf(row));
    setBusy((b) => [...b, p.id]);
    setOptimistic((o) => ({ ...o, [p.id]: { state: action === 'add' ? 'in' : 'out', since: p.updatedAt } }));
    void runAction(async () => {
      try {
        if (action === 'add') {
          await addSongsToPlaylist(p.id, tracks);
          setSaid(`Added ${what} to ${p.name}`);
          return;
        }
        const removed = await removeSongsFromPlaylist(p.id, ids);
        setSaid(`Removed ${what} from ${p.name}`);
        toast({
          title: `Removed from ${p.name}`,
          description: one ? tracks[0]!.title : plural(tracks.length, 'song'),
          action: { label: 'Undo', onClick: () => void runAction(() => restoreToPlaylist(removed)) },
        });
      } catch (err) {
        setOptimistic(({ [p.id]: _gone, ...rest }) => rest);
        throw err;
      }
    }).finally(() => setBusy((b) => b.filter((id) => id !== p.id)));
  };

  const create = () =>
    runAction(async () => {
      const p = await createPlaylistWith(name.trim() || 'New playlist', tracks);
      setMade((m) => [p.id, ...m]);
      setQuery('');
      setNaming(false);
      setName('');
      setSaid(`Made ${p.name} with ${what} in it`);
      requestAnimationFrame(() => newBtn.current?.focus());
    });

  const startNaming = () => {
    setName(query.trim());
    setNaming(true);
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      size="sm"
      className="aw-picker"
      title="Add to a playlist"
      description={one ? `${tracks[0]!.title} · ${tracks[0]!.artist}` : plural(tracks.length, 'song')}
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      {list.searchable && (
        <TextField
          className="aw-picker__search"
          icon={Search}
          type="search"
          value={query}
          onChange={setQuery}
          placeholder="Find a playlist"
          aria-label="Find a playlist"
          autoComplete="off"
          enterKeyHint="search"
          {...(desktop ? { 'data-autofocus': true } : {})}
        />
      )}
      <div className="aw-pick-list" role="group" aria-label="Playlists">
        {naming ? (
          <form
            className="aw-picker__new"
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <span className="aw-pick__new" aria-hidden>
              <Plus />
            </span>
            <TextField
              className="aw-picker__name"
              value={name}
              onChange={setName}
              placeholder="Name"
              aria-label="Name of the new playlist"
              maxLength={80}
              autoFocus
            />
            <Button type="submit" variant="primary" size="sm">
              Create
            </Button>
          </form>
        ) : (
          <button ref={newBtn} type="button" className="aw-pick" onClick={startNaming}>
            <span className="aw-pick__new" aria-hidden>
              <Plus />
            </span>
            <span className="aw-pick__text">
              <span className="aw-pick__title">New playlist</span>
              <span className="aw-pick__meta">With {what} in it</span>
            </span>
          </button>
        )}
        {list.rows.map((row) => (
          <PickButton key={row.playlist.id} row={row} state={stateOf(row)} busy={busy.includes(row.playlist.id)} onToggle={() => toggle(row)} />
        ))}
        {query && !list.rows.length && !list.locked.length && <p className="aw-picker__none">No playlist called "{query.trim()}".</p>}
        {list.locked.length > 0 && (
          <>
            <p className="aw-picker__section">From other apps</p>
            {list.locked.map((row) => (
              <PickButton key={row.playlist.id} row={row} state={row.state} />
            ))}
          </>
        )}
      </div>
      <p className="sr-only" role="status" aria-live="polite">
        {said}
      </p>
    </Sheet>
  );
}

function PickButton({ row, state, busy, onToggle }: { row: PickRow; state: PickState; busy?: boolean; onToggle?: () => void }) {
  const p = row.playlist;
  const locked = Boolean(row.lockedReason);
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === 'in' ? true : state === 'some' ? 'mixed' : false}
      aria-busy={busy || undefined}
      className={cx('aw-pick', locked && 'aw-pick--locked')}
      disabled={locked}
      data-playlist={p.id}
      data-state={state}
      onClick={onToggle}
    >
      <PlaylistCover playlist={p} size={44} />
      <span className="aw-pick__text">
        <span className="aw-pick__title aw-truncate">{p.name}</span>
        <span className="aw-pick__meta aw-truncate">{row.lockedReason ?? plural(p.trackIds.length, 'song')}</span>
      </span>
      <span className={cx('aw-pickbox', `aw-pickbox--${state}`)} aria-hidden>
        {state === 'in' ? <Check /> : state === 'some' ? <Minus /> : null}
      </span>
    </button>
  );
}
