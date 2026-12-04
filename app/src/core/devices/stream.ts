// Your devices: playing a song that is on another of the person's devices, and the links behind it.
// remoteSongUrl(track) (resolveTrackUrl, case 'remote') checks the device is online and the link opens (so the player
// gets a clear error early), then picks where the media element reads from: the desktop app's bridge
// (app://host-caster/_remote/...), the Android app's bridge (/_hostcaster_remote_/<token>/...), the service worker
// (/_hc_remote/... on the web), else a blob of the whole song downloaded first. From the first remote song on it
// follows the player: when the next song of the queue is on another device, that device's link opens ahead, and once
// the current song plays, the next song's first 512 KB are fetched (receive.ts prefetchRemote): it starts at once.
// startLinks(ctx) runs the links once this device has the account key (devices index), stopLinks() at sign-out.
import { deviceFetch } from '../ai/http';
import { setThisDevice } from '../ai/choices';
import { setModelLinks } from '../ai/route';
import { desktop, helperFetch, isDesktop } from '../native/desktop';
import { isNative } from '../native/platform';
import { DeviceOfflineError, PlaybackError } from '../player/errors';
import type { PlayerState, Track } from '../types';
import type { ArtFetcher } from './catalog';
import { androidBridgeAvailable, androidRemoteUrl, startAndroidBridge } from './bridges/android';
import { desktopBridgeAvailable, desktopRemoteUrl, startDesktopBridge } from './bridges/desktop';
import { startSwBridge, swBridgeReady, swRemoteUrl } from './bridges/sw';
import { currentLinks, setLinks, type LinkContext } from './link/context';
import { LinkError, LinkManager, type LinkInfo } from './link/links';
import { webrtcConnector } from './link/peer';
import { BLOB_MAX_BYTES, abortRemoteBlobs, dropRemoteBlobs, fetchArt, handleRangeRequest, keepAhead, prefetchRemote, remoteSongBlobUrl, setBlobPins } from './receive';
import { logRemote, offlineText, remoteDeviceName, remoteLogLabel, remoteProblemText, setRemoteLog, setRemoteLookup, unreachableText } from './remoteInfo';
import { parseRemoteRef } from './remoteTracks';
import { ModelGateway } from './gateway';
import { fetchThroughDevice } from './modelFetch';
import { localProvider, modelShare } from './modelShare';
import { Server } from './serve';
import { setServingSongs } from './serving';
import { waitForPresence } from './presence';
import type { DeviceHub, DevicesState } from './types';

export type { LinkContext } from './link/context';

let server: Server | undefined;
let bridgeStops: (() => void)[] = [];

/** Starts the links (answering other devices when this one shares) and the bridges. Again = restart. */
export function startLinks(ctx: LinkContext): LinkManager {
  stopLinks();
  const approved = ctx.approved ? (id: string) => ctx.approved!(id) : undefined;
  server = new Server({ sharing: () => ctx.sharing(), song: (id) => ctx.localSong(id), art: (a) => ctx.localArt(a), approved });
  const links = new LinkManager({
    hub: ctx.hub,
    sharing: () => ctx.sharing(),
    respond: server.respond,
    models: ctx.models ? () => ctx.models!() : undefined,
    fetchRespond: ctx.fetchRespond,
    direct: webrtcConnector(),
    approved,
  });
  links.start();
  server.onActive((n) => {
    ctx.onStreams?.(n);
    // the music folders' automatic look waits while songs are being sent (serving.ts)
    setServingSongs(n);
  });
  setLinks({ ctx, links });
  // models on another device of the account, through the links (core/ai/route.ts)
  setModelLinks({
    me: () => ctx.hub.me ?? undefined,
    deviceName: (id) => ctx.deviceName(id),
    online: (id) => ctx.isOnline(id) || links.hasLink(id),
    waitOnline: (id, signal) => waitForPresence(ctx.hub, () => ctx.isOnline(id) || links.hasLink(id), { signal }),
    wake: () => ctx.hub.wake?.(),
    connected: () => ctx.hub.connected,
    fetch: (deviceId, provider, req, signal) => fetchThroughDevice(links, deviceId, provider, req, signal),
  });
  setRemoteLookup({ name: (id) => ctx.deviceName(id), available: (id) => ctx.isOnline(id) || links.hasLink(id) });
  // songs that did not play: a line in the desktop app's log file (the page log), else the console
  setRemoteLog(desktop?.log ? (line) => desktop!.log!('warn', `devices: ${line}`) : undefined);
  const handle = (r: Parameters<typeof handleRangeRequest>[0], s: Parameters<typeof handleRangeRequest>[1], signal: AbortSignal) => handleRangeRequest(r, s, signal);
  bridgeStops = [startDesktopBridge(handle), startAndroidBridge(handle), startSwBridge(handle)].filter((s): s is () => void => Boolean(s));
  return links;
}

export function stopLinks(): void {
  setModelLinks(undefined);
  for (const stop of bridgeStops) stop();
  bridgeStops = [];
  currentLinks()?.links.stop();
  setLinks(undefined);
  setRemoteLookup(undefined);
  setRemoteLog(undefined);
  setServingSongs(0);
  dropRemoteBlobs();
  server = undefined;
}

/** What wireLinks needs of the devices service (C1, core/devices/service.ts). */
export interface LinkHost {
  readonly state: DevicesState;
  readonly hub: DeviceHub;
  on(event: 'change', cb: (s: DevicesState) => void): () => void;
  localSong(songId: string): Promise<Track | undefined>;
  localArt(art: string): Promise<Blob | undefined>;
  isOnline(deviceId: string): boolean;
  deviceName(deviceId: string): string | undefined;
  setArtFetcher(fn: ArtFetcher | undefined): void;
  setActiveStreams(n: number): void;
}

/** this device shares right now: it has the key, its sharing switch is on and it is a desktop or Android app */
export const sharingIn = (s: DevicesState): boolean => s.phase === 'ready' && Boolean(s.me?.serves) && s.canServe;

/**
 * `deviceId` is an approved device of the account in `s` (the list the server gave last). A list that is not loaded
 * yet (empty) says yes: the server still refuses signals from devices it does not know.
 */
export const approvedIn = (s: DevicesState, deviceId: string): boolean =>
  s.devices.length === 0 || s.devices.some((d) => d.id === deviceId && d.status === 'approved');

/** the ids of the approved devices, to see when the list changed */
const approvedKey = (s: DevicesState): string =>
  s.devices
    .filter((d) => d.status === 'approved')
    .map((d) => d.id)
    .sort()
    .join(',');

/**
 * Runs the links while this device has the account key (phase 'ready'): starts them, gives the catalog code its cover
 * fetcher, reports songs being sent, and closes serving links when sharing goes off. Returns the unsubscribe.
 */
export function wireLinks(host: LinkHost): () => void {
  let running = false;
  let sharing = false;
  let peers = '';
  const away = watchAway(host);
  // the models that run on this device, for the others (a browser tab never answers)
  const gateway = new ModelGateway({
    me: () => host.state.me?.id,
    enabled: () => modelShare.state.enabled,
    approved: (id) => approvedIn(host.state, id),
    provider: localProvider,
    fetch: (url, init) => deviceFetch(url, init),
    // the desktop app runs ChatGPT plan brains placed on this computer in its local helper (its ChatGPT sign-in)
    planChat: isDesktop
      ? (chat, signal) =>
          helperFetch('/api/ai/chat', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(chat), signal })
      : undefined,
  });
  gateway.onActive((n) => modelShare.setActive(n));
  let modelsOn = false;
  const offModels = modelShare.on(() => {
    const now = modelShare.serving();
    if (running && now !== modelsOn) sharingChanged();
    modelsOn = now;
  });
  let online: string | undefined;
  const sync = (s: DevicesState) => {
    const ready = s.phase === 'ready' && Boolean(s.me);
    // this device's per-device choices of brains, voices and ears apply while it is on Your devices
    setThisDevice(ready ? s.me!.id : undefined);
    // the desktop and phone apps answer model requests (a browser only when a test makes it share like the desktop app)
    if (ready) modelShare.start(s.me!.id, s.canServe || isDesktop || isNative, isDesktop);
    else modelShare.stop();
    // a device came online or went offline: the models that run on it are checked again (their status on the cards)
    const nowOnline = s.devices
      .filter((d) => d.status === 'approved' && d.id !== s.me?.id && d.online)
      .map((d) => d.id)
      .sort()
      .join(',');
    if (ready && online !== undefined && nowOnline !== online) {
      const before = new Set(online.split(',').filter(Boolean));
      const after = new Set(nowOnline.split(',').filter(Boolean));
      const changed = [...before, ...after].filter((id) => before.has(id) !== after.has(id));
      if (changed.length) void import('../ai/check').then((m) => changed.forEach((id) => void m.recheckDevice(id)));
    }
    online = ready ? nowOnline : undefined;
    if (ready && !running) {
      running = true;
      peers = approvedKey(s);
      startLinks({
        hub: host.hub,
        sharing: () => sharingIn(host.state),
        approved: (id) => approvedIn(host.state, id),
        localSong: (id) => host.localSong(id),
        localArt: (a) => host.localArt(a),
        deviceName: (id) => host.deviceName(id),
        isOnline: (id) => host.isOnline(id),
        onStreams: (n) => host.setActiveStreams(n),
        models: () => modelShare.serving(),
        fetchRespond: gateway.respond,
      });
      // once presence has settled: how the models on the other devices are reached from here (Home's banner)
      const meId = s.me!.id;
      setTimeout(() => {
        if (running) void import('../ai/check').then((m) => m.checkPlacedElsewhere(meId)).catch(() => undefined);
      }, 4000);
      host.setArtFetcher((id, art) => fetchArt(id, art));
    } else if (!ready && running) {
      running = false;
      host.setArtFetcher(undefined);
      stopLinks();
      host.setActiveStreams(0);
    }
    const now = sharingIn(s);
    // off: serving links close unless models still need them; on: open links hear it (HELLO again)
    if (running && sharing !== now) sharingChanged();
    sharing = now;
    // a device was removed or denied (the hub's 'devices' event, then the service's refresh): its links close
    const key = approvedKey(s);
    if (running && key !== peers) currentLinks()?.links.peersChanged();
    peers = key;
  };
  sync(host.state);
  const off = host.on('change', sync);
  return () => {
    off();
    offModels();
    away();
    modelShare.stop();
    if (running) stopLinks();
    running = false;
  };
}

/** a device must be gone this long (no presence, no open link) before its songs leave the queue: a server restart or
 * a reconnecting socket is not "offline" */
export const AWAY_MS = 20_000;
const AWAY_CHECK_MS = 5_000;

/**
 * Songs of a device that went away leave what plays next (one note), so the player and the hosts' next break never
 * count on them; a station builds them back in when the device is online again (radio/queue.ts).
 */
export function watchAway(
  host: Pick<LinkHost, 'state' | 'isOnline'>,
  opts: { leaveOut?: (deviceId: string, reason: string) => void; back?: (deviceId: string) => void; now?: () => number } = {},
): () => void {
  const since = new Map<string, number>();
  const left = new Set<string>();
  const now = opts.now ?? Date.now;
  const leaveOut = opts.leaveOut ?? ((deviceId: string, reason: string) => void leaveOutDevice(deviceId, reason));
  const back = opts.back ?? (() => void stationBack());
  const check = () => {
    const s = host.state;
    if (s.phase !== 'ready') return;
    const t = now();
    for (const d of s.devices) {
      if (d.id === s.me?.id) continue;
      if (host.isOnline(d.id) || currentLinks()?.links.hasLink(d.id)) {
        since.delete(d.id);
        // its songs left the queue while it was gone: the station takes them back
        if (left.delete(d.id)) back(d.id);
        continue;
      }
      const from = since.get(d.id) ?? t;
      since.set(d.id, from);
      if (t - from >= AWAY_MS && !left.has(d.id)) {
        left.add(d.id);
        leaveOut(d.id, `${d.name} is offline`);
      }
    }
  };
  const timer = setInterval(check, AWAY_CHECK_MS);
  return () => clearInterval(timer);
}

async function stationBack(): Promise<void> {
  const { radio } = await import('../radio');
  await radio.refreshQueue().catch(() => undefined);
}

async function leaveOutDevice(deviceId: string, reason: string): Promise<void> {
  const { player } = await import('../player');
  player.leaveOut((t) => t.source === 'remote' && parseRemoteRef(t.ref)?.deviceId === deviceId, reason);
}

/** this device's sharing switch changed: serving links close when it went off */
export function sharingChanged(): void {
  currentLinks()?.links.sharingChanged();
}

/** songs being sent to other devices right now */
export function activeStreams(): number {
  return server?.active ?? 0;
}

/** The media element's URL for a remote song. Throws a PlaybackError ('failed') with words people understand. */
export async function remoteSongUrl(track: Track): Promise<string> {
  const ref = parseRemoteRef(track.ref);
  if (!ref) throw new PlaybackError(`"${track.title}" is not on one of your devices`, 'failed');
  const cur = currentLinks();
  if (!cur) throw new PlaybackError(`Connect this device in Settings, Your devices, to play music from ${remoteDeviceName(track.ref)}`, 'failed');
  const { ctx, links } = cur;
  const opening = Date.now();
  // presence may be behind (this device's hub reconnecting, that device just back): wake the hub, wait a little
  if (!(await waitForPresence(ctx.hub, () => ctx.isOnline(ref.deviceId) || links.hasLink(ref.deviceId)))) {
    logRemote(`remote song ${remoteLogLabel(track.ref)} failed: offline (hub ${ctx.hub.connected ? 'connected' : 'not connected'}, waited ${Date.now() - opening} ms)`);
    throw new DeviceOfflineError(offlineText(track.ref));
  }
  try {
    await links.ensure(ref.deviceId);
  } catch (err) {
    const code = err instanceof LinkError ? err.code : 'unreachable';
    logRemote(`remote song ${remoteLogLabel(track.ref)} failed: ${code} (no link after ${Date.now() - opening} ms)`);
    if (code === 'offline') throw new DeviceOfflineError(offlineText(track.ref));
    if (code === 'not_sharing') throw new PlaybackError(`${remoteDeviceName(track.ref)} is not sharing its music right now`, 'failed');
    throw new PlaybackError(unreachableText(track.ref), 'failed');
  }
  // from now on the next song's link is opened ahead (followPlayer), whichever way this song is read
  void watchPlayer();
  if (desktopBridgeAvailable()) return desktopRemoteUrl(ref.deviceId, ref.songId);
  if (androidBridgeAvailable()) return androidRemoteUrl(ref.deviceId, ref.songId);
  if (await swBridgeReady()) return swRemoteUrl(ref.deviceId, ref.songId);
  await watchPlayer();
  try {
    return await remoteSongBlobUrl(track.ref);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'offline') throw new DeviceOfflineError(offlineText(track.ref));
    if (code === 'aborted') throw new PlaybackError(`"${track.title}" stopped loading`, 'failed');
    if (code === 'too_big')
      throw new PlaybackError(
        `"${track.title}" is too big to play in this browser (over ${Math.round(BLOB_MAX_BYTES / (1024 * 1024))} MB). The Host-Caster app plays it, or open Host-Caster at its https address.`,
        'failed',
      );
    throw new PlaybackError(
      code === 'not_found' ? `"${track.title}" is not on ${remoteDeviceName(track.ref)} any more` : remoteProblemText(track.ref, typeof code === 'string' ? code : undefined),
      'failed',
    );
  }
}

/** remote songs the decks hold: [the current one, the one before it (still fading out)] */
let deckRefs: (string | undefined)[] = [];
let watching: Promise<void> | undefined;
/** the song and next song whose link was opened ahead last (once per song change, not on every player state) */
let warmedFor: string | undefined;
/** ... and whose first bytes were fetched ahead last */
let fetchedFor: string | undefined;

/**
 * Follows the player: a whole-song download for a song the player moved away from stops (only the current song and
 * the one after it may load), the songs loaded in a deck are never revoked to make room, and the next song's link
 * opens ahead.
 */
function watchPlayer(): Promise<void> {
  watching ??= import('../player')
    .then(({ player }) => {
      setBlobPins(deckSongs);
      player.on('state', followPlayer);
      followPlayer(player.state);
    })
    .catch(() => undefined);
  return watching;
}

/** @internal the remote songs the decks hold (tests) */
export const deckSongs = (): string[] => deckRefs.filter((r): r is string => Boolean(r));

/** @internal exported for the tests */
export function followPlayer(s: Pick<PlayerState, 'track' | 'queue' | 'index'> & Partial<Pick<PlayerState, 'status'>>): void {
  const cur = s.track?.source === 'remote' ? s.track.ref : undefined;
  if (cur !== deckRefs[0]) deckRefs = [cur, deckRefs[0]];
  const next = s.queue[s.index + 1];
  const nextRef = next?.source === 'remote' ? next.ref : undefined;
  const wanted = new Set([cur, nextRef]);
  abortRemoteBlobs((ref) => wanted.has(ref));
  // the first bytes fetched ahead: only the current and the next song's are kept (the queue changed: the rest go)
  keepAhead(wanted);
  warmNext(s.track?.id, nextRef, s.status === 'playing');
}

/**
 * The next song is on another device: its link opens (or an old one is checked) in the background, so it is ready
 * when that song starts; once the current song plays (its own start is not slowed down), the next song's first bytes
 * are fetched too. Failures do not matter here (the song says so itself).
 */
function warmNext(current: string | undefined, nextRef: string | undefined, playing: boolean): void {
  const key = nextRef ? `${current ?? ''}|${nextRef}` : undefined;
  const deviceId = nextRef ? parseRemoteRef(nextRef)?.deviceId : undefined;
  const cur = currentLinks();
  const other = Boolean(deviceId && cur && deviceId !== cur.ctx.hub.me);
  if (key !== warmedFor) {
    warmedFor = key;
    if (other) cur!.links.ensure(deviceId!).catch(() => undefined);
  }
  if (!playing || !other || key === fetchedFor) return;
  fetchedFor = key;
  const links = cur!.links;
  links.ensure(deviceId!).then(
    () => prefetchRemote(nextRef!, () => links),
    () => undefined,
  );
}

/** Every link, for the debug hooks and the e2e (transport direct|relay, bytes, active requests). */
export function linkStats(): LinkInfo[] {
  return currentLinks()?.links.stats() ?? [];
}

/** Debug: every new link goes through the server relay (true) or tries direct first again (false). */
export function forceRelay(on: boolean): void {
  currentLinks()?.links.forceRelay(on);
}

// e2e hooks (debug builds only): window.__hostcaster.devices.{linkStats, forceRelay, activeStreams}
if (typeof window !== 'undefined' && import.meta.env.VITE_HOSTCASTER_DEBUG === '1') {
  const w = window as unknown as { __hostcaster?: Record<string, unknown> };
  const g = (w.__hostcaster ??= {});
  g.devices = Object.assign((g.devices as object | undefined) ?? {}, {
    linkStats,
    forceRelay,
    activeStreams,
    relayForced: () => currentLinks()?.links.relayForced ?? false,
  });
}
