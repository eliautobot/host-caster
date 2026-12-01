// Your devices: catalogs. Publishing: this device's playable songs (device songs of this platform, local files with
// their blob) sealed with K(catalog), uploaded 5 s after the library changes and only when the content changed
// (kv devices:published). Pulling: the other sharing devices' catalogs, opened and turned into `remote` tracks
// (kv devices:pulled:<id>), covers fetched over the link afterwards (C2's art fetcher). A song's id is its track's
// shareId when the row has one (stored when its file moved or was renamed, or when another row already held the id of
// its place), else the id of where its file is. Likes and plays of remote songs that leave are kept in kv remote:meta
// and come back with the song. Contract:
// .work/device-share.md, "App core > C1".
import { ApiError } from '../api/client';
import { db as appDb } from '../db/db';
import type { HostCasterDB } from '../db/schema';
import { refPlatform } from '../library/device/plan';
import { hash53 } from '../library/text';
import type { Track } from '../types';
import type { DevicesClient } from './api';
import { openCatalog, sealCatalog, type KeyRing } from './crypto';
import { kvRead, kvWrite } from './identity';
import { catalogSongId, diffCatalog, freshSongId, keepMeta, parseRemoteRef, REMOTE_META_KEY, remoteArtId, remoteTrackId, type RemoteMeta } from './remoteTracks';
import { REMOTE_ART_PREFIX, type AccountDevice, type Catalog, type CatalogSong } from './types';

export const PUBLISHED_KEY = 'devices:published';
export const PULLED_PREFIX = 'devices:pulled:';
export const PUBLISH_DELAY_MS = 5000;
/** a long import publishes at least this often */
const PUBLISH_MAX_WAIT_MS = 60_000;
const BATCH = 500;
const MAX_SONGS = 50_000;
const ART_AT_ONCE = 3;

interface Published {
  userId: string;
  deviceId: string;
  keyId: string;
  rev: number;
  hash: string;
  count: number;
}

export interface Pulled {
  keyId: string;
  rev: number;
  at: number;
  count: number;
  /** cover key -> songs that still need it */
  missingArt?: Record<string, string[]>;
}

export interface CatalogContext {
  userId: string;
  /** this device (approved) */
  me: AccountDevice;
  ring: KeyRing;
  devices: AccountDevice[];
  /** sharing is on and this device can share */
  serving: boolean;
}

/**
 * Fetches one cover from a device over the link (C2's fetchArt). Return the image (stored here as rart-<art>), or
 * store it yourself under that id and return true. Undefined/false: not now (tried again on the next pull).
 */
export type ArtFetcher = (deviceId: string, art: string) => Promise<Blob | boolean | undefined>;

export interface CatalogDeps {
  client: Pick<DevicesClient, 'putCatalog' | 'deleteCatalog' | 'getCatalog' | 'list'>;
  /** undefined: not ready (no key or not approved) */
  context(): CatalogContext | undefined;
  /** which `device` songs play here ('desktop', 'android', 'web'; undefined: none) */
  songPlatform(): string | undefined;
  isOnline(deviceId: string): boolean;
  /** songs in this device's published catalog */
  onShared(count: number): void;
  now?(): number;
  /** the app's database by default (tests run two devices in one process) */
  db?: HostCasterDB;
  /** publish this long after the library changes (PUBLISH_DELAY_MS) */
  publishDelayMs?: number;
}

const isServed = (t: Pick<Track, 'source'>) => t.source === 'device' || t.source === 'local';
/** fields that change nothing in a catalog */
const LOCAL_ONLY = new Set(['playCount', 'lastPlayedAt', 'liked', 'updatedAt', 'shareId']);

async function inBatches<T>(items: readonly T[], fn: (batch: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH) await fn(items.slice(i, i + BATCH));
}

async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class CatalogSync {
  private index?: Map<string, string>;
  private arts = new Set<string>();
  /** the last list built (cleared when this device's songs change) */
  private songs?: CatalogSong[];
  private changes = 0;
  private building?: Promise<CatalogSong[]>;
  private timer?: ReturnType<typeof setTimeout>;
  private firstChangeAt = 0;
  private publishing: Promise<void> = Promise.resolve();
  private pulling?: Promise<void>;
  private pullAgain = false;
  private gen = 0;
  /** bumped when a device's songs leave: a cover fetch for it that was under way must not store anything after that */
  private leftAt = new Map<string, number>();
  private unwatch?: () => void;
  private artFetcher?: ArtFetcher;
  /** kv remote:meta is read and written one change at a time */
  private metaLock: Promise<unknown> = Promise.resolve();
  /** last pull problem per device (shown nowhere yet; kept for debugging) */
  readonly errors = new Map<string, string>();
  private db: HostCasterDB;

  constructor(private deps: CatalogDeps) {
    this.db = deps.db ?? appDb;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Watches the library (publishes 5 s after a change of this device's songs). */
  start(): void {
    if (this.unwatch) return;
    const changed = () => this.onLibraryChange();
    const created = (_key: unknown, obj: Track) => {
      if (isServed(obj)) changed();
    };
    const updated = (mods: object, _key: unknown, obj: Track) => {
      const m = mods as Partial<Track>;
      if ((isServed(obj) || (m.source !== undefined && isServed(m as Pick<Track, 'source'>))) && Object.keys(m).some((k) => !LOCAL_ONLY.has(k))) changed();
    };
    this.db.tracks.hook('creating', created);
    this.db.tracks.hook('updating', updated);
    this.db.tracks.hook('deleting', created);
    this.unwatch = () => {
      this.db.tracks.hook('creating').unsubscribe(created);
      this.db.tracks.hook('updating').unsubscribe(updated);
      this.db.tracks.hook('deleting').unsubscribe(created);
    };
  }

  /** Stops watching and drops what is in memory; anything running stops writing. */
  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.firstChangeAt = 0;
    this.gen++;
    this.index = undefined;
    this.songs = undefined;
    this.arts.clear();
  }

  setArtFetcher(fn: ArtFetcher | undefined): void {
    this.artFetcher = fn;
  }

  private onLibraryChange(): void {
    // the list (and the index of songs this device serves) is rebuilt on its next use
    this.index = undefined;
    this.songs = undefined;
    this.changes++;
    this.schedulePublish();
  }

  /** Publishes in 5 s (later changes push it back, at most 60 s after the first one). */
  schedulePublish(delay = this.deps.publishDelayMs ?? PUBLISH_DELAY_MS): void {
    const now = this.now();
    if (!this.firstChangeAt) this.firstChangeAt = now;
    const wait = Math.max(0, Math.min(delay, this.firstChangeAt + PUBLISH_MAX_WAIT_MS - now));
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.firstChangeAt = 0;
      void this.publish().catch((err: unknown) => console.warn('[hostcaster] devices: publish failed', message(err)));
    }, wait);
  }

  // ---- this device's songs --------------------------------------------------------------------------------------------

  /** The songs this device serves, sorted by id (also refreshes the index localSong/localArt use). */
  buildSongs(): Promise<CatalogSong[]> {
    if (this.songs && this.index) return Promise.resolve(this.songs);
    this.building ??= this.readSongs().finally(() => (this.building = undefined));
    return this.building;
  }

  private async readSongs(): Promise<CatalogSong[]> {
    const changes = this.changes;
    const platform = this.deps.songPlatform();
    // two plain index reads (anyOf walks a cursor key by key: slow on big libraries)
    const [deviceSongs, localSongs, blobIds] = await Promise.all([
      this.db.tracks.where('source').equals('device').toArray(),
      this.db.tracks.where('source').equals('local').toArray(),
      this.db.blobs.toCollection().primaryKeys() as Promise<string[]>,
    ]);
    const tracks = [...deviceSongs, ...localSongs];
    const blobs = new Set(blobIds);
    const index = new Map<string, string>();
    const arts = new Set<string>();
    const songs: CatalogSong[] = [];
    // share ids rows keep (a moved file keeps the id of its old place); a row without one is published under the id of
    // where its file is, or (another row keeps that id) under a new one it stores. Only those few rows are written: an
    // update of every row would make the first publish of a big library slow.
    const taken = new Set(tracks.map((t) => t.shareId).filter((s): s is string => Boolean(s)));
    const given: { key: string; changes: Partial<Track> }[] = [];
    const files = new Set<string>();
    // newest first, so a library over the limit shares its newest songs
    tracks.sort((a, b) => b.addedAt - a.addedAt);
    for (const t of tracks) {
      if (t.source === 'device' ? !platform || refPlatform(t.ref) !== platform : !blobs.has(t.ref)) continue;
      // two rows of one file: shared once
      const file = `${t.source}:${t.ref}`;
      if (files.has(file)) continue;
      if (songs.length >= MAX_SONGS) break;
      files.add(file);
      let id = catalogSongId(t);
      if (index.has(id) || (!t.shareId && taken.has(id))) {
        id = freshSongId(t, taken);
        t.shareId = id;
        given.push({ key: t.id, changes: { shareId: id } });
      }
      taken.add(id);
      index.set(id, t.id);
      const song: CatalogSong = {
        id,
        t: t.title,
        a: t.artist,
        al: t.album,
        ms: Math.max(0, Math.round(t.durationMs || 0)),
        s: t.file?.size ?? 0,
        m: t.file?.mime ?? '',
        f: t.file?.name ?? '',
        add: t.addedAt,
      };
      if (t.albumArtist) song.aa = t.albumArtist;
      if (t.year) song.y = t.year;
      if (t.genre) song.g = t.genre;
      if (t.trackNo) song.n = t.trackNo;
      if (t.discNo) song.d = t.discNo;
      if (t.artworkId && blobs.has(t.artworkId)) {
        song.art = t.artworkId;
        arts.add(t.artworkId);
      }
      songs.push(song);
    }
    // local files imported without file details: size and type from the stored blob
    const bare = songs.filter((s) => !s.m || !s.s);
    const byId = bare.length ? new Map(tracks.map((t) => [t.id, t])) : undefined;
    for (const s of bare) {
      const t = byId?.get(index.get(s.id) ?? '');
      if (t?.source !== 'local') continue;
      const b = await this.db.blobs.get(t.ref);
      if (!b) continue;
      s.s ||= b.size;
      s.m ||= b.mime;
      s.f ||= t.title;
    }
    songs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // the new ids given now stay with their rows (shareId changes publish nothing)
    await inBatches(given, (batch) => this.db.tracks.bulkUpdate(batch));
    this.index = index;
    this.arts = arts;
    // only kept while the library is watched (a change clears it), and not when it changed while reading
    this.songs = this.unwatch && changes === this.changes ? songs : undefined;
    return songs;
  }

  /** A song of this device's published catalog (C2 serves only these). */
  async localSong(songId: string): Promise<Track | undefined> {
    const ctx = this.deps.context();
    if (!ctx?.serving) return undefined;
    if (!this.index) await this.buildSongs();
    const trackId = this.index?.get(songId);
    if (!trackId) return undefined;
    const t = await this.db.tracks.get(trackId);
    return t && isServed(t) && catalogSongId(t) === songId ? t : undefined;
  }

  /** A cover of a song in this device's published catalog (C2 makes the thumbnail). */
  async localArt(art: string): Promise<Blob | undefined> {
    const ctx = this.deps.context();
    if (!ctx?.serving) return undefined;
    if (!this.index) await this.buildSongs();
    if (!this.arts.has(art)) return undefined;
    return (await this.db.blobs.get(art))?.blob;
  }

  // ---- publishing -------------------------------------------------------------------------------------------------------

  /** Publishes now when sharing and the content changed; sharing off removes the published catalog. */
  publish(): Promise<void> {
    const run = this.publishing.then(() => this.publishOnce());
    this.publishing = run.catch(() => undefined);
    return run;
  }

  private async publishOnce(): Promise<void> {
    const ctx = this.deps.context();
    if (!ctx) return;
    if (!ctx.serving) return this.unpublishOnce(ctx);
    const gen = this.gen;
    const songs = await this.buildSongs();
    if (gen !== this.gen) return;
    const hash = hash53(JSON.stringify([ctx.me.id, ctx.ring.keyId, songs]));
    const last = (await kvRead<Published>(this.db, PUBLISHED_KEY));
    const mine = last && last.userId === ctx.userId && last.deviceId === ctx.me.id ? last : undefined;
    let serverRev = ctx.me.catalog?.rev;
    if (mine && mine.keyId === ctx.ring.keyId && mine.hash === hash && serverRev === mine.rev) {
      this.deps.onShared(songs.length);
      return;
    }
    let rev = Math.max((mine?.rev ?? 0) + 1, (serverRev ?? 0) + 1, this.now());
    for (let attempt = 0; ; attempt++) {
      const catalog: Catalog = { v: 1, device: ctx.me.id, at: this.now(), songs };
      const sealed = await sealCatalog(ctx.ring.catalog, ctx.me.id, rev, catalog);
      if (gen !== this.gen) return;
      try {
        await this.deps.client.putCatalog({ rev, count: songs.length, sealed });
        break;
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409 && err.code === 'stale_rev') || attempt >= 2) throw err;
        // another copy of this device published a newer rev: read it and go past it
        const list = await this.deps.client.list().catch(() => undefined);
        serverRev = list?.devices.find((d) => d.id === ctx.me.id)?.catalog?.rev ?? rev;
        rev = Math.max(serverRev + 1, rev + 1, this.now());
      }
    }
    if (gen !== this.gen) return;
    await kvWrite<Published>(this.db, PUBLISHED_KEY, { userId: ctx.userId, deviceId: ctx.me.id, keyId: ctx.ring.keyId, rev, hash, count: songs.length });
    this.deps.onShared(songs.length);
  }

  /** Sharing off: the server forgets this device's catalog. */
  unpublish(): Promise<void> {
    const run = this.publishing.then(() => this.unpublishOnce(this.deps.context()));
    this.publishing = run.catch(() => undefined);
    return run;
  }

  private async unpublishOnce(ctx: CatalogContext | undefined): Promise<void> {
    const last = (await kvRead<Published>(this.db, PUBLISHED_KEY));
    if (last || ctx?.me.catalog) {
      try {
        await this.deps.client.deleteCatalog();
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
    }
    await this.db.kv.delete(PUBLISHED_KEY);
    this.deps.onShared(0);
  }

  /** Forgets what was published (Start over, this device removed): nothing is sent. */
  async forgetPublished(): Promise<void> {
    await this.db.kv.delete(PUBLISHED_KEY);
    this.deps.onShared(0);
  }

  // ---- pulling ------------------------------------------------------------------------------------------------------------

  /** Pulls every sharing device's newer catalog; removes the songs of devices that left or stopped sharing. */
  pullAll(): Promise<void> {
    if (this.pulling) {
      this.pullAgain = true;
      return this.pulling;
    }
    this.pulling = (async () => {
      do {
        this.pullAgain = false;
        await this.pullOnce();
      } while (this.pullAgain);
    })().finally(() => (this.pulling = undefined));
    return this.pulling;
  }

  private async pullOnce(): Promise<void> {
    const ctx = this.deps.context();
    if (!ctx) return;
    const gen = this.gen;
    const sharing = ctx.devices.filter((d) => d.id !== ctx.me.id && d.status === 'approved' && d.serves && d.catalog && d.catalog.count >= 0);
    const keep = new Set(sharing.map((d) => d.id));
    for (const id of await this.remoteDeviceIds()) {
      if (gen !== this.gen) return;
      if (!keep.has(id)) await this.removeDevice(id);
    }
    for (const key of (await this.db.kv.where(':id').startsWith(PULLED_PREFIX).primaryKeys()) as string[]) {
      if (!keep.has(key.slice(PULLED_PREFIX.length))) await this.db.kv.delete(key);
    }
    for (const d of sharing) {
      if (gen !== this.gen) return;
      try {
        await this.pullDevice(ctx, d, gen);
        this.errors.delete(d.id);
      } catch (err) {
        this.errors.set(d.id, message(err));
        console.warn(`[hostcaster] devices: could not read the songs of ${d.name}`, message(err));
      }
    }
  }

  private async pullDevice(ctx: CatalogContext, d: AccountDevice, gen: number): Promise<void> {
    const key = PULLED_PREFIX + d.id;
    const pulled = (await kvRead<Pulled>(this.db, key));
    if (pulled && pulled.keyId === ctx.ring.keyId && pulled.rev >= (d.catalog?.rev ?? 0)) {
      if (pulled.missingArt && Object.keys(pulled.missingArt).length) await this.fillArt(d.id, pulled, gen);
      return;
    }
    let res: Awaited<ReturnType<DevicesClient['getCatalog']>>;
    try {
      res = await this.deps.client.getCatalog(d.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        await this.removeDevice(d.id);
        return;
      }
      throw err;
    }
    // the server cannot roll a song list back (crypto F3): never older than the one pulled with this key; older than
    // the rev the list names = not there yet (the next pull tries again)
    if (pulled && pulled.keyId === ctx.ring.keyId && res.rev < pulled.rev) {
      console.warn('[hostcaster] devices: refused an older song list of', d.name);
      return;
    }
    if (d.catalog && res.rev < d.catalog.rev) return;
    const catalog = await openCatalog(ctx.ring.catalog, d.id, res.rev, res.sealed);
    if (gen !== this.gen) return;
    const existing = await this.tracksOf(d.id);
    const have = await this.storedArt();
    const kept = (await kvRead<Record<string, RemoteMeta>>(this.db, REMOTE_META_KEY)) ?? {};
    const diff = diffCatalog(existing, d.id, catalog, this.now(), have, kept);
    const removing = new Set(diff.remove);
    const leaving = existing.filter((t) => removing.has(t.id));
    const gone = leaving.filter((t) => t.artworkId).map((t) => t.artworkId!);
    if (gen !== this.gen) return;
    // what this device added to the songs that leave is kept (they may come back)
    if (leaving.length) await this.keepMetaOf(leaving);
    await inBatches(diff.remove, async (ids) => {
      if (gen === this.gen) await this.db.tracks.bulkDelete(ids);
    });
    await inBatches(diff.put, async (rows) => {
      if (gen === this.gen) await this.db.tracks.bulkPut(rows);
    });
    if (gen !== this.gen) return;
    if (diff.restored.length) await this.forgetMeta(diff.restored);
    if (gone.length) await this.dropUnusedArt(gone);
    const next: Pulled = { keyId: ctx.ring.keyId, rev: res.rev, at: this.now(), count: catalog.songs.length, missingArt: diff.missingArt };
    await kvWrite(this.db, key, next);
    await this.fillArt(d.id, next, gen);
  }

  /** Covers still missing for a device that is online now (after a pull, or when it comes online). */
  async retryArt(deviceId: string): Promise<void> {
    const pulled = (await kvRead<Pulled>(this.db, PULLED_PREFIX + deviceId));
    if (pulled?.missingArt && Object.keys(pulled.missingArt).length) await this.fillArt(deviceId, pulled, this.gen);
  }

  private async fillArt(deviceId: string, pulled: Pulled, gen: number): Promise<void> {
    const fetcher = this.artFetcher;
    if (!fetcher || !this.deps.isOnline(deviceId) || !pulled.missingArt) return;
    const missing = { ...pulled.missingArt };
    const entries = Object.entries(missing);
    if (!entries.length) return;
    const now = this.now();
    const left = this.leftAt.get(deviceId) ?? 0;
    const gone = () => gen !== this.gen || (this.leftAt.get(deviceId) ?? 0) !== left;
    await pool(entries, ART_AT_ONCE, async ([art, songIds]) => {
      if (gone() || !this.deps.isOnline(deviceId)) return;
      const id = remoteArtId(art);
      let have = (await this.db.blobs.where(':id').equals(id).count()) > 0;
      if (!have) {
        const got = await fetcher(deviceId, art).catch(() => undefined);
        if (gone()) return;
        if (got instanceof Blob && got.size > 0) {
          await this.db.blobs.put({ id, blob: got, mime: got.type || 'image/jpeg', size: got.size, createdAt: now, updatedAt: now });
          have = true;
          // the device's songs left while the cover was stored: no song points at it, it goes again
          if (gone()) return void (await this.dropUnusedArt([id]));
        } else if (got === true) have = (await this.db.blobs.where(':id').equals(id).count()) > 0;
      }
      if (!have || gone()) return;
      await this.db.tracks.bulkUpdate(songIds.map((s) => ({ key: remoteTrackId(deviceId, s), changes: { artworkId: id } })));
      delete missing[art];
    });
    if (gen !== this.gen) return;
    const cur = (await kvRead<Pulled>(this.db, PULLED_PREFIX + deviceId));
    if (cur && cur.rev === pulled.rev && cur.keyId === pulled.keyId) await kvWrite(this.db, PULLED_PREFIX + deviceId, { ...cur, missingArt: missing });
  }

  // ---- remote tracks ------------------------------------------------------------------------------------------------------

  private remoteRange(deviceId?: string) {
    return deviceId
      ? this.db.tracks.where('[source+ref]').between(['remote', `${deviceId}/`], ['remote', `${deviceId}/\uffff`])
      : this.db.tracks.where('[source+ref]').between(['remote', ''], ['remote', '\uffff']);
  }

  /** covers of remote songs stored here (rart-...) */
  private async storedArt(): Promise<Set<string>> {
    return new Set((await this.db.blobs.where(':id').startsWith(REMOTE_ART_PREFIX).primaryKeys()) as string[]);
  }

  /** this device's copies of another device's songs */
  tracksOf(deviceId: string): Promise<Track[]> {
    return this.remoteRange(deviceId).toArray();
  }

  /** devices whose songs are in the library here */
  async remoteDeviceIds(): Promise<string[]> {
    const keys = (await this.remoteRange().keys()) as unknown as [string, string][];
    const ids = new Set<string>();
    for (const k of keys) {
      const p = parseRemoteRef(k[1]);
      if (p) ids.add(p.deviceId);
    }
    return [...ids];
  }

  /**
   * A device's songs leave the library here (it left, stopped sharing, or its catalog is gone). Likes and plays this
   * device gave them are kept (kv remote:meta) and come back when the songs do.
   */
  async removeDevice(deviceId: string): Promise<void> {
    this.leftAt.set(deviceId, (this.leftAt.get(deviceId) ?? 0) + 1);
    const tracks = await this.tracksOf(deviceId);
    await this.keepMetaOf(tracks);
    await inBatches(
      tracks.map((t) => t.id),
      (ids) => this.db.tracks.bulkDelete(ids),
    );
    const arts = tracks.map((t) => t.artworkId).filter((a): a is string => Boolean(a));
    if (arts.length) await this.dropUnusedArt(arts);
    await this.db.kv.delete(PULLED_PREFIX + deviceId);
  }

  /**
   * Every remote song leaves (no key here any more, Start over, this device removed). Likes and plays are kept like in
   * removeDevice (kv remote:meta is account data: it goes with the account's data at sign-out).
   */
  async removeAllRemote(): Promise<void> {
    this.gen++;
    await this.keepMetaOf(await this.remoteRange().filter((t) => Boolean(t.liked || t.playCount > 0 || t.lastPlayedAt)).toArray());
    const ids = (await this.remoteRange().primaryKeys()) as string[];
    await inBatches(ids, (batch) => this.db.tracks.bulkDelete(batch));
    await this.db.blobs.where(':id').startsWith(REMOTE_ART_PREFIX).delete();
    await this.db.kv.where(':id').startsWith(PULLED_PREFIX).delete();
  }

  // ---- what this device added to remote songs (kv remote:meta) ---------------------------------------------------------

  private updateMeta(fn: (meta: Record<string, RemoteMeta>) => Record<string, RemoteMeta> | undefined): Promise<void> {
    const run = this.metaLock.then(async () => {
      const meta = (await kvRead<Record<string, RemoteMeta>>(this.db, REMOTE_META_KEY)) ?? {};
      const next = fn(meta);
      if (next) await kvWrite(this.db, REMOTE_META_KEY, next);
    });
    this.metaLock = run.catch(() => undefined);
    return run;
  }

  /** keeps likes, play counts, last played and added at of remote songs that leave */
  private keepMetaOf(leaving: readonly Track[]): Promise<void> {
    if (!leaving.some((t) => t.liked || t.playCount > 0 || t.lastPlayedAt)) return Promise.resolve();
    const now = this.now();
    return this.updateMeta((meta) => keepMeta(meta, leaving, now));
  }

  /** songs that came back took their kept values */
  private forgetMeta(ids: readonly string[]): Promise<void> {
    return this.updateMeta((meta) => {
      let changed = false;
      for (const id of ids) if (id in meta) changed = delete meta[id];
      return changed ? meta : undefined;
    });
  }

  /** covers of remote songs that no remote song uses any more */
  private async dropUnusedArt(candidates: string[]): Promise<void> {
    const ours = [...new Set(candidates.filter((a) => a.startsWith(REMOTE_ART_PREFIX)))];
    if (!ours.length) return;
    const used = new Set<string>();
    await this.db.tracks
      .where('source')
      .equals('remote')
      .each((t) => {
        if (t.artworkId) used.add(t.artworkId);
      });
    const drop = ours.filter((a) => !used.has(a));
    if (drop.length) await this.db.blobs.bulkDelete(drop);
  }
}
