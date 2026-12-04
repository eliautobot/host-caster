// Stations that play only an artist or an album ("Playing only" chips). A focus is per device and per station (kv,
// never synced, focusStore.ts), set from the station's Up next or by asking the hosts (focusAsk.ts). This file is pure:
// what a focus is, which songs match it, the suggestions for the search and the words for it.
import { albumArtistOf, albumIdOf, byAlbumOrder, VARIOUS_ARTISTS } from '../library/group';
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

/** how well a name (normalized) matches the query: exact, starts with, a word starts with, else contains */
const rank = (n: string, q: string) => (n === q ? 0 : n.startsWith(q) ? 1 : n.split(' ').some((w) => w.startsWith(q)) ? 2 : 3);
const collate = new Intl.Collator().compare;

/** What the search needs of a station's songs, worked out once per song list: the search runs on every key typed. */
interface FocusIndex {
  /** the artists people say, in the order first seen: name, normalized name, songs that credit them, first cover */
  artists: { name: string; key: string; count: number; artworkId?: string; artUrl?: string }[];
  /** the songs with an album: the album's id, normalized title and artist */
  albums: { t: Track; id: string; title: string; by: string; artist: string }[];
}

const indexes = new WeakMap<readonly Track[], FocusIndex>();

function focusIndex(tracks: readonly Track[]): FocusIndex {
  const hit = indexes.get(tracks);
  if (hit) return hit;
  // names repeat (an artist's songs, an album's songs): each is normalized once
  const seen = new Map<string, string>();
  const n = (s: string) => {
    let v = seen.get(s);
    if (v === undefined) seen.set(s, (v = norm(s)));
    return v;
  };
  const credits = new Map<string, number>();
  const shown = new Map<string, FocusIndex['artists'][number]>();
  const albums: FocusIndex['albums'] = [];
  for (const t of tracks) {
    if (t.source === 'stream') continue;
    // an artist counts every song that credits them (as the queue plays them), each song once
    for (const key of new Set(creditedArtists(t).map(n))) if (key) credits.set(key, (credits.get(key) ?? 0) + 1);
    for (const name of shownArtists(t)) {
      const key = n(name);
      if (!key) continue;
      const a = shown.get(key);
      if (a) {
        a.artworkId ??= t.artworkId;
        a.artUrl ??= t.artUrl;
      } else shown.set(key, { name, key, count: 0, artworkId: t.artworkId, artUrl: t.artUrl });
    }
    if (t.album.trim()) {
      const artist = albumArtistOf(t);
      albums.push({ t, id: albumIdOf(t), title: n(t.album), by: n(artist), artist });
    }
  }
  for (const a of shown.values()) a.count = credits.get(a.key) ?? 0;
  const ix = { artists: [...shown.values()], albums };
  indexes.set(tracks, ix);
  return ix;
}

/** The first `k` of `list` in `cmp` order (equal ones keep their order), without sorting all of it. */
function first<T>(list: Iterable<T>, k: number, cmp: (a: T, b: T) => number): T[] {
  const out: T[] = [];
  if (k <= 0) return out;
  for (const x of list) {
    if (out.length === k && cmp(x, out[k - 1]!) >= 0) continue;
    let i = out.length;
    while (i > 0 && cmp(x, out[i - 1]!) < 0) i--;
    out.splice(i, 0, x);
    if (out.length > k) out.pop();
  }
  return out;
}

/**
 * The search's suggestions among `tracks` (the station's songs): artists and albums whose name (an album: or its
 * artist's) has every word of `query`, best first (exact, starts with, a word starts with), then by song count. Empty
 * query = the biggest ones. The songs are indexed once per list (focusIndex), so a key typed only filters the index:
 * a big library stays as quick as a small one.
 */
export function focusSuggestions(tracks: readonly Track[], query: string, max = 6): { artists: FocusSuggestion[]; albums: FocusSuggestion[] } {
  const ix = focusIndex(tracks);
  const q = norm(query);
  const words = q.split(' ').filter(Boolean);
  const has = (hay: string) => words.every((w) => hay.includes(w));
  type Ranked = FocusSuggestion & { key: string };
  const order = (a: Ranked, b: Ranked) => (q ? rank(a.key, q) - rank(b.key, q) : 0) || b.count - a.count || collate(a.pick.name, b.pick.name);

  const artists: Ranked[] = [];
  for (const a of ix.artists) {
    if (words.length && !has(a.key)) continue;
    artists.push({ pick: { kind: 'artist', name: a.name }, count: a.count, artworkId: a.artworkId, artUrl: a.artUrl, key: a.key });
  }

  // an album by its title or its artist ("lumen" lists Lumen Drive's albums too, after the titles that match); its
  // songs that match make it up (a compilation's artist lists only their songs)
  const groups = new Map<string, { title: string; key: string; artist: string; count: number; artworkId?: string; art?: Track }>();
  for (const s of ix.albums) {
    if (words.length && !has(s.title) && !has(s.by)) continue;
    let g = groups.get(s.id);
    if (!g) groups.set(s.id, (g = { title: s.t.album, key: s.title, artist: s.artist, count: 0 }));
    g.count++;
    if (!s.t.albumArtist && g.artist !== VARIOUS_ARTISTS && s.artist !== g.artist) g.artist = VARIOUS_ARTISTS;
    g.artworkId ??= s.t.artworkId;
    // the cover link of its first song (album order) that has one
    if (s.t.artUrl && (!g.art || byAlbumOrder(s.t, g.art) < 0)) g.art = s.t;
  }
  const albums: Ranked[] = [...groups.values()].map((g) => ({
    pick: { kind: 'album', name: g.title, artist: g.artist },
    count: g.count,
    artworkId: g.artworkId,
    artUrl: g.art?.artUrl,
    sub: g.artist,
    key: g.key,
  }));
  const plain = ({ key: _key, ...o }: Ranked): FocusSuggestion => o;
  return { artists: first(artists, max, order).map(plain), albums: first(albums, max, order).map(plain) };
}
