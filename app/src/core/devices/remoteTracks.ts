// Your devices: another device's catalog -> `remote` tracks (pure, no I/O). Ids are deterministic
// ('rmt-<deviceId>-<songId>', ref '<deviceId>/<songId>') so playlists, likes and play counts survive a new pull, a
// device that comes back, or the same song pulled again after Start over. The song id is the serving track's shareId,
// kept for the row when its file moves or is renamed. What this device added to a remote song (liked, plays) is kept
// in kv 'remote:meta' while the song is away (its device stopped sharing for a while) and comes back with it.
import { sameDuration, songKey } from '../library/dedupe';
import { hash53 } from '../library/text';
import type { Track } from '../types';
import { REMOTE_ART_PREFIX, REMOTE_TRACK_PREFIX, type Catalog, type CatalogSong } from './types';

export const remoteTrackId = (deviceId: string, songId: string): string => `${REMOTE_TRACK_PREFIX}${deviceId}-${songId}`;
export const remoteRef = (deviceId: string, songId: string): string => `${deviceId}/${songId}`;
export const remoteArtId = (art: string): string => `${REMOTE_ART_PREFIX}${art}`;

const SONG_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** cover keys are the serving device's blob ids ('art-<hash>', nanoids) */
const ART_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** '<deviceId>/<songId>' -> its parts (undefined: not a remote ref) */
export function parseRemoteRef(ref: string): { deviceId: string; songId: string } | undefined {
  if (typeof ref !== 'string') return undefined;
  const i = ref.indexOf('/');
  if (i <= 0) return undefined;
  const deviceId = ref.slice(0, i);
  const songId = ref.slice(i + 1);
  return SONG_ID.test(songId) && SONG_ID.test(deviceId) ? { deviceId, songId } : undefined;
}

export const isRemoteTrack = (t: Pick<Track, 'source'>): boolean => t.source === 'remote';

/** The id of where a song of this device is: 's' + hash53(source + ':' + ref) (its catalog id until the row keeps one). */
export const defaultSongId = (t: Pick<Track, 'source' | 'ref'>): string => `s${hash53(`${t.source}:${t.ref}`)}`;

/**
 * The id a song of THIS device has in its catalog: its stored shareId (set when its file moved or was renamed, so it
 * keeps the id it was published under, or when another row already kept the id of its place), else the id of where its
 * file is (defaultSongId).
 */
export const catalogSongId = (t: Pick<Track, 'source' | 'ref'> & { shareId?: string }): string =>
  t.shareId && SONG_ID.test(t.shareId) ? t.shareId : defaultSongId(t);

/**
 * A new share id for a track that has none: the default one, or (another row already holds it: a file moved away from
 * this place and a new one came) one made with the row id too.
 */
export function freshSongId(t: Pick<Track, 'id' | 'source' | 'ref'>, taken: ReadonlySet<string>): string {
  let id = defaultSongId(t);
  for (let n = 0; taken.has(id); n++) id = `s${hash53(`${t.source}:${t.ref}:${t.id}:${n}`)}`;
  return id;
}

/** kv key: remote track id -> what this device added to it, kept while the song is away */
export const REMOTE_META_KEY = 'remote:meta';
/** at most this many songs are remembered (the oldest go first) */
export const REMOTE_META_MAX = 20_000;

/** What this device added to a remote song (a like of a remote song stays on the device that made it). */
export interface RemoteMeta {
  liked?: boolean;
  playCount?: number;
  lastPlayedAt?: number;
  addedAt?: number;
  /** when it was kept */
  at: number;
}

/** What is worth keeping of a remote track that leaves (undefined: nothing this device added). */
export function metaOf(t: Track, now: number): RemoteMeta | undefined {
  if (!t.liked && !(t.playCount > 0) && !t.lastPlayedAt) return undefined;
  const m: RemoteMeta = { at: now, addedAt: t.addedAt };
  if (t.liked) m.liked = true;
  if (t.playCount > 0) m.playCount = t.playCount;
  if (t.lastPlayedAt) m.lastPlayedAt = t.lastPlayedAt;
  return m;
}

/** `meta` with the leaving tracks added (newest kept, at most REMOTE_META_MAX). */
export function keepMeta(meta: Record<string, RemoteMeta>, leaving: readonly Track[], now: number): Record<string, RemoteMeta> {
  const out = { ...meta };
  for (const t of leaving) {
    const m = metaOf(t, now);
    if (m) out[t.id] = m;
  }
  const ids = Object.keys(out);
  if (ids.length <= REMOTE_META_MAX) return out;
  ids.sort((a, b) => out[b]!.at - out[a]!.at);
  for (const id of ids.slice(REMOTE_META_MAX)) delete out[id];
  return out;
}

const str = (v: unknown, max = 500): string | undefined => (typeof v === 'string' && v.trim() ? v.slice(0, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** One catalog song made safe (another device wrote it): undefined when it is not a song. */
export function cleanSong(raw: unknown): CatalogSong | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const s = raw as Record<string, unknown>;
  const id = typeof s.id === 'string' && SONG_ID.test(s.id) ? s.id : undefined;
  if (!id) return undefined;
  const song: CatalogSong = {
    id,
    t: str(s.t) ?? 'Unknown title',
    a: str(s.a) ?? 'Unknown artist',
    al: str(s.al) ?? 'Unknown album',
    ms: Math.round(num(s.ms) ?? 0),
    s: Math.round(num(s.s) ?? 0),
    m: str(s.m, 100) ?? 'application/octet-stream',
    f: str(s.f, 300) ?? '',
    add: num(s.add) ?? 0,
  };
  const aa = str(s.aa);
  if (aa) song.aa = aa;
  const y = num(s.y);
  if (y) song.y = Math.round(y);
  const g = str(s.g, 100);
  if (g) song.g = g;
  const n = num(s.n);
  if (n) song.n = Math.round(n);
  const d = num(s.d);
  if (d) song.d = Math.round(d);
  const art = typeof s.art === 'string' && ART_ID.test(s.art) ? s.art : undefined;
  if (art) song.art = art;
  return song;
}

/** The fields a catalog decides (compared to tell an update from an unchanged song). */
function tagsOf(t: Partial<Track>) {
  return [
    t.title,
    t.artist,
    t.album,
    t.albumArtist ?? '',
    t.year ?? 0,
    t.genre ?? '',
    t.durationMs ?? 0,
    t.trackNo ?? 0,
    t.discNo ?? 0,
    t.file?.name ?? '',
    t.file?.size ?? 0,
    t.file?.mime ?? '',
    t.artworkId ?? '',
  ].join('\u0001');
}

/**
 * The track for a catalog song. `prev` (the same song pulled before) keeps what this device added: liked, play count,
 * last played, added at, created at, and its cover while the song's cover key stays the same. `haveArt`: covers
 * already stored here (rart-<art>), used at once. `kept`: with no `prev`, what this device had added before the song
 * went away (kv remote:meta), or what it had added to the same song under its old id.
 */
export function songToTrack(deviceId: string, song: CatalogSong, now: number, prev?: Track, haveArt?: ReadonlySet<string>, kept?: Omit<RemoteMeta, 'at'>): Track {
  const artId = song.art ? remoteArtId(song.art) : undefined;
  const artworkId = artId && (prev?.artworkId === artId || haveArt?.has(artId)) ? artId : undefined;
  const t: Track = {
    id: remoteTrackId(deviceId, song.id),
    title: song.t,
    artist: song.a,
    album: song.al,
    durationMs: song.ms,
    source: 'remote',
    ref: remoteRef(deviceId, song.id),
    playCount: prev?.playCount ?? kept?.playCount ?? 0,
    addedAt: prev?.addedAt ?? kept?.addedAt ?? (song.add || now),
    file: { name: song.f, size: song.s, mime: song.m },
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
  if (song.aa) t.albumArtist = song.aa;
  if (song.y) t.year = song.y;
  if (song.g) t.genre = song.g;
  if (song.n) t.trackNo = song.n;
  if (song.d) t.discNo = song.d;
  if (artworkId) t.artworkId = artworkId;
  const local = prev ?? kept;
  if (local?.liked) t.liked = true;
  if (local?.lastPlayedAt) t.lastPlayedAt = local.lastPlayedAt;
  return t;
}

/** the same song by what it is (file size, duration, title, artist and album), for a song whose id changed */
const sameSongKey = (t: Pick<Track, 'title' | 'artist' | 'album'> & { file?: { size?: number } }): string => `${t.file?.size ?? 0}\u0001${songKey(t)}`;

export interface CatalogDiff {
  /** new and changed tracks */
  put: Track[];
  /** track ids no longer in the catalog */
  remove: string[];
  added: number;
  updated: number;
  unchanged: number;
  /** cover key -> ids of the songs that still need it (fetched over the link) */
  missingArt: Record<string, string[]>;
  /** ids whose kept meta (kv remote:meta) came back with them */
  restored: string[];
}

/**
 * What changes in `existing` (that device's remote tracks here) for its new `catalog`. `kept`: kv remote:meta (what
 * this device had added to songs that went away). A new song that is a removed one under a new id (same file size,
 * duration, title, artist and album: a device that gave it a new id) takes over what this device had added to it.
 */
export function diffCatalog(
  existing: readonly Track[],
  deviceId: string,
  catalog: Pick<Catalog, 'songs'>,
  now: number,
  haveArt?: ReadonlySet<string>,
  kept?: Readonly<Record<string, RemoteMeta>>,
): CatalogDiff {
  const byId = new Map(existing.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const put: Track[] = [];
  const fresh: CatalogSong[] = [];
  const missingArt: Record<string, string[]> = {};
  const restored: string[] = [];
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const raw of catalog.songs) {
    const song = cleanSong(raw);
    if (!song) continue;
    const id = remoteTrackId(deviceId, song.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const prev = byId.get(id);
    if (!prev) {
      // decided below, once it is known which songs left (one of them may be this song under its old id)
      fresh.push(song);
      continue;
    }
    const next = songToTrack(deviceId, song, now, prev, haveArt);
    if (song.art && !next.artworkId) (missingArt[song.art] ??= []).push(song.id);
    if (tagsOf(prev) !== tagsOf(next) || prev.source !== 'remote' || prev.ref !== next.ref) {
      updated++;
      put.push(next);
    } else unchanged++;
  }
  const leaving = existing.filter((t) => !seen.has(t.id));
  // songs that left with something this device added, by what they are (a song that came back under a new id)
  const gone = new Map<string, Track[]>();
  for (const t of leaving) {
    if (!metaOf(t, now)) continue;
    const k = sameSongKey(t);
    const list = gone.get(k);
    if (list) list.push(t);
    else gone.set(k, [t]);
  }
  const news: Track[] = [];
  for (const song of fresh) {
    const id = remoteTrackId(deviceId, song.id);
    let from: Omit<RemoteMeta, 'at'> | undefined = kept?.[id];
    if (from) restored.push(id);
    else if (gone.size) {
      const list = gone.get(sameSongKey({ title: song.t, artist: song.a, album: song.al, file: { size: song.s } }));
      const i = list ? list.findIndex((t) => sameDuration(t.durationMs, song.ms)) : -1;
      if (list && i >= 0) from = list.splice(i, 1)[0];
    }
    const next = songToTrack(deviceId, song, now, undefined, haveArt, from);
    if (song.art && !next.artworkId) (missingArt[song.art] ??= []).push(song.id);
    added++;
    news.push(next);
  }
  put.push(...news);
  const remove = leaving.map((t) => t.id);
  return { put, remove, added, updated, unchanged, missingArt, restored };
}
