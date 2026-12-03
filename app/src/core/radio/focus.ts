// Stations that play only an artist or an album ("Playing only" chips). A focus is per device and per station (kv,
// never synced, focusStore.ts), set from the station's Up next or by asking the hosts (focusAsk.ts). This file is pure:
// what a focus is, which songs match it, the suggestions for the search and the words for it.
import { albumArtistOf, groupAlbums, VARIOUS_ARTISTS } from '../library/group';
import { norm } from '../library/text';
import type { Station, Track } from '../types';

export interface FocusPick {
  kind: 'artist' | 'album';
  /** the artist's name, or the album's title */
  name: string;
  /** an album's artist (its album artist, else its artist); none = any album of that name */
  artist?: string;
}

export interface StationFocus {
  /** several picks = songs that match any of them */
  picks: FocusPick[];
  /** 'station': the station's own songs; 'library': the whole library's (the hosts offered it, the listener said yes) */
  scope: 'station' | 'library';
}

/** Streams and any-music-app stations have no focus (one endless stream, or another app picks the songs). */
export function canFocus(station: Pick<Station, 'sources'> | undefined): boolean {
  return Boolean(station?.sources.length) && !station!.sources.some((s) => s.kind === 'stream' || s.kind === 'anyapp');
}

const FEAT = /\s*[([]?\s*\b(?:feat\.?|ft\.?|featuring)\s+/i;
const PARTS = /\s*(?:,|&|\/|\s+and\s+|\s+x\s+)\s*/i;

/** "Dua Lipa feat. DaBaby" -> { main: "Dua Lipa", featured: ["DaBaby"] }; the parts of "A, B & C" count one by one. */
export function splitCredit(s: string): { main: string; featured: string[] } {
  const m = FEAT.exec(s);
  if (!m) return { main: s.trim(), featured: [] };
  const rest = s
    .slice(m.index + m[0].length)
    .replace(/[)\]].*$/, '')
    .trim();
  const parts = rest.split(PARTS).map((p) => p.trim()).filter(Boolean);
  return { main: s.slice(0, m.index).trim(), featured: [...new Set([rest, ...parts])].filter(Boolean) };
}

/** Everyone a song credits: its artist (and the part before "feat."), the featured artists (also in the title), the album artist. */
export function creditedArtists(t: Pick<Track, 'artist' | 'albumArtist' | 'title'>): string[] {
  const a = splitCredit(t.artist || '');
  const inTitle = splitCredit(t.title || '').featured;
  return [...new Set([t.artist, a.main, ...a.featured, ...inTitle, t.albumArtist ?? ''].map((x) => x.trim()).filter(Boolean))];
}

/** The names people say: the artist before "feat." and the featured ones (suggestions list these). */
function shownArtists(t: Track): string[] {
  // "A & B" is listed as A and B (featured[0] is the whole credit)
  const each = (f: string[]) => (f.length > 1 ? f.slice(1) : f);
  const a = splitCredit(t.artist || '');
  const out = [a.main, ...each(a.featured), ...each(splitCredit(t.title || '').featured)];
  if (t.albumArtist && norm(t.albumArtist) !== norm(VARIOUS_ARTISTS)) out.push(t.albumArtist);
  return [...new Set(out.map((x) => x.trim()).filter(Boolean))];
}

export function matchesPick(t: Track, p: FocusPick): boolean {
  const want = norm(p.name);
  if (!want) return false;
  if (p.kind === 'artist') return creditedArtists(t).some((a) => norm(a) === want);
  if (norm(t.album) !== want) return false;
  if (!p.artist || norm(p.artist) === norm(VARIOUS_ARTISTS)) return true;
  const by = norm(p.artist);
  return norm(albumArtistOf(t)) === by || creditedArtists(t).some((a) => norm(a) === by);
}

export const matchesFocus = (t: Track, f: StationFocus): boolean => f.picks.some((p) => matchesPick(t, p));

export const samePick = (a: FocusPick, b: FocusPick): boolean =>
  a.kind === b.kind && norm(a.name) === norm(b.name) && (a.kind === 'artist' || !a.artist || !b.artist || norm(a.artist) === norm(b.artist));

/** Adds a pick (once). */
export function withPick(f: StationFocus | undefined, p: FocusPick, scope?: StationFocus['scope']): StationFocus {
  const picks = f?.picks ?? [];
  return { picks: picks.some((x) => samePick(x, p)) ? picks : [...picks, p], scope: scope === 'library' || f?.scope === 'library' ? 'library' : 'station' };
}

/** Takes a pick away; no pick left = no focus (undefined). */
export function withoutPick(f: StationFocus | undefined, p: FocusPick): StationFocus | undefined {
  const picks = (f?.picks ?? []).filter((x) => !samePick(x, p));
  return picks.length ? { picks, scope: f!.scope } : undefined;
}

/** "Fleetwood Mac", "Rumours" (chips). */
export const pickLabel = (p: FocusPick): string => p.name;

/** Spoken: "Fleetwood Mac", "the album Rumours", "Fleetwood Mac and the album Rumours". */
export function focusWords(f: Pick<StationFocus, 'picks'>): string {
  const one = (p: FocusPick) => (p.kind === 'album' ? `the album ${p.name}` : p.name);
  const names = f.picks.map(one);
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** For screen readers and the chip on Home: "Playing only Fleetwood Mac and the album Rumours, from your library". */
export function focusSummary(f: StationFocus): string {
  return `Playing only ${focusWords(f)}${f.scope === 'library' ? ', from your library' : ''}`;
}

/** The break context's view of a focus (ContextPacket.focus). */
export function focusPacket(f: StationFocus, at: number): { words: string; names: string[]; scope: StationFocus['scope']; at: number } {
  return { words: focusWords(f), names: f.picks.map((p) => p.name), scope: f.scope, at };
}

export interface FocusSuggestion {
  pick: FocusPick;
  /** songs it would play */
  count: number;
  artworkId?: string;
  artUrl?: string;
  /** an album's artist, shown under its name */
  sub?: string;
}

const rank = (name: string, q: string) => {
  const n = norm(name);
  return n === q ? 0 : n.startsWith(q) ? 1 : n.split(' ').some((w) => w.startsWith(q)) ? 2 : 3;
};

function hits(name: string, words: string[]): boolean {
  const hay = norm(name);
  return words.every((w) => hay.includes(w));
}

/**
 * The search's suggestions among `tracks` (the station's songs): artists and albums whose name (an album: or its
 * artist's) has every word of `query`, best first (exact, starts with, a word starts with), then by song count. Empty
 * query = the biggest ones.
 */
export function focusSuggestions(tracks: readonly Track[], query: string, max = 6): { artists: FocusSuggestion[]; albums: FocusSuggestion[] } {
  const songs = tracks.filter((t) => t.source !== 'stream');
  const q = norm(query);
  const words = q.split(' ').filter(Boolean);
  const artists = new Map<string, FocusSuggestion>();
  for (const t of songs) {
    for (const name of shownArtists(t)) {
      const key = norm(name);
      if (!key || (words.length && !hits(name, words))) continue;
      const s = artists.get(key);
      if (s) {
        s.count++;
        s.artworkId ??= t.artworkId;
        s.artUrl ??= t.artUrl;
      } else artists.set(key, { pick: { kind: 'artist', name }, count: 1, artworkId: t.artworkId, artUrl: t.artUrl });
    }
  }
  // an artist counts every song that credits them (as the queue plays them)
  for (const s of artists.values()) s.count = songs.filter((t) => matchesPick(t, s.pick)).length;
  // an album by its title or its artist ("lumen" lists Lumen Drive's albums too, after the titles that match)
  const albums: FocusSuggestion[] = groupAlbums(songs.filter((t) => t.album.trim() && (!words.length || hits(t.album, words) || hits(albumArtistOf(t), words)))).map((al) => ({
    pick: { kind: 'album', name: al.title, artist: al.artist },
    count: al.tracks.length,
    artworkId: al.artworkId,
    artUrl: al.tracks.find((t) => t.artUrl)?.artUrl,
    sub: al.artist,
  }));
  const order = (a: FocusSuggestion, b: FocusSuggestion) => (q ? rank(a.pick.name, q) - rank(b.pick.name, q) : 0) || b.count - a.count || a.pick.name.localeCompare(b.pick.name);
  return { artists: [...artists.values()].sort(order).slice(0, max), albums: albums.sort(order).slice(0, max) };
}
