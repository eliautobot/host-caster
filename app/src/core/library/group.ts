// Albums, artists, sorting and search over the track list (pure).
import type { Track } from '../types';
import { hash53, norm } from './text';

export interface Album {
  id: string;
  title: string;
  artist: string;
  year?: number;
  artworkId?: string;
  tracks: Track[];
  durationMs: number;
  addedAt: number;
}

export interface Artist {
  id: string;
  name: string;
  artworkId?: string;
  tracks: Track[];
  albums: Album[];
}

export type TrackSort = 'added' | 'title' | 'artist' | 'album' | 'plays' | 'recent';

const UNKNOWN_ALBUM = 'Unknown album';
const UNKNOWN_ARTIST = 'Unknown artist';

export const VARIOUS_ARTISTS = 'Various artists';

export const albumArtistOf = (t: Track) => t.albumArtist || t.artist || UNKNOWN_ARTIST;

/** folder of a song imported with its folder ('Mix/CD1/01.mp3' -> 'mix/cd1'), else undefined */
const folderOf = (t: Track) => {
  const p = t.file?.path;
  const i = p ? p.lastIndexOf('/') : -1;
  return i > 0 ? norm(p!.slice(0, i)) : undefined;
};

/**
 * Album identity: the album artist tag when there is one; otherwise songs of one album name in the same folder
 * belong together even with different artists (compilations without tags); otherwise album name + artist.
 */
export function albumIdOf(t: Track): string {
  const by = t.albumArtist ? norm(t.albumArtist) : folderOf(t) ? `dir:${folderOf(t)}` : norm(albumArtistOf(t));
  return `al-${hash53(`${by}\u0000${norm(t.album || UNKNOWN_ALBUM)}`)}`;
}

export function artistIdOf(name: string): string {
  return `ar-${hash53(norm(name || UNKNOWN_ARTIST))}`;
}

// one collator each, made once: localeCompare with options builds a new one on every comparison, which is what made
// sorting (and grouping) a big library slow
const byBase = new Intl.Collator(undefined, { sensitivity: 'base' }).compare;
const byBaseNumeric = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true }).compare;

/** album order: disc, track number, then title */
export function byAlbumOrder(a: Track, b: Track): number {
  return (
    (a.discNo ?? 1) - (b.discNo ?? 1) ||
    (a.trackNo ?? 9999) - (b.trackNo ?? 9999) ||
    byBase(a.title, b.title)
  );
}

export function groupAlbums(tracks: readonly Track[]): Album[] {
  const map = new Map<string, Album>();
  for (const t of tracks) {
    if (t.source === 'stream') continue;
    const id = albumIdOf(t);
    let al = map.get(id);
    if (!al) {
      al = { id, title: t.album || UNKNOWN_ALBUM, artist: albumArtistOf(t), tracks: [], durationMs: 0, addedAt: t.addedAt };
      map.set(id, al);
    }
    al.tracks.push(t);
    if (!t.albumArtist && al.artist !== VARIOUS_ARTISTS && albumArtistOf(t) !== al.artist) al.artist = VARIOUS_ARTISTS;
    al.durationMs += t.durationMs || 0;
    al.addedAt = Math.max(al.addedAt, t.addedAt);
    al.year ??= t.year;
    al.artworkId ??= t.artworkId;
  }
  const out = [...map.values()];
  for (const al of out) al.tracks.sort(byAlbumOrder);
  return out.sort((a, b) => byBase(a.title, b.title));
}

export function groupArtists(tracks: readonly Track[]): Artist[] {
  const map = new Map<string, Artist>();
  for (const t of tracks) {
    if (t.source === 'stream') continue;
    const name = t.artist || UNKNOWN_ARTIST;
    const id = artistIdOf(name);
    let ar = map.get(id);
    if (!ar) map.set(id, (ar = { id, name, tracks: [], albums: [] }));
    ar.tracks.push(t);
    ar.artworkId ??= t.artworkId;
  }
  const out = [...map.values()];
  for (const ar of out) ar.albums = groupAlbums(ar.tracks);
  return out.sort((a, b) => byBase(a.name, b.name));
}

export function sortTracks(tracks: readonly Track[], sort: TrackSort): Track[] {
  const cmp = byBaseNumeric;
  const list = tracks.slice();
  switch (sort) {
    case 'title':
      return list.sort((a, b) => cmp(a.title, b.title));
    case 'artist':
      return list.sort((a, b) => cmp(a.artist, b.artist) || cmp(a.album, b.album) || byAlbumOrder(a, b));
    case 'album':
      return list.sort((a, b) => cmp(a.album, b.album) || byAlbumOrder(a, b));
    case 'plays':
      return list.sort((a, b) => (b.playCount ?? 0) - (a.playCount ?? 0) || cmp(a.title, b.title));
    case 'recent':
      return list.sort((a, b) => (b.lastPlayedAt ?? 0) - (a.lastPlayedAt ?? 0) || b.addedAt - a.addedAt);
    default:
      return list.sort((a, b) => b.addedAt - a.addedAt);
  }
}

/** a song's searchable text, normalized once per song (and again only when its tags change) */
const searchText = new WeakMap<Track, { raw: string; hay: string }>();
function hayOf(t: Track): string {
  const raw = `${t.title} ${t.artist} ${t.albumArtist ?? ''} ${t.album} ${t.genre ?? ''}`;
  const hit = searchText.get(t);
  if (hit?.raw === raw) return hit.hay;
  const hay = norm(raw);
  searchText.set(t, { raw, hay });
  return hay;
}

/** Every word must appear in title, artist, album or genre. */
export function searchTracks(tracks: readonly Track[], query: string): Track[] {
  const words = norm(query).split(' ').filter(Boolean);
  if (!words.length) return tracks.slice();
  return tracks.filter((t) => {
    const hay = hayOf(t);
    return words.every((w) => hay.includes(w));
  });
}

// names (albums, artists, playlists) normalized once: a search checks the same ones on every key
const normNames = new Map<string, string>();
let lastQuery: { query: string; words: string[] } | undefined;

export function matchesName(name: string, query: string): boolean {
  if (lastQuery?.query !== query) lastQuery = { query, words: norm(query).split(' ').filter(Boolean) };
  const { words } = lastQuery;
  if (!words.length) return false;
  let hay = normNames.get(name);
  if (hay === undefined) {
    if (normNames.size >= 50_000) normNames.clear();
    normNames.set(name, (hay = norm(name)));
  }
  return words.every((w) => hay.includes(w));
}
