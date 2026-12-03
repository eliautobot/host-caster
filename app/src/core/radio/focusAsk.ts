// What a listener's words ask of the music (pure): play everything again, only an artist or album, or one song (today's
// song request, requests.ts). Used by calls, Message the hosts, call-ins and AI apps' request_song (focusTake.ts).
// Song, artist or album: "album"/"record" -> album; "artist", "some X", "songs by X", "only X" -> artist (an album when
// only an album has that name); otherwise an exact name (title -> song, artist -> artist, album -> album), else the best
// match. The station's songs are searched first, then the whole library (the hosts offer it).
import { isQuestionNotOrder } from '../agent/question';
import { groupAlbums } from '../library/group';
import type { Track } from '../types';
import { creditedArtists, matchesPick, type FocusPick } from './focus';
import { isMood, norm, requestScore, words } from './requests';

export type MusicAsk =
  | { kind: 'clear' }
  | {
      kind: 'ask';
      /** the name(s) asked for, cleaned up ("rumours by fleetwood mac") */
      query: string;
      /** the same before the kind words went ("the album 120 album"): for names that hold them ("Album 120", "The Band") */
      named?: string;
      /** the words said which kind it is */
      hint?: 'artist' | 'album';
      /** "only X", "just play X": an artist or album rather than one song */
      only: boolean;
      /** "also X", "add X": added to the picks, else it replaces them */
      add: boolean;
    };

const INTENT = /\b(play|put on|spin|queue(?: up)?|request|hear|blast|throw on|give me|switch to|change to|go with)\b/i;
const ONLY = /\b(only|just|nothing but|exclusively)\b/i;
/** "only Fleetwood Mac" with no "play": a short name after it, never a sentence ("only if you want") */
const ONLY_LEAD = /^(?:(?:hey|ok|okay|so|now|please|can you|could you|would you)\W+)*(?:only|nothing but|exclusively)\s+(?!(?:if|when|because|for|a|one|once|you|i|we|it|that|this|then|now)\b)/i;
const ALBUM_WORD = /\b(album|record|lp)\b/i;
const ARTIST_WORD = /\b(artist|band|singer|songs by|music by|stuff by|tracks by|anything by|everything by|more (?:of|from|by)|some)\b/i;
const ADD_WORD = /\b(also|too|as well|add|mix in|throw in|in the mix|to the mix|plus)\b/i;
const CLEAR = [
  /\b(?:play|put on|go|get|switch|bring|take (?:it|us)|back)\b.*\b(?:everything|all (?:the |of the )?(?:songs|music|tracks)|(?:the )?(?:whole|full|entire|normal|regular|usual) (?:station|mix|playlist|rotation|thing|library|music|list)|normal)\b/i,
  /^\W*(?:(?:ok|okay|alright|now|and)\W+)?(?:everything|the whole station|whole station|all of it|all the songs)(?: again)?(?: please)?\W*$/i,
  /\b(?:stop|quit|no more) (?:playing )?(?:only|just)\b/i,
  /\b(?:clear|remove|drop|reset|cancel) (?:the )?(?:filter|focus|chips?)\b/i,
];
/** "play everything by Fleetwood Mac" asks for an artist, never everything */
const EVERYTHING_OF = /\b(?:everything|all (?:the |of the )?(?:songs|music|tracks)) (?:by|from|of|on)\s+\w/i;

const STRIP =
  /\b(can|could|would|will|you|please|pls|me|us|some|something|a little|little|bit|of|the song|song|songs|track|tracks|tune|tunes|music|stuff|by the|next|now|for me|for us|right|after this|i want to|i'd like to|i would like to|i want|love to|let's|lets|hear|play|playing|put on|spin|queue up|queue|request|blast|throw on|give me|switch to|change to|go with|again|one more time|maybe|only|just|nothing but|exclusively|anything|everything|more|also|too|as well|add|mix in|throw in|in the mix|to the mix|plus|on repeat|for a while|for now|from my library|from the library|the whole thing|thanks|thank you|hey|ok|okay|so)\b/gi;

/** What the words ask of the music; undefined = nothing about the music (or a question about it). */
export function parseMusicAsk(said: string, opts: { intent?: boolean } = {}): MusicAsk | undefined {
  const s = said.replace(/[’]/g, "'").trim();
  if (!s) return undefined;
  if (CLEAR.some((re) => re.test(s)) && !EVERYTHING_OF.test(s) && !isQuestionNotOrder(s, 'the whole station')) return { kind: 'clear' };
  const m = INTENT.exec(s);
  const only = ONLY_LEAD.test(s) || Boolean(m && ONLY.test(s));
  if (!m && !only && !opts.intent) return undefined;
  const lead = m ?? ONLY.exec(s);
  const after = lead ? s.slice(lead.index + lead[0].length) : s;
  // "the album X", "the X record", "artist X": the kind word goes, a name with it stays ("Ghost Band")
  const named = norm(after.replace(STRIP, ' ').replace(/[?!.]+/g, ' ')).replace(/^(?:by|from|on)\s+/, '');
  const query =
    named
      .replace(/^(?:the\s+)?(?:album|record|lp|artist|band|singer)(?:\s+(?:called|named))?\s+/, '')
      .replace(/\s+(?:album|record|lp)$/, '')
      .replace(/^(?:by|from|on)\s+/, '') || named;
  if (!query || isMood(query) || isQuestionNotOrder(s, query)) return undefined;
  if (!m && !opts.intent && query.split(' ').length > 5) return undefined;
  const album = ALBUM_WORD.test(s);
  const artist = !album && (ARTIST_WORD.test(s) || (only && !m));
  return {
    kind: 'ask',
    query,
    ...(named !== query ? { named } : {}),
    ...(album ? { hint: 'album' as const } : artist ? { hint: 'artist' as const } : {}),
    only,
    add: !only && ADD_WORD.test(s),
  };
}

export type Resolved = { kind: 'song' } | { kind: 'pick'; pick: FocusPick; count: number };

interface Names {
  artists: Map<string, string>;
  albums: { pick: FocusPick; key: string; by: string }[];
}

function names(tracks: readonly Track[]): Names {
  const artists = new Map<string, string>();
  for (const t of tracks) {
    if (t.source === 'stream') continue;
    for (const a of creditedArtists(t)) {
      const key = norm(a);
      if (key && !artists.has(key)) artists.set(key, a.trim());
    }
  }
  const albums = groupAlbums(tracks.filter((t) => t.album.trim())).map((al) => ({ pick: { kind: 'album' as const, name: al.title, artist: al.artist }, key: norm(al.title), by: norm(al.artist) }));
  return { artists, albums };
}

const count = (tracks: readonly Track[], p: FocusPick) => tracks.filter((t) => matchesPick(t, p)).length;
const variants = (q: string) => [...new Set([q, q.replace(/^the /, '')])].filter(Boolean);
/** the uncut name without "the" in front and the kind word after it ("the album 120 album" -> "album 120") */
const namedVariants = (q: string | undefined) => {
  if (!q) return [];
  const out = new Set<string>();
  for (const a of variants(q)) {
    out.add(a);
    out.add(a.replace(/\s+(?:album|record|lp)$/, ''));
  }
  return [...out].filter(Boolean);
};

/**
 * The song, artist or album `ask` names among `tracks` (undefined: none). Exact names first (title, artist, album;
 * an artist or album for "only"), then the best match by words (a name inside the request; for a song its title).
 */
export function resolveAsk(ask: Extract<MusicAsk, { kind: 'ask' }>, tracks: readonly Track[]): Resolved | undefined {
  const songs = tracks.filter((t) => t.source !== 'stream');
  if (!songs.length) return undefined;
  const n = names(songs);
  const artistPick = (key: string): Resolved => {
    const pick: FocusPick = { kind: 'artist', name: n.artists.get(key)! };
    return { kind: 'pick', pick, count: count(songs, pick) };
  };
  const albumPick = (al: Names['albums'][number]): Resolved => ({ kind: 'pick', pick: al.pick, count: count(songs, al.pick) });
  // "some Dreams" is still the song Dreams when no artist or album has that name; "the album X" is never a song
  const kinds: ('song' | 'artist' | 'album')[] =
    ask.hint === 'album' ? ['album', 'artist'] : ask.hint === 'artist' || ask.only ? ['artist', 'album', 'song'] : ['song', 'artist', 'album'];

  // exact names (the cleaned-up name first, then the name as said, for names that hold a kind word)
  const tries = [...new Set([...variants(ask.query), ...namedVariants(ask.named)])];
  for (const kind of kinds) {
    for (const q of tries) {
      if (kind === 'song' && songs.some((t) => norm(t.title) === q)) return { kind: 'song' };
      if (kind === 'artist' && n.artists.has(q)) return artistPick(q);
      if (kind === 'album') {
        const al = n.albums.find((a) => a.key === q);
        if (al) return albumPick(al);
      }
    }
  }

  // the best match: a name inside the request ("rumours by fleetwood mac", "dreams please")
  const q = ` ${ask.query} `;
  const qWords = new Set(words(ask.query));
  let best: { r: Resolved; score: number } | undefined;
  const consider = (r: Resolved, score: number) => {
    if (score >= 5 && (!best || score > best.score)) best = { r, score };
  };
  if (kinds.includes('song')) {
    for (const t of songs) {
      const score = requestScore(q, qWords, t);
      // a song needs its title in the request (an artist alone is the artist); a name wins after "only" or "some"
      if (score >= 6) consider({ kind: 'song' }, score - (ask.only || ask.hint ? 3 : 0));
    }
  }
  if (kinds.includes('album')) {
    for (const al of n.albums) {
      if (al.key.length < 2 || !q.includes(` ${al.key} `)) continue;
      // its artist named too ("rumours by fleetwood mac"); a self-titled album gets nothing more for it
      const by = al.by && al.by !== al.key && q.replace(` ${al.key} `, ' ').includes(` ${al.by} `) ? 5 : 0;
      consider(albumPick(al), 10 + al.key.length / 10 + by + (ask.hint === 'album' ? 3 : 0));
    }
  }
  if (kinds.includes('artist')) {
    for (const key of n.artists.keys()) {
      if (key.length < 2 || !q.includes(` ${key} `)) continue;
      consider(artistPick(key), 9 + key.length / 10 + (ask.hint === 'artist' ? 3 : 0));
    }
  }
  return best?.r;
}
