// The desktop app: music folders on the computer (the system Music folder first). The main process lists the files
// (main/deviceMusic.js) and serves them at app://host-caster/_device/<folder>/<path> with byte ranges; tags come from
// the first megabyte of each new or changed file.
import { desktop, type DesktopMusicFile, type DesktopMusicFolder } from '../../native/desktop';
import { readSongMetaFromHead } from '../metadata';
import { extOf } from '../text';
import type { DeviceRoot, DeviceScanner, DeviceSong, ScanGaps } from './types';

/** what the tags of most files fit in; more only when the file says its tags are bigger (MP3 ID3, FLAC blocks) */
const FIRST_BYTES = 128 * 1024;
/** other kinds (M4A, Ogg, WAV...): as before */
const HEAD_BYTES = 1024 * 1024;
/** never more than this for tags (a huge cover) */
const MAX_TAG_BYTES = 4 * 1024 * 1024;
const MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  m4b: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  wave: 'audio/wav',
  webm: 'audio/webm',
  weba: 'audio/webm',
  aif: 'audio/aiff',
  aiff: 'audio/aiff',
  caf: 'audio/x-caf',
};

const music = () => {
  const m = desktop?.music;
  if (!m) throw new Error('This version of the desktop app cannot open music folders');
  return m;
};

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
const root = (f: DesktopMusicFolder): DeviceRoot => ({ id: f.id, label: f.path });

/** 'desktop:<folder id>/<rel>' -> the file's address in the app */
function urlOf(ref: string): string {
  const rest = ref.slice('desktop:'.length);
  const slash = rest.indexOf('/');
  const id = rest.slice(0, slash);
  const rel = rest.slice(slash + 1);
  return `${location.origin}/_device/${encodeURIComponent(id)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

export function fromDesktop(f: DesktopMusicFile, folders: Map<string, string>): DeviceSong {
  const top = baseName(folders.get(f.folder) ?? f.folder);
  const parts = f.rel.split('/');
  const name = parts.pop() ?? f.rel;
  const dir = parts.join('/');
  const folder = dir ? `${top}/${dir}` : top;
  return {
    ref: `desktop:${f.folder}/${f.rel}`,
    folder,
    name,
    path: `${folder}/${name}`,
    size: f.size,
    mime: MIME[extOf(name)] ?? 'audio/mpeg',
    modifiedAt: f.modifiedAt,
    durationMs: 0,
    kind: 'music',
    needsTags: true,
  };
}

/**
 * How many bytes from the start hold the tags (and the first audio frames for the length): MP3 = the ID3v2 tag's size
 * plus room for the first frames; FLAC = all its metadata blocks; others (M4A, Ogg, WAV) = 1 MB. `first` = the first
 * bytes read. Reading 1 MB of every song was 14 GB for a 14,000 song library, mostly over a network drive.
 */
export function tagBytes(name: string, first: Uint8Array, size: number): number {
  const ext = extOf(name);
  const cap = (n: number) => Math.min(size, MAX_TAG_BYTES, Math.max(n, first.length));
  if (ext === 'mp3' || ext === 'aac') {
    if (first.length >= 10 && first[0] === 0x49 && first[1] === 0x44 && first[2] === 0x33) {
      // ID3v2: size is 4 synchsafe bytes, plus the 10 byte header (and 10 more with a footer)
      const tag = ((first[6]! & 0x7f) << 21) | ((first[7]! & 0x7f) << 14) | ((first[8]! & 0x7f) << 7) | (first[9]! & 0x7f);
      const footer = first[5]! & 0x10 ? 10 : 0;
      return cap(10 + tag + footer + 64 * 1024);
    }
    return cap(FIRST_BYTES);
  }
  if (ext === 'flac') {
    // "fLaC" then metadata blocks: 1 byte (last flag + type) and 3 bytes length each
    if (first.length < 4 || first[0] !== 0x66 || first[1] !== 0x4c || first[2] !== 0x61 || first[3] !== 0x43) return cap(HEAD_BYTES);
    let at = 4;
    for (let i = 0; i < 64; i++) {
      if (at + 4 > first.length) return cap(Math.max(HEAD_BYTES, at + 64 * 1024));
      const last = (first[at]! & 0x80) !== 0;
      const len = (first[at + 1]! << 16) | (first[at + 2]! << 8) | first[at + 3]!;
      at += 4 + len;
      if (last) return cap(at + 16 * 1024);
    }
    return cap(HEAD_BYTES);
  }
  return cap(HEAD_BYTES);
}

async function readRange(url: string, from: number, to: number): Promise<Uint8Array> {
  const res = await fetch(url, { headers: { Range: `bytes=${from}-${to}` } });
  if (!res.ok) throw new Error(`could not read ${url}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** the scan's problems as Track.ref prefixes (desktop:<folder>/, desktop:<folder>/<dir>/, or a file's exact ref) */
export function gapsOf(problems: { folder: string; rel: string; file?: boolean }[], folders: Map<string, string>): ScanGaps {
  const unreachable: string[] = [];
  const missing: string[] = [];
  for (const p of problems) {
    if (!p.rel) {
      unreachable.push(`desktop:${p.folder}/`);
      missing.push(folders.get(p.folder) ?? p.folder);
    } else unreachable.push(p.file ? `desktop:${p.folder}/${p.rel}` : `desktop:${p.folder}/${p.rel}/`);
  }
  return { unreachable, missing };
}

export const desktopScanner: DeviceScanner = {
  platform: 'desktop',
  access: async () => ((await music().folders()).length ? 'granted' : 'prompt'),
  requestAccess: async () => ((await music().folders()).length ? 'granted' : 'prompt'),
  scan: async () => {
    const m = music();
    const folders = new Map((await m.folders()).map((f) => [f.id, f.path]));
    return (await m.scan()).map((f) => fromDesktop(f, folders));
  },
  scanFull: async () => {
    const m = music();
    const folders = new Map((await m.folders()).map((f) => [f.id, f.path]));
    // an older desktop app (before 0.1.18) has no report: nothing known about gaps
    if (!m.scanReport) return { songs: (await m.scan()).map((f) => fromDesktop(f, folders)), gaps: { unreachable: [], missing: [] } };
    const r = await m.scanReport();
    return { songs: r.files.map((f) => fromDesktop(f, folders)), gaps: gapsOf(r.problems, folders), unsupported: r.unsupported ?? [] };
  },
  readTags: async (song) => {
    const url = urlOf(song.ref);
    let head: Uint8Array;
    try {
      // the first bytes say how much holds the tags; the rest of that only when needed
      const first = await readRange(url, 0, Math.min(FIRST_BYTES, Math.max(1, song.size)) - 1);
      const want = tagBytes(song.name, first, song.size || first.length);
      if (want > first.length) {
        const rest = await readRange(url, first.length, want - 1);
        head = new Uint8Array(first.length + rest.length);
        head.set(first);
        head.set(rest, first.length);
      } else head = first;
    } catch {
      throw new Error(`${song.name} could not be read`);
    }
    const meta = await readSongMetaFromHead(head, song, url);
    const { picture, ...tags } = meta;
    return { ...song, ...tags, needsTags: false, picture };
  },
  url: async (ref) => urlOf(ref),
  roots: async () => (await music().folders()).map(root),
  addRoot: async (path) => {
    const f = await music().addFolder(path);
    return f ? root(f) : undefined;
  },
  removeRoot: (id) => music().removeFolder(id),
  relocateRoot: async (id) => {
    const m = music();
    if (!m.relocateFolder) throw new Error('Update the Host-Caster desktop app to move a music folder');
    const f = await m.relocateFolder(id);
    return f ? root(f) : undefined;
  },
  suggestedRoot: async () => (await music().suggested()) ?? undefined,
};
