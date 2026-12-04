// Find music on this device (opt-in): look, show what was found per folder, add the songs as references to the files
// where they are, and (switch "Keep my music up to date") look again when the app opens or comes back: new songs are
// added, deleted ones removed, moved or renamed ones keep their row (id, likes, plays, share id), nothing else is
// touched. Device songs never sync to other devices.
import { db, getBlob, kvGet, kvSet, putBlob, saveTracks } from '../../db';
import { desktop } from '../../native/desktop';
import { defaultSongId, freshSongId } from '../../devices/remoteTracks';
import { onForeground } from '../../native/links';
import { isServingSongs, servingQuietMs, whenNotServing } from '../../devices/serving';
import type { Draft, Track } from '../../types';
import { createEmitter } from '../../util/emitter';
import { AddingTracker, type AddingActivity } from '../activity';
import { DuplicateIndex, hereTracks } from '../dedupe';
import { hash53, titleFromFileName } from '../text';
import { deleteTracks } from '../tracks';
import { notMusic } from './filters';
import {
  dropStaleSkips,
  fileSig,
  inGap,
  isDuplicateSong,
  LENGTH_VERSION,
  movedFrom,
  planDeviceSync,
  refPlatform,
  rememberSong,
  rootReportLine,
  rootReports,
  SKIP_VERSION,
  type DevicePlan,
  type SkippedFile,
} from './plan';
import { devicePlatform, scannerFor } from './scanners';
import {
  DEFAULT_DEVICE_SETTINGS,
  type DeviceAccess,
  type DeviceMusicSettings,
  type DevicePlatform,
  type DeviceRoot,
  type DeviceScanner,
  type DeviceSong,
  type RootReport,
  type ScanGaps,
  type UnsupportedFiles,
} from './types';

export * from './types';
export { devicePlatform, webFoldersSupported } from './scanners';
export { inGap, movedFrom, planDeviceSync, refPlatform, type DevicePlan } from './plan';
export { notMusic, musicOnly, MIN_SONG_MS } from './filters';

const SETTINGS_KEY = 'devicemusic:settings';
const SKIPPED_KEY = 'devicemusic:skipped';
/**
 * after the app comes back, look again at most this often (each look lists every file; on a network drive with
 * thousands of songs that is minutes of work, so not on every return to the window)
 */
const RESCAN_GAP_MS = 20 * 60_000;
/**
 * The automatic look waits while this device sends songs to another of the person's devices (Your devices) and this
 * long after the last one: both read the same disk or network drive, and the other device's next song should not wait
 * behind thousands of file checks. It waits at most SERVING_WAIT_MAX_MS.
 */
const SERVING_QUIET_MS = 30_000;
const SERVING_WAIT_MAX_MS = 30 * 60_000;
const BATCH = 50;
/**
 * files whose tags are read at the same time (each one waits on the disk or the network, not on this device): on a
 * network folder 16 at once added songs twice as fast as 6 (the desktop app reads files with as many workers)
 */
const TAGS_AT_ONCE = 16;
/** the progress shown at most this often (a re-render per song slowed adding thousands) */
const PROGRESS_EVERY_MS = 150;
/** an automatic look never takes out more than this many songs (or this share of them) without asking */
const AUTO_REMOVE_MAX = 25;
const AUTO_REMOVE_SHARE = 0.1;

export interface DeviceMusicState {
  /** undefined: this app cannot find device music (the option stays hidden) */
  platform?: DevicePlatform;
  settings: DeviceMusicSettings;
  access: DeviceAccess;
  phase: 'idle' | 'scanning' | 'adding' | 'error';
  /** the last look, for the sheet */
  plan?: DevicePlan;
  /** adding: songs done / to do */
  progress?: { done: number; total: number };
  /** the last change to the library; `stopped`: the person pressed Stop, `left` songs were not added yet */
  result?: { added: number; removed: number; updated: number; skipped: number; stopped?: boolean; left?: number };
  /** adding: each song as it is read and what became of it, the totals (core/library/activity) */
  activity?: AddingActivity;
  error?: string;
  /** desktop/web: the folders picked */
  roots: DeviceRoot[];
  /** desktop: the system Music folder, when none is picked yet */
  suggested?: string;
  /** what the last look could not read right now (their songs stay) */
  gaps?: ScanGaps;
  /** desktop: per picked folder (DeviceRoot.id), what it holds and what became of it */
  rootReports?: Record<string, RootReport>;
  /** an automatic look found many songs gone and took none out: they go only when the person says so */
  held?: { count: number };
  /** the results shown are from the last look; a fresh one is running */
  checking?: boolean;
}

/** one line in the desktop app's log (what a look changed): the answer to "where did my songs go" */
function logLine(level: 'info' | 'warn', message: string): void {
  try {
    desktop?.log?.(level, message);
  } catch {
    // an older desktop app: no log from the page
  }
}

/** `fn` on every item, `limit` at a time, the results in order as they are ready */
async function* ahead<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>, stopped: () => boolean = () => false): AsyncGenerator<[T, R]> {
  const running: Promise<[T, R]>[] = [];
  let i = 0;
  const start = () => {
    const item = items[i++]!;
    running.push(fn(item).then((r) => [item, r] as [T, R]));
  };
  while (i < items.length && running.length < limit && !stopped()) start();
  while (running.length) {
    const done = await running.shift()!;
    // after Stop nothing new starts (the ones already being read come in)
    if (i < items.length && !stopped()) start();
    yield done;
  }
}

class DeviceMusic {
  private emitter = createEmitter<{ change: DeviceMusicState }>();
  private _state: DeviceMusicState = { settings: DEFAULT_DEVICE_SETTINGS, access: 'unsupported', phase: 'idle', roots: [] };
  private scanned: DeviceSong[] = [];
  private gaps: ScanGaps = { unreachable: [], missing: [] };
  private unsupported: UnsupportedFiles[] = [];
  /** when `scanned` was listed (0 = not this session) */
  private scannedAt = 0;
  private busy?: Promise<unknown>;
  /** Stop was pressed while adding */
  private stopAsked = false;
  private lastAuto = 0;
  private loaded?: Promise<void>;
  /** files left out after reading their tags (not offered again until they change) */
  private skipped: Record<string, SkippedFile> = {};

  get state(): DeviceMusicState {
    return this._state;
  }

  on = this.emitter.on.bind(this.emitter);

  private set(patch: Partial<DeviceMusicState>) {
    this._state = { ...this._state, ...patch };
    this.emitter.emit('change', this._state);
  }

  /** settings, access and folders (cheap: no scan) */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const platform = devicePlatform();
      const settings = { ...DEFAULT_DEVICE_SETTINGS, ...(await kvGet<DeviceMusicSettings>(SETTINGS_KEY))?.value };
      this.skipped = dropStaleSkips((await kvGet<Record<string, SkippedFile>>(SKIPPED_KEY))?.value ?? {});
      this.set({ platform, settings });
      await this.refresh();
    })();
    return this.loaded;
  }

  /** access + folders again (the person may have changed them in the system settings) */
  async refresh(): Promise<void> {
    const scanner = await scannerFor();
    if (!scanner) return this.set({ access: 'unsupported' });
    const [access, roots, suggested] = await Promise.all([
      scanner.access().catch((): DeviceAccess => 'denied'),
      scanner.roots?.().catch(() => []) ?? Promise.resolve([]),
      scanner.suggestedRoot?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    this.set({ access, roots, suggested });
  }

  async saveSettings(patch: Partial<DeviceMusicSettings>): Promise<void> {
    const settings = { ...this._state.settings, ...patch };
    this.set({ settings });
    await kvSet(SETTINGS_KEY, settings);
  }

  /** Android: the permission prompt (from a tap). Returns the new access. */
  async requestAccess(): Promise<DeviceAccess> {
    const scanner = await scannerFor();
    if (!scanner) return 'unsupported';
    const access = await scanner.requestAccess().catch((): DeviceAccess => 'denied');
    this.set({ access });
    return access;
  }

  async openSettings(): Promise<void> {
    await (await scannerFor())?.openSettings?.();
  }

  /** desktop/web: pick a folder (desktop: `path` adds the suggested one) */
  async addRoot(path?: string): Promise<DeviceRoot | undefined> {
    const scanner = await scannerFor();
    const root = await scanner?.addRoot?.(path);
    await this.refresh();
    return root;
  }

  /** desktop/web: forget a folder; its songs leave the library (the person asked: no limit) */
  async removeRoot(id: string): Promise<void> {
    const scanner = await scannerFor();
    await scanner?.removeRoot?.(id);
    await this.refresh();
    if (this._state.settings.enabled) await this.sync({ quiet: true, fresh: true, confirmed: true });
  }

  /**
   * desktop: the folder moved (another drive, a new network path): where it is now replaces it, and its songs are
   * found there with their likes, plays and playlists (the same file name and size). undefined = cancelled.
   */
  async relocateRoot(id: string): Promise<DeviceRoot | undefined> {
    const scanner = await scannerFor();
    const root = await scanner?.relocateRoot?.(id);
    await this.refresh();
    if (root && this._state.settings.enabled) await this.sync({ quiet: true, fresh: true });
    return root;
  }

  private async scanNow(scanner: DeviceScanner): Promise<void> {
    if (scanner.scanFull) {
      const r = await scanner.scanFull();
      this.scanned = r.songs;
      this.gaps = r.gaps;
      this.unsupported = r.unsupported ?? [];
    } else {
      this.scanned = await scanner.scan();
      this.gaps = { unreachable: [], missing: [] };
      this.unsupported = [];
    }
    this.scannedAt = Date.now();
  }

  /** what each picked folder holds and what became of it (the sheet, the log) */
  private reports(library: readonly Track[], platform: DevicePlatform): Record<string, RootReport> | undefined {
    const roots = this._state.roots;
    if (!roots.length) return undefined;
    return rootReports(roots, { library, scanned: this.scanned, skipped: this.skipped, gaps: this.gaps, unsupported: this.unsupported, platform });
  }

  private plan(library: Track[], platform: DevicePlatform): DevicePlan {
    return planDeviceSync(library, this.scanned, { platform, excluded: this._state.settings.excluded, skipped: this.skipped, unreachable: this.gaps.unreachable });
  }

  /**
   * Looks (no changes yet): what is there, per folder. With an earlier look this session, its results show at once
   * and a fresh look runs behind them (`checking`): opening the sheet never waits on listing every file again.
   */
  look(): Promise<DevicePlan | undefined> {
    return this.exclusive(async () => {
      const scanner = await scannerFor();
      if (!scanner) return undefined;
      const earlier = this.scannedAt > 0;
      if (earlier) {
        const library = await db.tracks.toArray();
        this.set({ phase: 'idle', plan: this.plan(library, scanner.platform), gaps: this.gaps, rootReports: this.reports(library, scanner.platform), checking: true, error: undefined });
      } else this.set({ phase: 'scanning', error: undefined });
      try {
        await this.scanNow(scanner);
        const library = await db.tracks.toArray();
        const plan = this.plan(library, scanner.platform);
        this.set({ phase: 'idle', plan, gaps: this.gaps, rootReports: this.reports(library, scanner.platform), checking: false });
        return plan;
      } catch (err) {
        this.set(earlier ? { checking: false } : { phase: 'error', error: message(err), checking: false });
        return undefined;
      }
    });
  }

  /** A folder switch: plan again from the last look (nothing is read again). */
  async setFolder(key: string, included: boolean): Promise<void> {
    const excluded = new Set(this._state.settings.excluded);
    if (included) excluded.delete(key);
    else excluded.add(key);
    await this.saveSettings({ excluded: [...excluded] });
    const platform = this._state.platform;
    if (platform && this.scanned.length) this.set({ plan: this.plan(await db.tracks.toArray(), platform) });
  }

  /**
   * Brings the library in line with the device (after a look, or a fresh one): adds, updates, removes. Turns device
   * music on. `quiet` = an automatic look (no error shown when access is gone; many songs gone are not taken out
   * without asking, see `held`). `confirmed` = the person said yes to taking songs out.
   */
  sync(opts: { quiet?: boolean; fresh?: boolean; confirmed?: boolean } = {}): Promise<DeviceMusicState['result']> {
    return this.exclusive(async () => {
      const scanner = await scannerFor();
      if (!scanner) return undefined;
      try {
        if (opts.fresh || !this.scanned.length) {
          this.set({ phase: 'scanning', error: undefined });
          await this.scanNow(scanner);
        }
        const library = await db.tracks.toArray();
        const plan = this.plan(library, scanner.platform);
        const total = plan.add.length + plan.update.length;
        // a fresh live view (and a Stop pressed from now on counts) before the sheet switches to adding
        this.stopAsked = false;
        const tracker = new AddingTracker(total);
        this.set({ phase: 'adding', plan, gaps: this.gaps, checking: false, progress: { done: 0, total }, activity: tracker.snapshot(), result: undefined, error: undefined });
        // an add the app is closed or updated in the middle of goes on at the next start (autoSync)
        await this.saveSettings({ enabled: true, pending: true });
        const result = { added: 0, removed: 0, updated: 0, skipped: 0 };
        // files that moved or were renamed: the row stays (id, likes, plays, playlists, its id on other devices)
        for (const { track, song } of plan.move) {
          await db.tracks.update(track.id, movedTrack(track, song));
          result.updated++;
        }
        // many songs gone at once on an automatic look: more likely a drive that is not right than deleted music
        const mine = library.filter((t) => t.source === 'device' && refPlatform(t.ref) === scanner.platform).length;
        const many = plan.remove.length > Math.max(AUTO_REMOVE_MAX, Math.round(mine * AUTO_REMOVE_SHARE));
        const hold = Boolean(opts.quiet && !opts.confirmed && many);
        // files that are gone leave at the end: a renamed file (desktop, web) is known only once its tags are read
        const leaving = new Map(plan.remove.map((t) => [t.id, t]));
        const index = new DuplicateIndex(hereTracks(await db.tracks.toArray()).filter((t) => !leaving.has(t.id)));
        // share ids rows keep (a file moved away from a place keeps the id that place gave it)
        const taken = new Set(library.map((t) => t.shareId).filter((x): x is string => Boolean(x)));
        const covers = new Map<string, string | undefined>();
        let drafts: Draft<Track>[] = [];
        // what the person sees: each song as it is read and what became of it, a few times a second
        let shown = 0;
        const show = (now = Date.now()) => {
          if (now - shown < PROGRESS_EVERY_MS) return;
          shown = now;
          const a = tracker.snapshot();
          this.set({ progress: { done: a.done, total }, activity: a });
        };
        const read = (x: DeviceSong) => {
          tracker.start(x.ref, x.name, x.folder);
          show();
          return this.withTags(x).catch(() => undefined);
        };
        const stopped = () => this.stopAsked;
        // tags of several files read at once (the waiting is the disk's or the network's); handled in order
        for await (const [s, song] of ahead(plan.add, TAGS_AT_ONCE, read, stopped)) {
          // tags could not be read (a file that is busy or not reachable)
          if (!song) {
            tracker.finish(s.ref, 'failed');
            result.skipped++;
            show();
            if (stopped()) break;
            continue;
          }
          // a renamed file: its tags, size and length are those of a file that is gone
          const was = s.needsTags && leaving.size ? movedFrom([...leaving.values()], song) : undefined;
          if (was) {
            leaving.delete(was.id);
            await db.tracks.update(was.id, movedTrack(was, song, await this.cover(song, covers)));
            index.add(was);
            result.updated++;
            tracker.finish(s.ref, 'updated', song);
            show();
            if (stopped()) break;
            continue;
          }
          const why = notMusic(song) ? 'short' : s.needsTags && isDuplicateSong(index, songMeta(song)) ? 'duplicate' : undefined;
          if (why) {
            this.skipped[s.ref] = { sig: fileSig(s), why, v: SKIP_VERSION };
            result.skipped++;
            tracker.finish(s.ref, why, song);
            show();
            if (stopped()) break;
            continue;
          }
          if (s.needsTags) rememberSong(index, songMeta(song));
          const draft = toDraft(song, await this.cover(song, covers));
          // a new file where a moved one was: an id of its own on the other devices
          if (taken.has(defaultSongId(draft))) taken.add((draft.shareId = freshSongId({ id: '', ...draft }, taken)));
          drafts.push(draft);
          tracker.finish(s.ref, 'added', song);
          show();
          if (drafts.length >= BATCH) {
            result.added += (await saveTracks(drafts)).length;
            drafts = [];
          }
          if (stopped()) break;
        }
        if (drafts.length) result.added += (await saveTracks(drafts)).length;
        // stopped: what was added stays; nothing is taken out and changed files wait for the next look
        const stop = stopped();
        if (stop) tracker.dropReading();
        const held = hold && !stop ? leaving.size : 0;
        if (leaving.size && !hold && !stop) {
          await deleteTracks([...leaving.keys()]);
          result.removed = leaving.size;
        }
        if (!stop) {
          const reread = (u: (typeof plan.update)[number]) => {
            tracker.start(u.song.ref, u.song.name, u.song.folder);
            show();
            return this.withTags(u.song).catch(() => undefined);
          };
          for await (const [{ track, song: was }, song] of ahead(plan.update, TAGS_AT_ONCE, reread, stopped)) {
            if (!song) {
              tracker.finish(was.ref, 'failed');
              show();
              if (stopped()) break;
              continue;
            }
            const d = toDraft(song, (await this.cover(song, covers)) ?? track.artworkId);
            await db.tracks.update(track.id, { ...d, liked: track.liked, playCount: track.playCount, addedAt: track.addedAt, updatedAt: Date.now() });
            result.updated++;
            tracker.finish(was.ref, 'updated', song);
            show();
            if (stopped()) break;
          }
        }
        const last = tracker.snapshot();
        const left = Math.max(0, total - last.done);
        const finalResult: NonNullable<DeviceMusicState['result']> = stopped() ? { ...result, stopped: true, left } : result;
        // forget skipped files that are gone (not the ones in a place that could not be read)
        const present = new Set(this.scanned.map((x) => x.ref));
        for (const ref of Object.keys(this.skipped)) if (!present.has(ref) && !inGap(ref, this.gaps.unreachable)) delete this.skipped[ref];
        await kvSet(SKIPPED_KEY, this.skipped);
        // stopped by the person: not picked up again by itself (the sheet offers to continue)
        await this.saveSettings({ enabled: true, pending: false, lastScanAt: Date.now() });
        const now = await db.tracks.toArray();
        const after = this.plan(now, scanner.platform);
        const reports = this.reports(now, scanner.platform);
        this.stopAsked = false;
        this.set({ phase: 'idle', progress: undefined, result: finalResult, plan: after, rootReports: reports, activity: last, held: held ? { count: held } : undefined });
        const kept = plan.unreachable ? `, ${plan.unreachable} kept (could not read ${this.gaps.missing.length ? this.gaps.missing.join(', ') : 'part of a folder'} right now)` : '';
        const stopNote = finalResult.stopped ? `, stopped by the person with ${left} left` : '';
        logLine('info', `music folders ${opts.quiet ? '(automatic)' : ''}: ${result.added} added, ${result.updated} updated, ${result.removed} removed, ${result.skipped} skipped${kept}${stopNote}`);
        if (held) logLine('warn', `music folders: ${held} songs were not found and were kept until the person confirms (an automatic look never removes that many)`);
        for (const r of this._state.roots) if (reports?.[r.id]) logLine(reports[r.id]!.missing || !reports[r.id]!.found ? 'warn' : 'info', rootReportLine(r.label, reports[r.id]!));
        return finalResult;
      } catch (err) {
        logLine('warn', `music folders: stopped: ${message(err)}`);
        this.stopAsked = false;
        this.set({ phase: opts.quiet ? 'idle' : 'error', progress: undefined, error: message(err) });
        return undefined;
      }
    });
  }

  /** Stop adding: the songs being read finish, nothing new starts; what was added stays (sync returns `stopped`). */
  stop(): void {
    if (this._state.phase !== 'adding' || this.stopAsked) return;
    this.stopAsked = true;
    const a = this._state.activity;
    if (a) this.set({ activity: { ...a, stopping: true } });
  }

  /** The person says the songs an automatic look did not find can go (or keeps them: `false`). */
  async settleHeld(remove: boolean): Promise<DeviceMusicState['result']> {
    this.set({ held: undefined });
    if (!remove) return undefined;
    return this.sync({ confirmed: true });
  }

  /** Turns device music off: its songs leave the library (the files stay where they are). */
  turnOff(): Promise<number> {
    return this.exclusive(async () => {
      const platform = this._state.platform;
      const mine = (await db.tracks.where('source').equals('device').toArray()).filter((t) => refPlatform(t.ref) === platform);
      await deleteTracks(mine.map((t) => t.id));
      // a fresh start next time: folder choices and skipped files are forgotten too
      await this.saveSettings({ enabled: false, excluded: [], lastScanAt: undefined, pending: false });
      this.skipped = {};
      await kvSet(SKIPPED_KEY, this.skipped);
      this.scanned = [];
      this.scannedAt = 0;
      this.gaps = { unreachable: [], missing: [] };
      this.set({ plan: undefined, result: undefined, gaps: undefined, held: undefined });
      logLine('info', `music folders: turned off, ${mine.length} songs taken out of the library`);
      return mine.length;
    });
  }

  /**
   * On start and when the app comes back: "Keep my music up to date" (at most every 20 minutes), and an add that was
   * cut short (the app closed or updated) goes on. Never asks for anything.
   */
  async autoSync(): Promise<void> {
    await this.load();
    const { settings, platform } = this._state;
    if (!platform || !settings.enabled || this.busy) return;
    const resume = Boolean(settings.pending);
    if (!settings.autoUpdate && !resume) return;
    if (!resume && Date.now() - this.lastAuto < RESCAN_GAP_MS) return;
    this.lastAuto = Date.now();
    const waited = await this.quietFromServing();
    if (waited >= 1000) logLine('info', `music folders: the automatic look waited ${Math.round(waited / 1000)} s while songs were sent to another device`);
    await this.refresh();
    if (this._state.access !== 'granted') return;
    await this.sync({ quiet: true, fresh: true });
  }

  /** the quiet time the automatic look waits for after songs were sent to another device (tests shorten it) */
  servingQuietMs = SERVING_QUIET_MS;

  /** Waits until no song is being sent to another device and none was for a little while; returns the ms it waited. */
  private async quietFromServing(): Promise<number> {
    const start = Date.now();
    const until = start + SERVING_WAIT_MAX_MS;
    for (;;) {
      const now = Date.now();
      const quiet = servingQuietMs(now);
      if (quiet >= this.servingQuietMs || now >= until) return now - start;
      if (isServingSongs()) {
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), until - now);
        await whenNotServing(stop.signal);
        clearTimeout(timer);
      } else await new Promise((r) => setTimeout(r, Math.min(this.servingQuietMs - quiet, until - now)));
    }
  }

  private async withTags(s: DeviceSong): Promise<DeviceSong & { picture?: { data: Uint8Array; mime: string } }> {
    if (!s.needsTags) return s;
    const scanner = await scannerFor();
    return scanner?.readTags ? scanner.readTags(s) : s;
  }

  /** the song's cover (desktop/web: from its tags; Android: one per album) */
  private async cover(song: DeviceSong & { picture?: { data: Uint8Array; mime: string } }, cache: Map<string, string | undefined>): Promise<string | undefined> {
    if (song.picture) {
      const id = `art-${hash53(song.picture.data)}`;
      if (!(await getBlob(id))) await putBlob(new Blob([song.picture.data as Uint8Array<ArrayBuffer>], { type: song.picture.mime }), id);
      return id;
    }
    const key = song.albumKey ? `album:${song.albumKey}` : undefined;
    if (key && cache.has(key)) return cache.get(key);
    const scanner = await scannerFor();
    const blob = await scanner?.artwork?.(song).catch(() => undefined);
    let id: string | undefined;
    if (blob) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      id = `art-${hash53(bytes)}`;
      if (!(await getBlob(id))) await putBlob(blob, id);
    }
    if (key) cache.set(key, id);
    return id;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = (this.busy ?? Promise.resolve()).then(fn, fn);
    const tail: Promise<unknown> = run.then(
      () => this.busy === tail && (this.busy = undefined),
      () => this.busy === tail && (this.busy = undefined),
    );
    this.busy = tail;
    return run;
  }
}

const songMeta = (s: DeviceSong) => ({ title: s.title ?? titleFromFileName(s.name), artist: s.artist ?? 'Unknown artist', album: s.album ?? 'Unknown album', durationMs: s.durationMs });

/**
 * The changes for a row whose file moved or was renamed: the new place and file details (tags too when they are known);
 * id, likes, plays and added at stay, and its share id is kept (the one its old place gave it when it had none yet), so
 * the other devices keep the song under the same id.
 */
export function movedTrack(track: Track, s: DeviceSong, artworkId?: string): Partial<Track> {
  const d = toDraft(s, artworkId ?? track.artworkId);
  const changes: Partial<Track> = { ref: s.ref, file: d.file, shareId: track.shareId ?? defaultSongId(track), updatedAt: Date.now() };
  if (s.title) {
    Object.assign(changes, {
      title: d.title,
      artist: d.artist,
      album: d.album,
      albumArtist: d.albumArtist,
      year: d.year,
      genre: d.genre,
      trackNo: d.trackNo,
      discNo: d.discNo,
      durationMs: d.durationMs || track.durationMs,
      artworkId: d.artworkId,
    });
  }
  return changes;
}

export function toDraft(s: DeviceSong, artworkId: string | undefined): Draft<Track> {
  return {
    title: s.title ?? titleFromFileName(s.name),
    artist: s.artist ?? 'Unknown artist',
    album: s.album ?? 'Unknown album',
    albumArtist: s.albumArtist,
    year: s.year,
    genre: s.genre,
    trackNo: s.trackNo,
    discNo: s.discNo,
    durationMs: s.durationMs,
    artworkId,
    source: 'device',
    ref: s.ref,
    playCount: 0,
    addedAt: Date.now(),
    file: { name: s.name, path: s.path, size: s.size, mime: s.mime, modifiedAt: s.modifiedAt, lengthV: LENGTH_VERSION },
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const deviceMusic = new DeviceMusic();

let started = false;
/** "Keep my music up to date": a look shortly after start and when the app comes back. */
export function startDeviceMusic(): void {
  if (started || !devicePlatform()) return;
  started = true;
  setTimeout(() => void deviceMusic.autoSync(), 4000);
  onForeground(() => void deviceMusic.autoSync());
}
