// Song metadata and cover art from the file itself (music-metadata, browser build).
import type { IAudioMetadata, IPicture } from 'music-metadata';
import { VARIOUS_ARTISTS } from './group';
import { titleFromFileName } from './text';

export interface SongMeta {
  title: string;
  artist: string;
  album: string;
  albumArtist?: string;
  year?: number;
  genre?: string;
  trackNo?: number;
  discNo?: number;
  durationMs: number;
  picture?: { data: Uint8Array; mime: string };
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;

function pickCover(pics: IPicture[] | undefined): IPicture | undefined {
  if (!pics?.length) return undefined;
  return pics.find((p) => /front/i.test(p.type ?? '')) ?? pics[0];
}

export async function readSongMeta(file: File): Promise<SongMeta> {
  let meta: IAudioMetadata | undefined;
  try {
    // loaded on first import only (keeps the parsers out of the start-up bundle)
    const { parseBlob } = await import('music-metadata');
    meta = await parseBlob(file, { duration: true, skipPostHeaders: true });
  } catch (err) {
    console.warn('[hostcaster] could not read tags of', file.name, err);
  }
  const song = songMetaFrom(meta, file.name);
  if (!song.durationMs) song.durationMs = await probeBlobDuration(file);
  return song;
}

/**
 * Tags from the first bytes of a file that stays where it is (a music folder on the computer). `size` is the whole
 * file's: the parser does not use it (it sees only `head`), so lengths the first bytes cannot tell are worked out here
 * (MP3 from its header or its size) or measured by the browser decoder at `url` (WAV, AIFF, Ogg, no length at all).
 */
export async function readSongMetaFromHead(head: Uint8Array, file: { name: string; size: number; mime: string }, url: string): Promise<SongMeta> {
  let meta: IAudioMetadata | undefined;
  try {
    const { parseBuffer } = await import('music-metadata');
    meta = await parseBuffer(head, { mimeType: file.mime, size: file.size, path: file.name }, { duration: true, skipPostHeaders: true });
  } catch (err) {
    console.warn('[hostcaster] could not read tags of', file.name, err);
  }
  const song = songMetaFrom(meta, file.name);
  // An MP3 without a length header (Xing, Info or VBRI: many older and constant bitrate files): from the first bytes
  // the parser counts only the frames it saw (a 4 min song read as 4 s and left out as too short). Its length is the
  // audio's size over its bitrate, the same estimate players make.
  const mpeg = head.length < file.size ? mpegLengthFromSize(head, meta, file.size) : undefined;
  if (mpeg) song.durationMs = mpeg;
  // From the first bytes alone a WAV or AIFF counts only the audio it saw and an Ogg (Vorbis, Opus) guesses from its
  // first pages (a 3 min WAV read as 12 s and left out as too short, a 6 min Opus as 56 s): the decoder measures them.
  else if (!song.durationMs || (head.length < file.size && headOnlyGuess(meta, file))) {
    const probed = await probeDuration(url);
    if (probed > 0) song.durationMs = probed;
  }
  return song;
}

/** bytes of an ID3v2 tag at the start of `head` (header, tag and footer), 0 without one */
export function id3v2Size(head: Uint8Array): number {
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return 0;
  const tag = ((head[6]! & 0x7f) << 21) | ((head[7]! & 0x7f) << 14) | ((head[8]! & 0x7f) << 7) | (head[9]! & 0x7f);
  return 10 + tag + (head[5]! & 0x10 ? 10 : 0);
}

const MPEG_RATES: Record<1 | 2 | 25, number[]> = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000] };

/** the first MPEG audio frame at or after `from`: where it is and what the header says */
function firstFrame(head: Uint8Array, from: number) {
  const end = Math.min(head.length - 4, from + 64 * 1024);
  for (let at = from; at < end; at++) {
    const b1 = head[at + 1]!;
    if (head[at] !== 0xff || (b1 & 0xe0) !== 0xe0) continue;
    const ver = (b1 >> 3) & 3;
    const layerBits = (b1 >> 1) & 3;
    const rateIx = (head[at + 2]! >> 2) & 3;
    const bitrateIx = head[at + 2]! >> 4;
    if (ver === 1 || layerBits === 0 || rateIx === 3 || bitrateIx === 0 || bitrateIx === 15) continue;
    const version = ver === 3 ? 1 : ver === 2 ? 2 : 25;
    const layer = 4 - layerBits;
    const mono = head[at + 3]! >> 6 === 3;
    return { at, version, layer, mono, sampleRate: MPEG_RATES[version][rateIx]!, samplesPerFrame: layer === 1 ? 384 : layer === 2 || version === 1 ? 1152 : 576 };
  }
  return undefined;
}

const u32 = (b: Uint8Array, at: number) => (at + 4 <= b.length ? ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0 : 0);
const ascii4 = (b: Uint8Array, at: number) => (at + 4 <= b.length ? String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!) : '');

/**
 * The length of an MPEG audio file (MP3, MP2) when only its first bytes were read (`size` = the whole file). The
 * parser can only count the frames it saw (a 4 min song read as 4 s and left out as too short), so: the frame count
 * of its Xing, Info or VBRI header when it has one (where encoders write it), else the audio's bytes (the file
 * without its ID3v2 tag) over its bitrate, the estimate players make. Undefined when it is not MPEG audio.
 */
export function mpegLengthFromSize(head: Uint8Array, meta: IAudioMetadata | undefined, size: number): number | undefined {
  const container = (meta?.format.container ?? '').toUpperCase();
  if (!container.includes('MPEG') || !(size > head.length)) return undefined;
  const start = id3v2Size(head);
  const frame = start < head.length ? firstFrame(head, start) : undefined;
  if (!frame) return undefined;
  // Xing / Info: after the header and the side information (its size depends on the version and channels)
  const side = frame.version === 1 ? (frame.mono ? 17 : 32) : frame.mono ? 9 : 17;
  const xing = frame.at + 4 + side;
  let frames = 0;
  if (['Xing', 'Info'].includes(ascii4(head, xing)) && u32(head, xing + 4) & 1) frames = u32(head, xing + 8);
  // VBRI (Fraunhofer): 32 bytes after the header; its frame count is 14 bytes in
  else if (ascii4(head, frame.at + 36) === 'VBRI') frames = u32(head, frame.at + 36 + 14);
  if (frames > 0) return Math.round(((frames * frame.samplesPerFrame) / frame.sampleRate) * 1000);
  const bitrate = meta?.format.bitrate ?? 0;
  const audio = size - frame.at;
  return bitrate > 0 && audio > 0 ? Math.round(((audio * 8) / bitrate) * 1000) : undefined;
}

/** containers whose duration the first bytes cannot tell */
function headOnlyGuess(meta: IAudioMetadata | undefined, file: { name: string; mime: string }): boolean {
  const container = (meta?.format.container ?? '').toLowerCase();
  if (/wav|aiff|ogg|opus|vorbis/.test(container)) return true;
  return /\.(wav|wave|aif|aiff|ogg|oga|opus)$/i.test(file.name) || /audio\/(wav|x-wav|wave|aiff|x-aiff|ogg|opus)/.test(file.mime);
}

function songMetaFrom(meta: IAudioMetadata | undefined, name: string): SongMeta {
  const c = meta?.common;
  const cover = pickCover(c?.picture);
  const durationMs = meta?.format.duration ? Math.round(meta.format.duration * 1000) : 0;
  const artist = first(c?.artist) ?? first(c?.artists) ?? first(c?.albumartist) ?? 'Unknown artist';
  return {
    title: first(c?.title) ?? titleFromFileName(name),
    artist,
    album: first(c?.album) ?? 'Unknown album',
    // compilation flag (iTunes TCMP / cpil) without an album artist: one album, "Various artists"
    albumArtist: first(c?.albumartist) ?? (c?.compilation ? VARIOUS_ARTISTS : undefined),
    year: c?.year && c.year > 0 ? c.year : undefined,
    genre: first(c?.genre),
    trackNo: c?.track?.no ?? undefined,
    discNo: c?.disk?.no ?? undefined,
    durationMs,
    picture: cover?.data?.length ? { data: cover.data, mime: normalizeImageMime(cover.format) } : undefined,
  };
}

function normalizeImageMime(format: string | undefined): string {
  const f = (format ?? '').toLowerCase();
  if (f.includes('png')) return 'image/png';
  if (f.includes('webp')) return 'image/webp';
  if (f.includes('gif')) return 'image/gif';
  return 'image/jpeg';
}

/** Duration from the browser decoder when the tags have none. */
async function probeBlobDuration(file: Blob): Promise<number> {
  if (typeof Audio === 'undefined') return 0;
  const url = URL.createObjectURL(file);
  try {
    return await probeDuration(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function probeDuration(url: string): Promise<number> {
  if (typeof Audio === 'undefined') return Promise.resolve(0);
  return new Promise((resolve) => {
    const el = new Audio();
    const done = (ms: number) => {
      clearTimeout(timer);
      el.removeAttribute('src');
      resolve(ms);
    };
    const timer = setTimeout(() => done(0), 8000);
    el.preload = 'metadata';
    el.onloadedmetadata = () => done(Number.isFinite(el.duration) ? Math.round(el.duration * 1000) : 0);
    el.onerror = () => done(0);
    el.src = url;
  });
}
