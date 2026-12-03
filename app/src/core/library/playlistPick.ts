// "Add to a playlist" (the picker beside the like heart and in the song menu): which playlists hold the songs, which
// can be changed here, and toggling songs in and out of a playlist (with undo).
import { db, getPlaylist, savePlaylist } from '../db';
import type { Playlist, Track } from '../types';
import { createPlaylist } from './playlists';
import { norm } from './text';

/** 'in': every song is in the playlist; 'some': some of them (several songs); 'out': none */
export type PickState = 'in' | 'some' | 'out';

/** The picker shows a search field from this many playlists on. */
export const PICK_SEARCH_FROM = 8;

export interface PickRow {
  playlist: Playlist;
  state: PickState;
  /** set when the playlist cannot be changed here (it follows another app, or it is locked on this device) */
  lockedReason?: string;
}

export function pickState(playlistTrackIds: readonly string[], songIds: readonly string[]): PickState {
  const songs = [...new Set(songIds)];
  if (!songs.length) return 'out';
  const have = new Set(playlistTrackIds);
  const n = songs.filter((id) => have.has(id)).length;
  return n === 0 ? 'out' : n === songs.length ? 'in' : 'some';
}

/** What a tap does: a playlist that has every song loses them; otherwise the missing songs are added. */
export const pickAction = (state: PickState): 'add' | 'remove' => (state === 'in' ? 'remove' : 'add');

/**
 * Why a playlist cannot be changed from the picker, or undefined when it can. Imports from Spotify, YouTube and a
 * music server are filled again from that app on the next import, so songs added here would go away; a locked list
 * (another device's, this device does not hold the Your devices key) is only shown here.
 */
export function playlistLockedReason(p: Pick<Playlist, 'source' | 'nameSealed'>): string | undefined {
  if (p.nameSealed) return 'Locked on this device';
  if (p.source === 'spotify') return 'Follows Spotify, change it there';
  if (p.source === 'youtube') return 'Follows YouTube, change it there';
  if (p.source === 'subsonic') return 'Follows your music server';
  return undefined;
}

export interface PickList {
  /** playlists the songs can go into, in name order; ones made in this picker first */
  rows: PickRow[];
  /** playlists that follow another app (or are locked), shown greyed out with the reason */
  locked: PickRow[];
  /** show the search field */
  searchable: boolean;
}

/**
 * The picker's rows for these songs. `query` filters by name (accents and case ignored); `pinned` (playlist ids made in
 * this picker, newest first) come first so a new playlist does not land somewhere down a long list.
 */
export function pickList(playlists: readonly Playlist[], songIds: readonly string[], query = '', pinned: readonly string[] = []): PickList {
  const q = norm(query);
  const rank = (p: Playlist) => {
    const i = pinned.indexOf(p.id);
    return i < 0 ? pinned.length : i;
  };
  const rows: PickRow[] = [];
  const locked: PickRow[] = [];
  const sorted = [...playlists].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  for (const playlist of sorted) {
    if (q && !norm(playlist.name).includes(q)) continue;
    const lockedReason = playlistLockedReason(playlist);
    const row: PickRow = { playlist, state: pickState(playlist.trackIds, songIds), ...(lockedReason ? { lockedReason } : {}) };
    (lockedReason ? locked : rows).push(row);
  }
  return { rows, locked, searchable: playlists.length >= PICK_SEARCH_FROM };
}

/**
 * Songs the player plays that are not in the library yet (a server song played from a list) are saved first, like a
 * like does, so the playlist points at a song this device and the others know.
 */
async function keepInLibrary(tracks: readonly Track[]): Promise<void> {
  const unique = [...new Map(tracks.map((t) => [t.id, t])).values()];
  const have = await db.tracks.bulkGet(unique.map((t) => t.id));
  const missing = unique.filter((_, i) => !have[i]);
  if (missing.length) await db.tracks.bulkPut(missing);
}

function assertEditable(p: Playlist | undefined): Playlist {
  if (!p) throw new Error('Playlist not found');
  const why = playlistLockedReason(p);
  if (why) throw new Error(`${p.name}: ${why}`);
  return p;
}

/** Adds the songs that are not in the playlist yet (at the end). */
export async function addSongsToPlaylist(playlistId: string, tracks: readonly Track[]): Promise<{ added: number }> {
  const p = assertEditable(await getPlaylist(playlistId));
  await keepInLibrary(tracks);
  const have = new Set(p.trackIds);
  const fresh = [...new Set(tracks.map((t) => t.id))].filter((id) => !have.has(id));
  if (fresh.length) await savePlaylist({ ...p, trackIds: [...p.trackIds, ...fresh] });
  return { added: fresh.length };
}

/** Where removed songs were, so undo puts them back in their places. */
export interface Removed {
  playlistId: string;
  /** [position in the playlist before the removal, track id], in order */
  entries: [number, string][];
}

/** Takes the songs out of the playlist (every time they appear in it). */
export async function removeSongsFromPlaylist(playlistId: string, songIds: readonly string[]): Promise<Removed> {
  const p = assertEditable(await getPlaylist(playlistId));
  const gone = new Set(songIds);
  const entries: [number, string][] = [];
  p.trackIds.forEach((id, i) => gone.has(id) && entries.push([i, id]));
  if (entries.length) await savePlaylist({ ...p, trackIds: p.trackIds.filter((id) => !gone.has(id)) });
  return { playlistId, entries };
}

/** Undo of removeSongsFromPlaylist: the songs go back where they were (songs added again meanwhile stay once). */
export async function restoreToPlaylist(removed: Removed): Promise<void> {
  const p = await getPlaylist(removed.playlistId);
  if (!p || !removed.entries.length) return;
  // a song that is in the playlist again (added back meanwhile) is not doubled; one that was there twice comes back twice
  const present = new Set(p.trackIds);
  const next = [...p.trackIds];
  for (const [at, id] of removed.entries) {
    if (!present.has(id)) next.splice(Math.min(at, next.length), 0, id);
  }
  if (next.length !== p.trackIds.length) await savePlaylist({ ...p, trackIds: next });
}

/** "New playlist" in the picker: made with these songs in it. */
export async function createPlaylistWith(name: string, tracks: readonly Track[]): Promise<Playlist> {
  await keepInLibrary(tracks);
  return createPlaylist(name, [...new Set(tracks.map((t) => t.id))]);
}
