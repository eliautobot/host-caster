// Your devices, for the player and the stations (no imports: cheap to load with the player): which device a remote
// song is on, its name, whether it can play now, and the words for why not. startLinks() (stream.ts) fills it in.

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

/** why a remote song stopped or did not start (the media element's error) */
export function remoteFailText(ref: string): string {
  return remoteAvailable(ref) ? unreachableText(ref) : offlineText(ref);
}
