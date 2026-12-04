// What a scan changes in the library (pure, tested): new songs to add, device songs whose file is gone or whose folder
// was switched off, files that changed (re-read their tags), files that moved or were renamed (the row stays: its id,
// likes, plays and share id). Songs already in the library (an imported copy, the same song from a service, the same
// file in two folders) are not added twice; songs on another device (Your devices) do not count. Nothing else in the
// library is touched.
import type { Track } from '../../types';
import { DuplicateIndex, hereTracks, sameDuration, songKey } from '../dedupe';
import { musicOnly } from './filters';
import type { DeviceFolder, DevicePlatform, DeviceSong } from './types';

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
  /** 2: measured with the decoder when the first bytes cannot tell (WAV, AIFF, Ogg); older 'short' ones are looked at again */
  v?: number;
}

/** WAV, AIFF and Ogg files left out as too short before their length was measured right: looked at once more */
export function dropStaleSkips(skipped: Record<string, SkippedFile>): Record<string, SkippedFile> {
  const out: Record<string, SkippedFile> = {};
  for (const [ref, s] of Object.entries(skipped)) {
    if (s.why === 'short' && !s.v && /\.(wav|wave|aif|aiff|ogg|oga|opus)$/i.test(ref)) continue;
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
      if (have.file?.size !== s.size || (s.modifiedAt > 0 && have.file?.modifiedAt !== s.modifiedAt)) update.push({ track: have, song: s });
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
