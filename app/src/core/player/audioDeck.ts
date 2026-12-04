// The HTML audio adapter: local files, music on the device, the server library, internet streams and Subsonic URLs.
// Each deck owns two elements: one routed through the Web Audio graph (same-origin/blob URLs) and one plain element
// for cross-origin URLs (radio streams send no CORS headers; routing them would play silence).
import { clearRemoteSongNote, isProgress, logRemote, offlineText, onRemoteSongNote, remoteAvailable, remoteFailText, remoteLogLabel, remoteSongNote } from '../devices/remoteInfo';
import { resolveTrackUrl } from '../services/resolve';
import type { AdapterEvents, PlayerAdapter, Track } from '../types';
import { createEmitter } from '../util/emitter';
import { DeviceOfflineError } from './errors';
import { isRoutableUrl, rampParam, type AudioGraph } from './graph';

const PLAYABLE = new Set<Track['source']>(['local', 'server', 'stream', 'subsonic', 'device', 'remote']);
export const LOAD_TIMEOUT_MS = 20_000;
/**
 * A song on another device that shows progress (its device answered the link's check while it reads a slow drive, its
 * bytes are coming) gets LOAD_TIMEOUT_MS again from that progress, up to this long in all. A device that shows nothing
 * is given up after LOAD_TIMEOUT_MS as before. The serving device's own file limit (20 s) and the link's (25 s) say why
 * before this; the bridges' head limit (30 s) is the last word.
 */
export const REMOTE_LOAD_MAX_MS = 45_000;

function makeElement(): HTMLAudioElement {
  const el = new Audio();
  el.preload = 'auto';
  el.setAttribute('playsinline', '');
  return el;
}

export class AudioDeck implements PlayerAdapter {
  private emitter = createEmitter<AdapterEvents>();
  private routedEl?: HTMLAudioElement;
  private directEl?: HTMLAudioElement;
  private gain?: GainNode;
  private el?: HTMLAudioElement;
  private track?: Track;
  /** the current element plays through the Web Audio graph (the player ducks it there) */
  routed = false;

  constructor(
    readonly id: string,
    private graph: AudioGraph | null,
  ) {}

  canPlay(track: Track): boolean {
    return PLAYABLE.has(track.source);
  }

  /** the element in use (tests, debug) */
  get element(): HTMLAudioElement | undefined {
    return this.el;
  }

  get gainValue(): number | undefined {
    return this.routed ? this.gain?.gain.value : this.el?.volume;
  }

  async load(track: Track): Promise<void> {
    // a new try at a song on another device: what happened to the last one does not count
    if (track.source === 'remote') clearRemoteSongNote(track.ref);
    const url = await resolveTrackUrl(track);
    const routable = Boolean(this.graph?.supported) && track.source !== 'stream' && isRoutableUrl(url);
    const el = routable ? this.routedElement() : this.directElement();
    const other = el === this.routedEl ? this.directEl : this.routedEl;
    if (other) release(other);
    this.el = el;
    this.routed = routable && Boolean(this.gain);
    this.track = track;
    el.src = url;
    el.load();
    await waitForMetadata(el, track.source === 'stream', track);
  }

  /** Songs on another of the person's devices (Your devices): a cheap check ahead, the device is online. */
  async probe(track: Track): Promise<void> {
    if (track.source === 'remote' && !remoteAvailable(track.ref)) throw new DeviceOfflineError(offlineText(track.ref));
  }

  async play(): Promise<void> {
    if (!this.el) throw new Error('Nothing loaded');
    if (this.routed) await this.graph?.resume();
    await this.el.play();
  }

  pause(): void {
    this.el?.pause();
  }

  seek(ms: number): void {
    if (!this.el || !Number.isFinite(this.el.duration)) return;
    this.el.currentTime = Math.max(0, Math.min(ms / 1000, this.el.duration - 0.05));
  }

  get positionMs(): number {
    return this.el ? this.el.currentTime * 1000 : 0;
  }

  /** Routed: the deck's own gain (crossfades); plain: the full output level. */
  volume(level: number): void {
    if (this.routed && this.gain && this.graph?.ctx) {
      rampParam(this.graph.ctx, this.gain.gain, level, level, 0);
      if (this.el) this.el.volume = 1;
    } else if (this.el) {
      this.el.volume = clamp(level);
    }
  }

  /** Smooth gain ramp; only used while routed (plain elements are stepped by the player). */
  rampVolume(level: number, ms: number): void {
    if (this.routed && this.gain && this.graph?.ctx) rampParam(this.graph.ctx, this.gain.gain, this.gain.gain.value, level, ms);
    else this.volume(level);
  }

  unload(): void {
    for (const el of [this.routedEl, this.directEl]) if (el) release(el);
    this.el = undefined;
    this.track = undefined;
  }

  on<E extends keyof AdapterEvents>(event: E, cb: (payload: AdapterEvents[E]) => void): () => void {
    return this.emitter.on(event, cb);
  }

  private routedElement(): HTMLAudioElement {
    if (!this.routedEl) {
      const el = makeElement();
      this.gain = this.graph?.route(el, 'music');
      this.wire(el);
      this.routedEl = el;
    }
    return this.routedEl;
  }

  private directElement(): HTMLAudioElement {
    if (!this.directEl) {
      const el = makeElement();
      this.wire(el);
      this.directEl = el;
    }
    return this.directEl;
  }

  private wire(el: HTMLAudioElement) {
    const mine = () => el === this.el;
    const time = () => {
      if (!mine()) return;
      const d = el.duration;
      const durationMs = Number.isFinite(d) && d > 0 ? d * 1000 : (this.track?.durationMs ?? 0);
      this.emitter.emit('time', { positionMs: el.currentTime * 1000, durationMs });
    };
    el.addEventListener('timeupdate', time);
    el.addEventListener('durationchange', time);
    el.addEventListener('play', () => mine() && this.emitter.emit('play', undefined));
    el.addEventListener('pause', () => mine() && !el.ended && this.emitter.emit('pause', undefined));
    el.addEventListener('ended', () => mine() && this.emitter.emit('ended', undefined));
    el.addEventListener('error', () => {
      if (!mine() || !el.getAttribute('src')) return;
      this.emitter.emit('error', new Error(mediaErrorText(el.error, this.track)));
    });
  }
}

function release(el: HTMLAudioElement) {
  el.pause();
  if (el.getAttribute('src')) {
    el.removeAttribute('src');
    el.load();
  }
}

function clamp(x: number) {
  return Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
}

function waitForMetadata(el: HTMLAudioElement, live: boolean, track?: Track): Promise<void> {
  if (el.readyState >= 1) return Promise.resolve();
  const remote = track?.source === 'remote' ? track.ref : undefined;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let offNote: (() => void) | undefined;
    const done = (fn: () => void) => {
      clearTimeout(timer);
      offNote?.();
      el.removeEventListener('loadedmetadata', ok);
      el.removeEventListener('error', bad);
      fn();
    };
    const ok = () => done(resolve);
    const bad = () => done(() => reject(new Error(mediaErrorText(el.error, remote ? track : undefined))));
    // live streams can take a while to send the first bytes; let play() keep waiting
    const slow = () => {
      if (!remote) return new Error('The song took too long to load');
      const note = remoteSongNote(remote);
      logRemote(`remote song ${remoteLogLabel(remote)} gave up at the player after ${Date.now() - started} ms (${note ? `${note.state}${note.code ? ` ${note.code}` : ''}` : 'no answer yet'})`);
      return new Error(remoteFailText(remote));
    };
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => done(live ? resolve : () => reject(slow())), ms);
    };
    arm(LOAD_TIMEOUT_MS);
    // a song on another device that shows progress gets the time again from there, within REMOTE_LOAD_MAX_MS in all
    if (remote)
      offNote = onRemoteSongNote((ref, note) => {
        if (ref !== remote || !isProgress(note)) return;
        arm(Math.max(0, Math.min(LOAD_TIMEOUT_MS, started + REMOTE_LOAD_MAX_MS - Date.now())));
      });
    el.addEventListener('loadedmetadata', ok);
    el.addEventListener('error', bad);
  });
}

function mediaErrorText(err: MediaError | null, track?: Track): string {
  // a song on another device: the bytes did not come (its device went offline or the connection broke)
  if (track?.source === 'remote' && err?.code !== 3) return remoteFailText(track.ref);
  const name = track ? `"${track.title}"` : 'This song';
  switch (err?.code) {
    case 2:
      return `${name} could not be loaded (network error)`;
    case 3:
      return `${name} could not be decoded`;
    case 4:
      return `${name} is in a format this browser cannot play`;
    default:
      return `${name} could not be played`;
  }
}
