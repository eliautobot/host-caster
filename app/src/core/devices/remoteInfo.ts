// Your devices, for the player and the stations (no imports: cheap to load with the player): which device a remote
// song is on, its name, whether it can play now, and the words for why not. startLinks() (stream.ts) fills it in.
// receive.ts notes what a remote song's requests went through (waiting, slow, retrying, streaming, failed with a code):
// the player's deck waits longer while the device shows progress, and says why a song did not play from that note.

export interface RemoteLookup {
  name(deviceId: string): string | undefined;
  /** online, or an open link to it */
  available(deviceId: string): boolean;
}

let lookup: RemoteLookup | undefined;

export function setRemoteLookup(l: RemoteLookup | undefined): void {
  lookup = l;
}

/** '<deviceId>/<songId>' -> the device id (undefined: not a remote ref) */
export function remoteDeviceOf(ref: string): string | undefined {
  const i = typeof ref === 'string' ? ref.indexOf('/') : -1;
  return i > 0 ? ref.slice(0, i) : undefined;
}

/** "Sam's PC", or a neutral name when the device is not known here */
export function remoteDeviceName(ref: string): string {
  const id = remoteDeviceOf(ref);
  return (id && lookup?.name(id)) || 'Your other device';
}

/** the song's device can be asked right now (false when Your devices is not running here) */
export function remoteAvailable(ref: string): boolean {
  const id = remoteDeviceOf(ref);
  return Boolean(id && lookup?.available(id));
}

/** the device can be asked right now: online, or a link to it is open (false when Your devices is not running here) */
export function remoteDeviceAvailable(deviceId: string): boolean {
  return Boolean(deviceId && lookup?.available(deviceId));
}

export const offlineText = (ref: string): string => `${remoteDeviceName(ref)} is offline`;
/** what the hosts say when a song asked for is only on a device that is offline (song requests, play_song) */
export const offlineAnswer = (device: string): string => `That one is on ${device}, which is offline right now.`;
export const unreachableText = (ref: string): string => `Couldn't reach ${remoteDeviceName(ref)}`;
/** the device is there but its music folder answers too slowly (a sleeping or busy network drive) */
export const slowReadText = (ref: string): string => `${remoteDeviceName(ref)} took too long to read this song from its music folder`;

/**
 * The words for a failure code of a remote song (receive.ts RangeFailure: the serving device's ERROR codes and the
 * link's own). Lost connections and links that did not answer say "Couldn't reach", or "is offline" when it is.
 */
export function remoteProblemText(ref: string, code: string | undefined): string {
  const name = remoteDeviceName(ref);
  switch (code) {
    case 'offline':
      return offlineText(ref);
    case 'not_found':
      return `This song is not on ${name} any more`;
    case 'not_sharing':
      return `${name} is not sharing its music right now`;
    case 'busy':
      return `${name} is sending too many songs at once right now`;
    case 'slow_read':
    case 'read_timeout':
      return slowReadText(ref);
    case 'read_failed':
    case 'bad_range':
      return `${name} could not read this song`;
    default:
      return remoteAvailable(ref) ? unreachableText(ref) : offlineText(ref);
  }
}

/** why a remote song stopped or did not start (the media element's error, the deck's time limit) */
export function remoteFailText(ref: string): string {
  const note = remoteSongNote(ref);
  if (note?.state === 'failed') return remoteProblemText(ref, note.code);
  if (note?.state === 'slow') return slowReadText(ref);
  return remoteAvailable(ref) ? unreachableText(ref) : offlineText(ref);
}

// ------------------------------------------------------------------------------------------------ what happened

/**
 * What the requests for a remote song went through lately. waiting: asked; slow: the device answers but has not sent
 * the song yet (it is reading a slow drive); retrying: the link did not answer, the song is asked again on a new one;
 * streaming: its bytes come; failed: `code` says why (a RangeFailure code).
 */
export interface RemoteSongNote {
  state: 'waiting' | 'slow' | 'retrying' | 'streaming' | 'failed';
  code?: string;
  /** when it was noted (ms) */
  at: number;
}

/** a note older than this says nothing about the song playing now */
const NOTE_FRESH_MS = 120_000;
const NOTES_KEPT = 32;
const notes = new Map<string, RemoteSongNote>();
const noteWatchers = new Set<(ref: string, note: RemoteSongNote) => void>();

/** the device did something for the song: the player's deck waits longer for it */
export const isProgress = (n: RemoteSongNote): boolean => n.state === 'slow' || n.state === 'streaming';

export function noteRemoteSong(ref: string, state: RemoteSongNote['state'], code?: string): void {
  const note: RemoteSongNote = { state, at: Date.now(), ...(code ? { code } : {}) };
  notes.delete(ref);
  notes.set(ref, note);
  if (notes.size > NOTES_KEPT) notes.delete(notes.keys().next().value!);
  for (const cb of noteWatchers) {
    try {
      cb(ref, note);
    } catch {
      // a watcher's problem
    }
  }
}

/** the song's latest note, when it is recent */
export function remoteSongNote(ref: string): RemoteSongNote | undefined {
  const n = notes.get(ref);
  return n && Date.now() - n.at <= NOTE_FRESH_MS ? n : undefined;
}

/** a new try at the song starts: what happened to the last one does not count */
export function clearRemoteSongNote(ref: string): void {
  notes.delete(ref);
}

export function onRemoteSongNote(cb: (ref: string, note: RemoteSongNote) => void): () => void {
  noteWatchers.add(cb);
  return () => noteWatchers.delete(cb);
}

let logSink: ((line: string) => void) | undefined;

/** where logRemote writes (stream.ts: the desktop app's log file); undefined = the console */
export function setRemoteLog(fn: ((line: string) => void) | undefined): void {
  logSink = fn;
}

/** '<deviceId>/<songId>' as it goes in a log line: the device id shortened, the song's catalog id (no titles) */
export function remoteLogLabel(ref: string): string {
  const i = typeof ref === 'string' ? ref.indexOf('/') : -1;
  return i > 0 ? `${ref.slice(0, Math.min(i, 8))}/${ref.slice(i + 1)}` : 'unknown';
}

/** One line about a remote song that did not play: codes and timings only, no titles. */
export function logRemote(line: string): void {
  try {
    if (logSink) logSink(line);
    else console.warn(`[hostcaster] devices: ${line}`);
  } catch {
    // logging never stops a song
  }
}
