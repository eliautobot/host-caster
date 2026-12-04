// What a scan changes in the library (pure, tested): new songs to add, device songs whose file is gone or whose folder
// was switched off, files that changed (re-read their tags), files that moved or were renamed (the row stays: its id,
// likes, plays and share id). Songs already in the library (an imported copy, the same song from a service, the same
// file in two folders) are not added twice; songs on another device (Your devices) do not count. Nothing else in the
// library is touched.
import type { Track } from '../../types';
import { DuplicateIndex, hereTracks, sameDuration, songKey } from '../dedupe';
import { musicOnly } from './filters';
import type { DeviceFolder, DevicePlatform, DeviceRoot, DeviceSong, RootReport, ScanGaps, UnsupportedFiles } from './types';

export interface DevicePlan {
  /** new songs to add (in included folders, not already in the library) */
  add: DeviceSong[];
  /** device songs to take out: the file is gone, or its folder is switched off */
  remove: Track[];
  /** the same file changed (size or date): tags are read again, likes and plays stay */
  update: { track: Track; song: DeviceSong }[];
  /**
   * a song whose file moved or was renamed (a file that left and one that came with the same name and size, or the same
   * size, duration and tags): the row stays (id, likes, plays, share id), its file changes. Desktop and web know the
   * tags of a renamed file only after reading them: sync() pairs those with `remove` (movedFrom).
   */
  move: { track: Track; song: DeviceSong }[];
  /** found songs already in the library another way */
  duplicates: number;
  /**
   * device songs kept although the scan did not see them: their folder could not be read right now (a network drive
   * that did not answer, a disk that is not plugged in). Unknown is not deleted.
   */
  unreachable: number;
  /** music found, per folder, with the switch state */
  folders: DeviceFolder[];
  /** music found in included folders (what the library will hold) */
  total: number;
}

export interface PlanOptions {
  platform: DevicePlatform;
  /** folder keys switched off */
  excluded: Iterable<string>;
  /**
   * The scan came back empty while the library holds device songs: keep them (a memory card or a drive that is not
   * there right now is not the same as deleted songs).
   */
  keepOnEmpty?: boolean;
  /** files left out after their tags were read (desktop/web): too short, or a song the library has another way */
  skipped?: Record<string, SkippedFile>;
  /** what the scan could not read right now (ScanGaps.unreachable): songs under these refs stay */
  unreachable?: readonly string[];
}

/** the song's file is under a place the scan could not read (a 'x/' prefix, or the exact ref) */
export function inGap(ref: string, unreachable: readonly string[]): boolean {
  return unreachable.some((p) => (p.endsWith('/') ? ref.startsWith(p) : ref === p));
}

export interface SkippedFile {
  /** the file as it was (size + date): a changed file is looked at again */
  sig: string;
  why: 'short' | 'duplicate';
  /**
   * How the length was measured: 2 = the decoder when the first bytes cannot tell (WAV, AIFF, Ogg); 3 = an MP3 without
   * a length header from its size and bitrate. Older 'short' ones of those kinds are looked at again.
   */
  v?: number;
}

/** the version new skip records get (SkippedFile.v) */
export const SKIP_VERSION = 3;

/** the picked folder a desktop/web ref is in ('desktop:<root>/Albums/x.mp3' -> '<root>') */
const rootOf = (ref: string): string => {
  const a = ref.indexOf(':') + 1;
  const b = ref.indexOf('/', a);
  return b > a ? ref.slice(a, b) : '';
};

/** Per picked folder: its songs in the library, what the last look found, what was left out and why. */
export function rootReports(
  roots: readonly DeviceRoot[],
  o: { library: readonly Track[]; scanned: readonly DeviceSong[]; skipped: Record<string, SkippedFile>; gaps: ScanGaps; unsupported?: readonly UnsupportedFiles[]; platform: DevicePlatform },
): Record<string, RootReport> {
  const out: Record<string, RootReport> = {};
  for (const r of roots) out[r.id] = { songs: 0, found: 0, short: 0, duplicates: 0, unreadable: 0, missing: o.gaps.missing.includes(r.label), unsupported: [] };
  const at = (ref: string) => out[rootOf(ref)];
  for (const t of o.library) if (t.source === 'device' && refPlatform(t.ref) === o.platform) (at(t.ref) ?? { songs: 0 }).songs++;
  for (const s of o.scanned) {
    const r = at(s.ref);
    if (r) r.found++;
  }
  for (const [ref, s] of Object.entries(o.skipped)) {
    const r = at(ref);
    if (r && s.why === 'short') r.short++;
    else if (r) r.duplicates++;
  }
  for (const p of o.gaps.unreachable) {
    const r = at(p);
    // the whole folder (its own prefix) counts as missing, not as a place in it
    if (r && p !== `${refPlatform(p)}:${rootOf(p)}/`) r.unreadable++;
  }
  for (const u of o.unsupported ?? []) out[u.folder]?.unsupported.push({ ext: u.ext, count: u.count });
  for (const r of Object.values(out)) r.unsupported.sort((a, b) => b.count - a.count);
  return out;
}

/** One line per picked folder for the app's log (desktop.log). */
export function rootReportLine(label: string, r: RootReport): string {
  const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  if (r.missing) return `music folder ${label}: not reachable (its ${n(r.songs, 'song')} ${r.songs === 1 ? 'stays' : 'stay'})`;
  const parts = [`${n(r.songs, 'song')} in the library`, `${n(r.found, 'song file')} found`];
  if (r.short) parts.push(`${r.short} shorter than 30 s`);
  if (r.duplicates) parts.push(`${r.duplicates} already in the library`);
  if (r.unreadable) parts.push(`${n(r.unreadable, 'place')} could not be read`);
  for (const u of r.unsupported) parts.push(`${n(u.count, `${u.ext} file`)} (type not supported)`);
  return `music folder ${label}: ${parts.join(', ')}`;
}

/** how device songs' lengths are measured now (TrackFile.lengthV): 2 = MP3s without a length header from their size */
export const LENGTH_VERSION = 2;

/** no MPEG audio is above 320 kbps (MPEG-1 Layer III); a little more for tags and cover art */
const MPEG_MAX_BPS = 340_000;

/**
 * A device song measured before LENGTH_VERSION whose length is impossible for its file: an MP3 whose bytes over its
 * length come to more than any MP3 bitrate (its length was counted from the first bytes only). Its tags are read again.
 */
export function lengthNeedsCheck(t: Pick<Track, 'durationMs' | 'file' | 'ref'>): boolean {
  if ((t.file?.lengthV ?? 0) >= LENGTH_VERSION || !(t.durationMs > 0) || !(t.file && t.file.size > 0)) return false;
  if (!/\.(mp3|mp2|mpga)$/i.test(t.file.name) && t.file.mime !== 'audio/mpeg') return false;
  return (t.file.size * 8) / (t.durationMs / 1000) > MPEG_MAX_BPS;
}

/**
 * Files left out as too short before their length was measured right are looked at once more: WAV, AIFF and Ogg
 * before version 2, MP3 (and other MPEG audio) before version 3.
 */
export function dropStaleSkips(skipped: Record<string, SkippedFile>): Record<string, SkippedFile> {
  const out: Record<string, SkippedFile> = {};
  for (const [ref, s] of Object.entries(skipped)) {
    const v = s.v ?? 0;
    if (s.why === 'short' && v < 2 && /\.(wav|wave|aif|aiff|ogg|oga|opus)$/i.test(ref)) continue;
    if (s.why === 'short' && v < 3 && /\.(mp3|mp2|mpga|aac)$/i.test(ref)) continue;
    out[ref] = s;
  }
  return out;
}

export const fileSig = (s: Pick<DeviceSong, 'size' | 'modifiedAt'>): string => `${s.size}:${s.modifiedAt}`;

/** 'android:123' -> 'android' */
export const refPlatform = (ref: string): string => ref.slice(0, Math.max(0, ref.indexOf(':')));

export function planDeviceSync(library: Track[], scanned: DeviceSong[], opts: PlanOptions): DevicePlan {
  const excluded = new Set(opts.excluded);
  const skipped = opts.skipped ?? {};
  const skip = (s: DeviceSong) => (skipped[s.ref]?.sig === fileSig(s) ? skipped[s.ref]!.why : undefined);
  const songs = musicOnly(scanned).filter((s) => skip(s) !== 'short');
  const counts = new Map<string, number>();
  for (const s of songs) counts.set(s.folder, (counts.get(s.folder) ?? 0) + 1);
  const folders = [...counts]
    .map(([key, count]) => ({ key, count, included: !excluded.has(key) }))
    .sort((a, b) => a.key.localeCompare(b.key));

  const mine = library.filter((t) => t.source === 'device' && refPlatform(t.ref) === opts.platform);
  const byRef = new Map(mine.map((t) => [t.ref, t]));
  const wanted = songs.filter((s) => !excluded.has(s.folder));
  const wantedRefs = new Set(wanted.map((s) => s.ref));

  const keep = opts.keepOnEmpty !== false && scanned.length === 0 && mine.length > 0;
  const leaving = keep ? [] : mine.filter((t) => !wantedRefs.has(t.ref));
  // a file that left and one that came with the same name and size: the same song, moved (or its folder renamed)
  const byFile = new Map<string, Track[]>();
  for (const t of leaving) {
    if (!t.file?.name) continue;
    const k = fileKey(t.file.name, t.file.size);
    const list = byFile.get(k);
    if (list) list.push(t);
    else byFile.set(k, [t]);
  }
  const paired = new Set<string>();
  const take = (t: Track | undefined) => (t && !paired.has(t.id) ? (paired.add(t.id), t) : undefined);
  // songs whose folder could not be read: they stay, unless their folder was switched off (and they may still be
  // found moved: the same files under a new path take their rows, likes and plays)
  const gaps = opts.unreachable ?? [];
  const held = (t: Track) => gaps.length > 0 && inGap(t.ref, gaps) && !excluded.has(folderOf(t));

  // duplicates: everything else here (not songs on another device), plus the device songs that stay and the ones added
  const index = new DuplicateIndex(hereTracks(library).filter((t) => t.source !== 'device' || wantedRefs.has(t.ref)));
  const files = new Set(library.filter((t) => t.source === 'local' && t.file).map((t) => fileKey(t.file!.name, t.file!.size)));
  const add: DeviceSong[] = [];
  const update: DevicePlan['update'] = [];
  const move: DevicePlan['move'] = [];
  let duplicates = 0;
  for (const s of wanted) {
    const have = byRef.get(s.ref);
    if (have) {
      if (have.file?.size !== s.size || (s.modifiedAt > 0 && have.file?.modifiedAt !== s.modifiedAt) || lengthNeedsCheck(have)) update.push({ track: have, song: s });
      continue;
    }
    const was = take(byFile.get(fileKey(s.name, s.size))?.find((t) => !paired.has(t.id))) ?? (s.title ? take(movedFrom(leaving.filter((t) => !paired.has(t.id)), s)) : undefined);
    if (was) {
      move.push({ track: was, song: s });
      // a second copy of it in another folder is a duplicate
      index.add(was);
      continue;
    }
    // an imported copy of the very same file, or (tags known) the same song; desktop/web tags come later
    if (skip(s) === 'duplicate' || files.has(fileKey(s.name, s.size)) || isDuplicateSong(index, s)) {
      duplicates++;
      continue;
    }
    if (s.title) rememberSong(index, s);
    add.push(s);
  }
  const unpaired = leaving.filter((t) => !paired.has(t.id));
  const remove = unpaired.filter((t) => !held(t));
  return { add, remove, update, move, duplicates, unreachable: unpaired.length - remove.length, folders, total: wanted.length - duplicates };
}

/** a device song's folder key (DeviceSong.folder) from its path ('Music/Albums/Blue/01 Song.mp3' -> 'Music/Albums/Blue') */
const folderOf = (t: Track): string => {
  const path = t.file?.path ?? '';
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
};

const fileKey = (name: string, size: number) => `${name.toLowerCase()}\u0000${size}`;

/**
 * The device song among `leaving` (files that are gone) that `s` is, renamed or moved: the same file size, duration
 * (within 2 s) and title, artist and album. Needs the tags of `s`.
 */
export function movedFrom(leaving: readonly Track[], s: Pick<DeviceSong, 'size' | 'durationMs' | 'title' | 'artist' | 'album'>): Track | undefined {
  if (!s.title || !(s.size > 0)) return undefined;
  const key = songKey({ title: s.title, artist: s.artist ?? 'Unknown artist', album: s.album ?? 'Unknown album' });
  return leaving.find((t) => t.file?.size === s.size && sameDuration(t.durationMs, s.durationMs) && songKey(t) === key);
}

/** Adds a song to the duplicate check (two copies of one song in two folders count once). */
export function rememberSong(index: DuplicateIndex, s: Pick<DeviceSong, 'title' | 'artist' | 'album' | 'durationMs'>): void {
  index.add({ title: s.title ?? '', artist: s.artist ?? '', album: s.album ?? '', durationMs: s.durationMs, source: 'device' } as Track);
}

/** The song is already in the library (title, artist and album, duration within 2 s). */
export function isDuplicateSong(index: DuplicateIndex, s: Pick<DeviceSong, 'title' | 'artist' | 'album' | 'durationMs'>): boolean {
  return Boolean(s.title && index.find({ title: s.title, artist: s.artist ?? '', album: s.album ?? '', durationMs: s.durationMs }));
}
