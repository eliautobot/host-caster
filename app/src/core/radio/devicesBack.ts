// Your devices and a station on air: the station remembers which devices it left out when it built its queue (they were
// offline, or Your devices was not connected yet) and which ones lost their songs while it played; when one of them can
// be asked again (online, or a link is open) the radio builds what plays next again (radio.refreshQueue). This does
// not depend on the 20 s away watch (devices/stream.ts watchAway) having seen the device leave.
// The music starts again by itself only when it stopped solely because a device went offline (its songs left and nothing
// was left to play) while the station was on air and playing; a station the person paused waits for a tap.
import { remoteDeviceAvailable, remoteDeviceOf } from '../devices/remoteInfo';
import type { PlayerStatus, Track } from '../types';

/** how often the devices left out are looked at (a map lookup) while there are any */
export const BACK_CHECK_MS = 4000;
/** a stop this soon after a device's songs left (or a song ended with nothing after it) is a stop for that device */
export const HALT_WINDOW_MS = 3000;

export interface StationDevicesDeps {
  /** the device can be asked now (online or a link is open) */
  available?(deviceId: string): boolean;
  /** a device the station left out is back: build what plays next again (and play, when `halted`) */
  onBack(): void;
  now?(): number;
  everyMs?: number;
}

const devicesOf = (tracks: readonly Pick<Track, 'source' | 'ref'>[]): Set<string> => {
  const out = new Set<string>();
  for (const t of tracks) {
    if (t.source !== 'remote') continue;
    const d = remoteDeviceOf(t.ref);
    if (d) out.add(d);
  }
  return out;
};

export class StationDevices {
  private waiting = new Set<string>();
  private inQueue = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private status?: PlayerStatus;
  private offlineAt = -Infinity;
  private endedAt = -Infinity;
  /** the music stopped only because a device went offline (and the station is on air): it starts again by itself */
  halted = false;

  constructor(private deps: StationDevicesDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private available(deviceId: string): boolean {
    return (this.deps.available ?? remoteDeviceAvailable)(deviceId);
  }

  /** devices the station waits for */
  get leftOut(): string[] {
    return [...this.waiting];
  }

  /** The queue was built (start, refresh): the devices it left out, and those whose songs it holds. */
  built(q: { tracks: readonly Pick<Track, 'source' | 'ref'>[]; leftOut?: readonly string[] }): void {
    this.inQueue = devicesOf(q.tracks);
    this.waiting = new Set(q.leftOut ?? []);
    this.arm();
  }

  /**
   * Songs of a device that is offline left the queue or did not start (player 'leftout' / 'skipped' / a
   * DeviceOfflineError). `track`: the song it was about; without one, every device of the queue that is not available.
   */
  offline(track?: Pick<Track, 'source' | 'ref'>): void {
    this.offlineAt = this.now();
    const ids = track ? devicesOf([track]) : this.inQueue;
    for (const d of ids) if (!this.available(d)) this.waiting.add(d);
    this.arm();
  }

  /** a song ended by itself (the queue may have run out) */
  ended(): void {
    this.endedAt = this.now();
  }

  /** The player's status (every player state event: cheap). */
  state(s: PlayerStatus): void {
    const was = this.status;
    this.status = s;
    if (s === was) return;
    if (s === 'playing') {
      this.halted = false;
      this.offlineAt = -Infinity;
      this.endedAt = -Infinity;
      return;
    }
    if (s === 'loading') {
      this.halted = false;
      return;
    }
    // stopped while it played or was starting: for a device only when its songs just left (or the queue ran out with
    // songs of a device left out); a pause by the person is not
    if (was === 'playing' || was === 'loading') {
      const t = this.now();
      this.halted = this.waiting.size > 0 && (t - this.offlineAt <= HALT_WINDOW_MS || t - this.endedAt <= HALT_WINDOW_MS);
    }
  }

  /** Off air: forgets everything. */
  stop(): void {
    this.disarm();
    this.waiting.clear();
    this.inQueue.clear();
    this.status = undefined;
    this.halted = false;
    this.offlineAt = -Infinity;
    this.endedAt = -Infinity;
  }

  /** Looks at the devices left out now (also run by the timer). */
  check(): void {
    const back = [...this.waiting].filter((d) => this.available(d));
    if (!back.length) return;
    for (const d of back) this.waiting.delete(d);
    if (!this.waiting.size) this.disarm();
    this.deps.onBack();
  }

  private arm(): void {
    if (!this.waiting.size) return this.disarm();
    this.timer ??= setInterval(() => this.check(), this.deps.everyMs ?? BACK_CHECK_MS);
  }

  private disarm(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
