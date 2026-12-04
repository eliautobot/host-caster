// Song requests: "play Dreams by Fleetwood Mac" in a call-in, or request_song from an AI app (MCP inbox). The radio
// finds the song in the station's queue or the library and plays it next; the hosts confirm it, or say kindly that
// it is not in the listener's music. Matching is by words, so "can you play some fleetwood mac" also works.
// Your devices: a song that is a file here plays from here (never from another device), and a song only on a device
// that is offline is never promised: the answer says where it is.
import { isQuestionNotOrder } from '../agent/question';
import { getInbox, markInboxUsed } from '../context/sources';
import { getSettings, listTracks } from '../db';
import { remoteAvailable, remoteDeviceName } from '../devices/remoteInfo';
import { collapseCopies, playableCopy } from '../library/copies';
import { player } from '../player';
import type { Track, TrackSummary } from '../types';
import type { FocusTurn } from './focusLines';
import { wholeWordRe } from '../util/words';

export interface SongRequest {
  /** what the listener asked for, cleaned up */
  query: string;
  /** the song that plays next because of it; undefined = not found */
  found?: TrackSummary;
  /** not queued: the song is only on this other device (Your devices), which is offline right now (its name) */
  offline?: string;
}

export { offlineAnswer } from '../devices/remoteInfo';

/**
 * Asking for a song, in the languages listeners speak most (whole words in any script: JavaScript's \b only knows
 * Latin letters). English first; then Spanish, Portuguese, French, German, Italian and Russian.
 */
const ASK = [
  'throw on',
  'put on',
  'queue up',
  'play',
  'spin',
  'queue',
  'request',
  'hear',
  'blast',
  // Spanish
  'quiero escuchar',
  'ponme',
  'ponnos',
  'pon',
  'reproduce',
  'tócame',
  // Portuguese
  'quero ouvir',
  'coloca',
  'põe',
  'bota',
  // French
  'je veux écouter',
  'mets',
  'joue',
  // German
  'ich will hören',
  'spiel',
  'spiele',
  // Italian
  'voglio ascoltare',
  'metti',
  'suona',
  // Russian
  'хочу послушать',
  'включи',
  'включите',
  'поставь',
  'поставьте',
  'сыграй',
  'сыграйте',
  'запусти',
  'запустите',
];
const INTENT = wholeWordRe(ASK);
const FILLER = wholeWordRe(
  [
    // English (as before)
    'can',
    'could',
    'would',
    'will',
    'you',
    'please',
    'pls',
    'me',
    'us',
    'some',
    'something',
    'a little',
    'little',
    'bit',
    'of',
    'the song',
    'song',
    'track',
    'tune',
    'by the',
    'next',
    'now',
    'for me',
    'for us',
    'right',
    'after this',
    'i want to',
    "i'd like to",
    'i would like to',
    'love to',
    "let's",
    'lets',
    'again',
    'one more time',
    'maybe',
    'just',
    ...ASK,
    // the same politeness in the other languages (never words that could be part of a title)
    'por favor',
    'puedes',
    'podrías',
    'la canción',
    'canción',
    "s'il te plaît",
    "s'il vous plaît",
    'la chanson',
    'chanson',
    'bitte',
    'das lied',
    'per favore',
    'la canzone',
    'пожалуйста',
    'можешь',
    'можно',
    'песню',
    'песня',
    'трек',
    'мне',
    'нам',
  ],
  'g',
);

/** Lower case, accents off, brackets ("(Live)") out, every run of non-letters one space; letters of any script stay. */
export const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .normalize('NFC')
    .trim();

const MOOD = /^(?:(?:more|an?|something|some|really|very|super|kinda|bit)\s+)*(upbeat|chill|chilled|calm|relaxing|relaxed|happy|sad|slow|fast|energetic|mellow|party|dance|dancey|loud|quiet|soft|groovy|funky|romantic|moody|fun|different|else|new|good|nice|old|older|classic|random|anything|whatever|music|songs?|tunes?)(\s+(music|songs?|tunes?|stuff|one|ones|vibes?))?$/;

/** A mood ("something upbeat") rather than a song: nothing to look up. */
export function isMood(query: string): boolean {
  return !query || MOOD.test(query);
}

/** True when the text asks for music ("play ...", "can we hear ..."). */
export function isSongRequest(text: string): boolean {
  // "can you play songs?" / "how do I play music?": questions, never a request
  return INTENT.test(text) && !isQuestionNotOrder(text, requestQuery(text));
}

/** The words that name the song or artist: "Could you play Dreams by Fleetwood Mac next?" -> "dreams by fleetwood mac". */
export function requestQuery(text: string): string {
  const m = INTENT.exec(text);
  const after = m ? text.slice(m.index + m[0].length) : text;
  return norm(after.replace(FILLER, ' ').replace(/[?!.]+/g, ' ')).replace(/^(by|from)\s+/, '');
}

export function words(s: string): string[] {
  return norm(s).split(' ').filter((w) => w.length > 1 || /\d/.test(w));
}

/**
 * Best match for a request among `tracks` (streams excluded). Title + artist beats title alone beats artist alone.
 * `avoidId` (the song playing now) is only picked when nothing else matches.
 */
export function matchRequest(query: string, tracks: Track[], avoidId?: string): Track | undefined {
  const q = ` ${norm(query)} `;
  const qWords = new Set(words(query));
  if (!qWords.size) return undefined;
  let best: { t: Track; score: number } | undefined;
  for (const t of tracks) {
    if (t.source === 'stream') continue;
    let score = requestScore(q, qWords, t);
    if (!score) continue;
    if (t.id === avoidId) score -= 4;
    // a little variety when only the artist matched
    score += (t.playCount ? 0 : 0.5) + Math.random() * 0.4;
    if (!best || score > best.score) best = { t, score };
  }
  return best && best.score >= 5 ? best.t : undefined;
}

/** How well a song matches a request (`q`: the normalized request with a space on each side): title, then artist. */
export function requestScore(q: string, qWords: ReadonlySet<string>, t: Pick<Track, 'title' | 'artist'>): number {
  const title = norm(t.title);
  const artist = norm(t.artist);
  let score = 0;
  if (title.length >= 2 && q.includes(` ${title} `)) score += 10 + title.length / 10;
  else {
    // most of the title's words are in the request ("bohemian rhapsody please")
    const tw = words(t.title);
    const hit = tw.filter((w) => qWords.has(w)).length;
    if (tw.length && hit / tw.length >= 0.75 && hit >= Math.min(2, tw.length)) score += 6 + hit;
  }
  if (artist.length >= 2 && q.includes(` ${artist} `)) score += 5;
  return score;
}

const byId = (tracks: Track[]): Track[] => {
  const seen = new Set<string>();
  return tracks.filter((t) => !seen.has(t.id) && seen.add(t.id));
};

/**
 * The song to queue for a request, among `pool` (queue + library). Each song counts once (this device's copy when it has
 * one, a copy on a device that is online before one that is offline). The best match on a device that is offline is
 * never queued: another song that matches as well and can play is, else the answer is where it is (`offline`).
 */
export function pickRequest(
  query: string,
  pool: Track[],
  avoidId?: string,
  available: (ref: string) => boolean = remoteAvailable,
): { track?: Track; offline?: string } {
  const { tracks } = collapseCopies(byId(pool), { available });
  const best = matchRequest(query, tracks, avoidId);
  if (!best) return {};
  if (best.source !== 'remote' || available(best.ref)) return { track: best };
  const alt = matchRequest(
    query,
    tracks.filter((t) => t.source !== 'remote' || available(t.ref)),
    avoidId,
  );
  const q = ` ${norm(query)} `;
  const qWords = new Set(words(query));
  if (alt && requestScore(q, qWords, alt) >= requestScore(q, qWords, best) - 1) return { track: alt };
  return { offline: remoteDeviceName(best.ref) };
}

export function summary(t: Track): TrackSummary {
  return { id: t.id, title: t.title, artist: t.artist, album: t.album, durationMs: t.durationMs, source: t.source };
}

/** Finds `query` in the station's queue or the library and plays it next. */
export async function queueRequest(query: string, currentId?: string): Promise<SongRequest> {
  const pool = [...player.state.queue, ...(await listTracks())];
  const { track, offline } = pickRequest(query, pool, currentId);
  if (!track) return offline ? { query, offline } : { query };
  await player.playNext([track]);
  return { query, found: summary(track) };
}

/**
 * A song the hosts' play_song tool picked by id (from music_search), else by words; plays next. This device's copy of it
 * plays when there is one; a song only on devices that are offline is not queued (`offline`).
 */
export async function queueTrack(
  trackId: string | undefined,
  query: string,
  currentId?: string,
  available: (ref: string) => boolean = remoteAvailable,
): Promise<SongRequest> {
  const pool = [...player.state.queue, ...(await listTracks())];
  const asked = trackId ? pool.find((t) => t.id === trackId) : undefined;
  if (!asked) return query.trim() ? queueRequest(query, currentId) : { query: trackId ?? '' };
  const track = playableCopy(asked, pool, available);
  if (!track) return { query: query || asked.title, offline: remoteDeviceName(asked.ref) };
  await player.playNext([track]);
  return { query: query || track.title, found: summary(track) };
}

/** The oldest song request an AI app sent (request_song over MCP), queued next; marked used either way. */
export async function nextInboxRequest(currentId?: string): Promise<SongRequest | undefined> {
  return (await nextInboxAsk(currentId))?.request;
}

/** An AI app's request: one song (queued next), or what `focus` made of it (only an artist or album, focusTake.ts). */
export interface InboxAsk {
  request?: SongRequest;
  focus?: FocusTurn;
}

/** The oldest request an AI app sent (request_song over MCP): `focus` takes it when it is not one song; marked used. */
export async function nextInboxAsk(currentId?: string, focus?: (text: string) => Promise<FocusTurn | undefined>): Promise<InboxAsk | undefined> {
  const settings = await getSettings();
  const item = (await getInbox(settings.connections.aiApps?.enabled !== false)).find((i) => i.kind === 'song_request');
  if (!item) return undefined;
  await markInboxUsed([item.id]);
  const f = focus ? await focus(item.text).catch(() => undefined) : undefined;
  if (f) return { focus: f };
  const query = requestQuery(`play ${item.text}`) || norm(item.text);
  const r = await queueRequest(query, currentId);
  return { request: r.found ? r : r.offline ? { query: item.text, offline: r.offline } : { query: item.text } };
}
