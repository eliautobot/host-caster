// Music already on this device, added to the library as references to the files where they are (no copy, no upload).
// One scanner per platform: Android (MediaStore), the desktop app (music folders) and Chrome/Edge (a folder the
// browser keeps access to). Device songs never sync to other devices (TrackSource 'device', not in SYNCED_SOURCES).

export type DevicePlatform = 'android' | 'desktop' | 'web';

/** Access to the music: Android's audio permission, or the browser's permission for a stored folder. */
export type DeviceAccess = 'granted' | 'prompt' | 'denied' | 'blocked' | 'unsupported';

/** A song file the scan found. `ref` is the Track.ref ('android:<id>', 'desktop:<folder>/<path>', 'web:<folder>/<path>'). */
export interface DeviceSong {
  ref: string;
  /** folder the switches act on ('Music/Albums/Blue'); '' = the top of a music folder */
  folder: string;
  /** file name */
  name: string;
  /** path shown to people and used to match playlist files ('Music/Albums/Blue/01 Song.mp3') */
  path: string;
  size: number;
  mime: string;
  /** epoch ms; with `size`, tells a changed file from the same one */
  modifiedAt: number;
  /** 0 = unknown */
  durationMs: number;
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  year?: number;
  genre?: string;
  trackNo?: number;
  discNo?: number;
  /** Android: MediaStore album id (one cover per album) */
  albumKey?: string;
  /** what the system says the file is, when it knows (Android) */
  kind?: 'music' | 'ringtone' | 'notification' | 'alarm' | 'podcast' | 'audiobook' | 'recording';
  /** desktop/web: tags not read yet (read only for new or changed files) */
  needsTags?: boolean;
}

export interface DeviceFolder {
  key: string;
  /** songs in it (music only, after the filters) */
  count: number;
  included: boolean;
}

/** A root the person picked (desktop, web). */
export interface DeviceRoot {
  id: string;
  /** full path on the computer (desktop) or the folder's name (web) */
  label: string;
}

export interface DeviceMusicSettings {
  /** the person turned device music on (the first scan was added) */
  enabled: boolean;
  /** rescan when the app opens or comes back */
  autoUpdate: boolean;
  /** folder keys left out */
  excluded: string[];
  lastScanAt?: number;
  /** an add was started and has not finished (the app closed or updated): the next start picks it up */
  pending?: boolean;
}

/** What a scan could not read right now (a network drive that did not answer, a folder that is not there). */
export interface ScanGaps {
  /** Track.ref prefixes ('desktop:<folder>/' = a whole folder, 'desktop:<folder>/<dir>/' = a folder in it) or exact refs */
  unreachable: string[];
  /** the picked folders that were not there at all (labels for the person) */
  missing: string[];
}

/** music files of a kind that does not play here (.wma ...) in a picked folder (DeviceRoot.id) */
export interface UnsupportedFiles {
  folder: string;
  /** '.wma' */
  ext: string;
  count: number;
}

/** What a picked folder (desktop) holds and what became of it: the answer to "why are my songs not there". */
export interface RootReport {
  /** its songs in the library */
  songs: number;
  /** song files the last look found in it */
  found: number;
  /** left out: shorter than 30 s, or a song the library already has */
  short: number;
  duplicates: number;
  /** places in it (folders or files) that could not be read on the last look */
  unreadable: number;
  /** the folder itself was not there on the last look */
  missing: boolean;
  /** music files of kinds that do not play here */
  unsupported: { ext: string; count: number }[];
}

export const DEFAULT_DEVICE_SETTINGS: DeviceMusicSettings = { enabled: false, autoUpdate: true, excluded: [] };

export interface DeviceScanner {
  platform: DevicePlatform;
  access(): Promise<DeviceAccess>;
  /** asks for access (Android permission prompt); call from a tap */
  requestAccess(): Promise<DeviceAccess>;
  /** every audio file the system lists (filters run after) */
  scan(): Promise<DeviceSong[]>;
  /** scan() plus what could not be read right now: songs under those places are kept, never taken as deleted */
  scanFull?(): Promise<{ songs: DeviceSong[]; gaps: ScanGaps; unsupported?: UnsupportedFiles[] }>;
  /** fills in tags (desktop/web: read from the file) */
  readTags?(song: DeviceSong): Promise<DeviceSong & { picture?: { data: Uint8Array; mime: string } }>;
  /** cover art for a song (Android: one per album) */
  artwork?(song: DeviceSong): Promise<Blob | undefined>;
  /** playable URL for a Track.ref */
  url(ref: string): Promise<string>;
  /** desktop/web: the folders the person picked */
  roots?(): Promise<DeviceRoot[]>;
  /** a picker opens; desktop: `path` adds the suggested folder without one. undefined = cancelled */
  addRoot?(path?: string): Promise<DeviceRoot | undefined>;
  removeRoot?(id: string): Promise<void>;
  /** desktop: the folder moved; a picker chooses where it is now (its songs keep their likes and plays). undefined = cancelled */
  relocateRoot?(id: string): Promise<DeviceRoot | undefined>;
  /** desktop: the system Music folder, suggested first */
  suggestedRoot?(): Promise<string | undefined>;
  /** Android: the app's page in the system settings (after "don't allow" twice) */
  openSettings?(): Promise<void>;
}
