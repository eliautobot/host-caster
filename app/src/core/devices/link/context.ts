// Your devices: what the links code needs from the rest of the app (the hub, the published catalog, names, presence),
// handed over by startLinks() (stream.ts) once this device has the account key. One place to read it from, so
// receive.ts, stream.ts and the bridges do not import each other.
import type { Track } from '../../types';
import type { DeviceHub } from '../types';
import type { LinkManager } from './links';
import type { FetchResponder } from './session';

export interface LinkContext {
  hub: DeviceHub;
  /** this device shares its music right now (approved, sharing on, desktop or Android) */
  sharing(): boolean;
  /** a song of this device's published catalog (undefined: not shared) */
  localSong(songId: string): Promise<Track | undefined>;
  /** a cover of this device's published catalog */
  localArt(art: string): Promise<Blob | undefined>;
  deviceName(deviceId: string): string | undefined;
  isOnline(deviceId: string): boolean;
  /** an approved device of the account right now (links to others close and are refused); default: all */
  approved?(deviceId: string): boolean;
  /** songs being sent to other devices right now */
  onStreams?(active: number): void;
  /** this device lets the others use the models that run on it right now (modelShare.ts) */
  models?(): boolean;
  /** answers model requests (gateway.ts) */
  fetchRespond?: FetchResponder;
}

let current: { ctx: LinkContext; links: LinkManager } | undefined;

export function setLinks(v: { ctx: LinkContext; links: LinkManager } | undefined): void {
  current = v;
}

export function currentLinks(): { ctx: LinkContext; links: LinkManager } | undefined {
  return current;
}
