// Item sync (owner: server agent): songs, playlist lists and unplayable marks as their own records next to the sync
// doc, so a liked list of thousands of songs is not resent on every edit. A round pulls what changed since this
// device's cursor (pages of 1000), applies it, then pushes what changed here: each record is compared with the hash of
// what was last synced, so only edits go up (500 per request). Songs and marks: the newer edit wins. Playlist lists:
// pushed against the server version they were edited from; when another device got there first, both edits merge
// (its order, minus what this device removed, plus what it added). See ARCHITECTURE.md "Sync".
// Locked lists (./syncLock.ts): while this device holds the Your devices key, every record goes up sealed (data only;
// id, updatedAt and base stay in clear for the server's rules) and sealed records are opened on the way in. A device
// without the key keeps its own copy of a sealed record and never pushes over it. The first round with a key pulls
// everything again and seals what the server holds in plain (or sealed with an older key).
import { catalogSongId } from '../devices/remoteTracks';
import { db } from '../db/db';
import { kvDelete, kvGet, kvSet } from '../db/kv';
import { applyUnplayable, UNPLAYABLE_KEY, UNPLAYABLE_TTL_MS, unplayableEntries, type UnplayableEntry } from '../player/unplayable';
import type { Playlist, Track } from '../types';
import { newId } from '../util/id';
import { ApiError, request } from './client';
import {
  dataHash,
  isDeviceFile,
  isSyncedTrack,
  localMembers,
  mergeLists,
  sameList,
  trackData,
  trackFromData,
  trackKey,
  wireMembers,
  type DeviceSide,
  type SyncItem,
  type TrackData,
} from './itemMerge';
import { isSealed, openData, sealData, sealedSize, type SyncKeys } from './syncLock';

const META = 'sync:items';
const TRACKS = 'sync:items:tracks';
const MARKS = 'sync:items:unplayable';
const LISTS = 'sync:items:members';
const PENDING = 'sync:items:pending';
const LOCK = 'sync:items:lock';
const KEYS = [META, TRACKS, MARKS, LISTS, PENDING, LOCK];
const PAGE = 1000;
const PUSH_BATCH = 500;
const MAX_PAGES = 500;
/** under the server's limits (16 KB per song, 1 MB per list) */
const MAX_TRACK_BYTES = 15_000;
const MAX_LIST_BYTES = 1_000_000;
/** what the server takes once sealed (base64 of iv + ciphertext + tag) */
const SERVER_BYTES = { track: 16 * 1024, unplayable: 2 * 1024, members: 1024 * 1024 } as const;

interface ListBase {
  /** the server's updatedAt of this list (the base for the next push) */
  at: number;
  keys: string[];
}

interface State {
  userId: string;
  cursor: number;
  /** song key -> hash of this device's copy when it last matched the server */
  tracks: Record<string, string>;
  /** song key -> time of the mark last synced */
  marks: Record<string, number>;
  /** playlist id -> the server's list */
  lists: Record<string, ListBase>;
  /** lists of playlists that are not on this device yet (the doc brings them) */
  pending: Record<string, ListBase>;
  /** records the server holds sealed that this device cannot open ('<kind>\0<id>' -> updatedAt): never pushed over */
  locked: Record<string, number>;
  /** records the server holds in plain (or sealed with another key): this device, holding the key, seals them */
  reseal: Record<string, true>;
  /** the key id this device's records were sealed with (undefined: plain) */
  sealedWith?: string;
}

const lockKey = (kind: string, id: string) => `${kind}\u0000${id}`;
const utf8 = new TextEncoder();

interface PullPage {
  items: SyncItem[];
  cursor: number;
  more: boolean;
  reset?: boolean;
}

interface PushResult {
  before: number;
  cursor: number;
  stale: SyncItem[];
  refused?: { kind: string; id: string }[];
  full?: number;
  max?: number;
}

export interface ItemRound {
  pulled: number;
  pushed: number;
  /** songs the account had no room for (they stay on this device) */
  refused: number;
  max?: number;
  /** records sealed on the server that this device cannot open (it has no Your devices key) */
  locked: number;
}

const fresh = (userId: string): State => ({ userId, cursor: 0, tracks: {}, marks: {}, lists: {}, pending: {}, locked: {}, reseal: {} });

async function loadState(userId: string): Promise<State> {
  const meta = (await kvGet<{ userId: string; cursor: number; sealedWith?: string }>(META))?.value;
  if (!meta || meta.userId !== userId) return fresh(userId);
  const [tracks, marks, lists, pending] = await Promise.all([TRACKS, MARKS, LISTS, PENDING].map((k) => kvGet<Record<string, never>>(k)));
  const lock = (await kvGet<{ locked?: Record<string, number>; reseal?: Record<string, true> }>(LOCK))?.value;
  return {
    userId,
    cursor: meta.cursor,
    tracks: tracks?.value ?? {},
    marks: marks?.value ?? {},
    lists: lists?.value ?? {},
    pending: pending?.value ?? {},
    locked: lock?.locked ?? {},
    reseal: lock?.reseal ?? {},
    sealedWith: meta.sealedWith,
  };
}

async function saveState(st: State): Promise<void> {
  await kvSet(TRACKS, st.tracks);
  await kvSet(MARKS, st.marks);
  await kvSet(LISTS, st.lists);
  await kvSet(PENDING, st.pending);
  await kvSet(LOCK, { locked: st.locked, reseal: st.reseal });
  await kvSet(META, { userId: st.userId, cursor: st.cursor, ...(st.sealedWith ? { sealedWith: st.sealedWith } : {}) });
}

/** Forget what was synced (sign out, another account next). */
export async function resetItemState(): Promise<void> {
  for (const k of KEYS) await kvDelete(k);
}

// ---- this device ----------------------------------------------------------------------------------------------------

interface Index {
  byId: Map<string, Track>;
  byKey: Map<string, Track>;
  /** this device in Your devices (its files by catalog song id) */
  here?: DeviceSide;
}

async function localIndex(deviceId?: string): Promise<Index> {
  const all = await db.tracks.toArray();
  const byId = new Map(all.map((t) => [t.id, t]));
  const byKey = new Map<string, Track>();
  const idBySong = new Map<string, string>();
  for (const t of all) {
    if (deviceId && isDeviceFile(t)) idBySong.set(catalogSongId(t), t.id);
    if (!isSyncedTrack(t)) continue;
    const k = trackKey(t);
    const prev = byKey.get(k);
    if (!prev || t.addedAt < prev.addedAt) byKey.set(k, t);
  }
  return { byId, byKey, ...(deviceId ? { here: { deviceId, idBySong } } : {}) };
}

const idByKey = (idx: Index) => new Map([...idx.byKey].map(([k, t]) => [k, t.id]));

/** True while this module writes what it pulled (the change watchers ignore those writes). */
let applyingItems = false;

async function applying<T>(fn: () => Promise<T>): Promise<T> {
  applyingItems = true;
  try {
    return await fn();
  } finally {
    applyingItems = false;
  }
}

/** Puts the server's list into a playlist here, merged with this device's edits since the last sync. */
async function applyList(pl: Playlist, remote: ListBase, st: State, idx: Index): Promise<void> {
  const local = wireMembers(pl.trackIds, idx.byId, idx.here?.deviceId);
  const base = st.lists[pl.id]?.keys;
  const merged = base && sameList(local, base) ? remote.keys : mergeLists(base ?? [], local, remote.keys);
  st.lists[pl.id] = remote;
  delete st.pending[pl.id];
  const next = localMembers(merged, idByKey(idx), idx.here);
  // not an edit here: updatedAt stays (the doc carries the playlist's name and when it was edited)
  if (!sameList(next, pl.trackIds)) await db.playlists.update(pl.id, { trackIds: next });
}

/**
 * Applies records from the server (a pull page, or the server's versions of records it refused). `idx` is this
 * device's index for the whole round (read once, kept current here), so a first pull of many pages stays linear.
 */
async function applyRemote(pulled: SyncItem[], st: State, idx: Index, keys: SyncKeys | undefined): Promise<void> {
  const items = await openRemote(pulled, st, idx, keys);
  if (!items.length) return;
  await applying(async () => {
    // songs first: the lists and marks below refer to them
    const puts: Track[] = [];
    const gone: string[] = [];
    for (const it of items) {
      if (it.kind !== 'track') continue;
      const local = idx.byKey.get(it.id);
      const localHash = local ? dataHash(trackData(local)) : undefined;
      const editedHere = local !== undefined && st.tracks[it.id] !== localHash;
      if (it.deleted) {
        // deleted on another device; an edit here made after that keeps it (and sends it back up)
        if (local && (!editedHere || local.updatedAt <= it.updatedAt)) {
          gone.push(local.id);
          idx.byKey.delete(it.id);
        }
        delete st.tracks[it.id];
        continue;
      }
      const data = it.data as TrackData;
      if (local && localHash === dataHash(data)) {
        st.tracks[it.id] = localHash;
        continue;
      }
      if (local && editedHere && local.updatedAt > it.updatedAt) continue; // this device's newer edit goes up next
      const row = trackFromData(data, local, newId, it.updatedAt, (id) => !idx.byId.has(id));
      puts.push(row);
      idx.byKey.set(it.id, row);
      idx.byId.set(row.id, row);
      st.tracks[it.id] = dataHash(trackData(row));
    }
    if (puts.length) await db.tracks.bulkPut(puts);
    if (gone.length) {
      const { deleteTracks } = await import('../library/tracks');
      await deleteTracks(gone, { fromSync: true });
      for (const id of gone) idx.byId.delete(id);
    }

    // unplayable marks (only for songs that are here)
    const marks = items.filter((i) => i.kind === 'unplayable');
    if (marks.length) {
      const here = await unplayableEntries();
      const add: Record<string, UnplayableEntry> = {};
      const remove: string[] = [];
      for (const it of marks) {
        const t = idx.byKey.get(it.id);
        if (it.deleted) {
          if (t && here[t.id] && here[t.id]!.at <= it.updatedAt) remove.push(t.id);
          delete st.marks[it.id];
        } else if (t) {
          const d = it.data as { reason?: string; code?: number };
          add[t.id] = { reason: d.reason || 'This song cannot play here.', ...(d.code !== undefined ? { code: d.code } : {}), at: it.updatedAt };
          st.marks[it.id] = it.updatedAt;
        }
      }
      await applyUnplayable(add, remove);
    }

    // playlist lists
    for (const it of items) {
      if (it.kind !== 'members') continue;
      if (it.deleted) {
        delete st.lists[it.id];
        delete st.pending[it.id];
        continue;
      }
      const remote = { at: it.updatedAt, keys: ((it.data as { keys?: unknown })?.keys as string[] | undefined)?.filter((k) => typeof k === 'string') ?? [] };
      const pl = await db.playlists.get(it.id);
      if (pl) await applyList(pl, remote, st, idx);
      else st.pending[it.id] = remote;
    }
  });
}

/**
 * Sealed records opened with K(sync). One this device cannot open (no key here, or sealed with another key) is left
 * out: with the key and a copy of its own, this device seals that copy again (Start over); else it stays locked here.
 * A plain record pulled while this device holds the key is sealed at the next push.
 */
async function openRemote(items: SyncItem[], st: State, idx: Index, keys: SyncKeys | undefined): Promise<SyncItem[]> {
  const out: SyncItem[] = [];
  for (const it of items) {
    const k = lockKey(it.kind, it.id);
    if (it.deleted || !isSealed(it.data)) {
      delete st.locked[k];
      if (keys && !it.deleted) st.reseal[k] = true;
      else delete st.reseal[k];
      out.push(it);
      continue;
    }
    const data = keys ? await openData(keys.key, it.kind, it.id, it.data) : undefined;
    if (data !== undefined) {
      delete st.locked[k];
      delete st.reseal[k];
      out.push({ ...it, data });
      continue;
    }
    if (keys && (await holdsCopy(it, st, idx))) {
      // this device keeps its copy and seals it with the key it holds; the list goes against the server's version
      delete st.locked[k];
      st.reseal[k] = true;
      if (it.kind === 'members') st.lists[it.id] = { at: it.updatedAt, keys: st.lists[it.id]?.keys ?? [] };
      continue;
    }
    st.locked[k] = it.updatedAt;
    delete st.reseal[k];
  }
  return out;
}

async function holdsCopy(it: SyncItem, st: State, idx: Index): Promise<boolean> {
  if (it.kind === 'track') return idx.byKey.has(it.id);
  if (it.kind === 'unplayable') return it.id in st.marks && idx.byKey.has(it.id);
  return Boolean(await db.playlists.get(it.id));
}

/** Records that changed here since they were last synced, songs first (other devices pull in this order). */
async function changes(st: State, keys: SyncKeys | undefined, now = Date.now()): Promise<SyncItem[]> {
  let idx = await localIndex(keys?.deviceId);
  // lists that arrived before their playlist did
  const waiting = Object.keys(st.pending);
  if (waiting.length) {
    const found = (await db.playlists.bulkGet(waiting)).filter((p): p is Playlist => Boolean(p));
    if (found.length) {
      await applying(async () => {
        for (const pl of found) await applyList(pl, st.pending[pl.id]!, st, idx);
      });
      idx = await localIndex(keys?.deviceId);
    }
  }
  // a record sealed on the server that this device cannot open is never pushed over; with the key, records the server
  // holds in plain go up sealed (songs and marks win by a newer time, so they are stamped now)
  const locked = (kind: string, id: string) => lockKey(kind, id) in st.locked;
  const resealDue = (kind: string, id: string) => Boolean(keys) && lockKey(kind, id) in st.reseal;
  const fits = (kind: keyof typeof SERVER_BYTES, json: string) => !keys || sealedSize(utf8.encode(json).length) <= SERVER_BYTES[kind] - 64;
  const out: SyncItem[] = [];
  for (const [key, t] of idx.byKey) {
    if (locked('track', key)) continue;
    const d = trackData(t);
    const reseal = resealDue('track', key);
    if (st.tracks[key] === dataHash(d) && !reseal) continue;
    const json = JSON.stringify(d);
    if (json.length > MAX_TRACK_BYTES || !fits('track', json)) continue;
    out.push({ kind: 'track', id: key, updatedAt: Math.max(1, t.updatedAt || 0, reseal ? now : 0), data: d });
  }
  for (const key of Object.keys(st.tracks)) {
    if (!idx.byKey.has(key) && !locked('track', key)) out.push({ kind: 'track', id: key, updatedAt: now, deleted: true });
  }

  const entries = await unplayableEntries(now);
  const marked = new Set<string>();
  for (const [id, e] of Object.entries(entries)) {
    const t = idx.byId.get(id);
    if (!t || !isSyncedTrack(t)) continue;
    const key = trackKey(t);
    marked.add(key);
    if (locked('unplayable', key)) continue;
    const reseal = resealDue('unplayable', key);
    if (st.marks[key] === e.at && !reseal) continue;
    const data = { reason: e.reason, ...(e.code !== undefined ? { code: e.code } : {}) };
    // sealed again: one ms newer than the server's copy (the mark's own time stays here)
    const at = reseal ? Math.max(e.at, (st.marks[key] ?? 0) + 1) : e.at;
    out.push({ kind: 'unplayable', id: key, updatedAt: at, data, localAt: e.at });
  }
  for (const [key, at] of Object.entries(st.marks)) {
    if (marked.has(key)) continue;
    // expired by itself, or the song is gone: nothing to tell; cleared here (it played after all): tell
    if (now - at >= UNPLAYABLE_TTL_MS || !idx.byKey.has(key)) delete st.marks[key];
    else if (!locked('unplayable', key)) out.push({ kind: 'unplayable', id: key, updatedAt: now, deleted: true });
  }

  const playlists = await db.playlists.toArray();
  for (const pl of playlists) {
    if (locked('members', pl.id)) continue;
    const list = wireMembers(pl.trackIds, idx.byId, keys?.deviceId);
    const base = st.lists[pl.id];
    if (base ? sameList(list, base.keys) && !resealDue('members', pl.id) : !list.length) continue;
    const json = JSON.stringify({ keys: list });
    if (json.length > MAX_LIST_BYTES || !fits('members', json)) continue;
    out.push({ kind: 'members', id: pl.id, updatedAt: Math.max(now, (base?.at ?? 0) + 1), base: base?.at ?? 0, data: { keys: list } });
  }
  const here = new Set(playlists.map((p) => p.id));
  for (const [id, base] of Object.entries(st.lists)) {
    if (!here.has(id) && !locked('members', id)) out.push({ kind: 'members', id, updatedAt: Math.max(now, base.at + 1), base: base.at, deleted: true });
  }
  // flags for records this device no longer has go (nothing to seal)
  for (const k of Object.keys(st.reseal)) {
    const [kind, id] = k.split('\u0000') as [string, string];
    if (kind === 'members' ? !here.has(id) && !(id in st.pending) : !idx.byKey.has(id)) delete st.reseal[k];
  }
  return out;
}

/** The record as it goes to the server: sealed with K(sync) while this device holds the key (data only). */
async function toWire(it: SyncItem, keys: SyncKeys | undefined): Promise<SyncItem> {
  const { localAt: _l, ...wire } = it;
  if (!keys || it.deleted) return wire;
  return { ...wire, data: await sealData(keys.key, it.kind, it.id, it.data) };
}

/** What the server now holds for a record it took. */
function record(st: State, it: SyncItem, sealed: boolean): void {
  if (sealed) delete st.reseal[lockKey(it.kind, it.id)];
  if (it.kind === 'track') {
    if (it.deleted) delete st.tracks[it.id];
    else st.tracks[it.id] = dataHash(it.data as TrackData);
  } else if (it.kind === 'unplayable') {
    if (it.deleted) delete st.marks[it.id];
    else st.marks[it.id] = it.localAt ?? it.updatedAt;
  } else if (it.deleted) delete st.lists[it.id];
  else st.lists[it.id] = { at: it.updatedAt, keys: (it.data as { keys: string[] }).keys };
}

let unsupported = false;

/**
 * One round for the signed-in user: pull, apply, push (again after the server kept a newer version). `keys`: this
 * device holds the Your devices key (records go sealed, '@' playlist entries for files).
 */
export async function syncItemsRound(userId: string, keys?: SyncKeys): Promise<ItemRound | undefined> {
  if (unsupported) return undefined;
  let st = await loadState(userId);
  const out: ItemRound = { pulled: 0, pushed: 0, refused: 0, locked: 0 };
  let idx: Index | undefined;
  // the key came (approved, a new key after Start over) or went: pull everything again (nothing is deleted) so this
  // device opens what it could not, seals what the server holds in plain, and learns which records it must not push
  if (keys?.keyId !== st.sealedWith) {
    st.cursor = 0;
    st.locked = {};
    st.reseal = {};
  }

  for (let page = 0; page < MAX_PAGES; page++) {
    let res: PullPage;
    try {
      res = await request<PullPage>('GET', `/api/sync/items?since=${st.cursor}&limit=${PAGE}`);
    } catch (err) {
      // an older server without item sync: the doc still syncs; songs stay on each device
      if (err instanceof ApiError && err.status === 404) {
        unsupported = true;
        return undefined;
      }
      throw err;
    }
    // the server dropped tombstones this device never saw (or it is not the server it knew): start over, keep everything
    if (res.reset) st = fresh(userId);
    if (res.items.length) await applyRemote(res.items, st, (idx ??= await localIndex(keys?.deviceId)), keys);
    out.pulled += res.items.length;
    st.cursor = res.cursor;
    await saveState(st);
    if (!res.more) break;
  }
  // everything was pulled with this key (or without one): what needs sealing is flagged in st.reseal
  st.sealedWith = keys?.keyId;

  for (let round = 0; round < 3; round++) {
    const todo = await changes(st, keys);
    if (!todo.length) break;
    let stale = 0;
    for (let i = 0; i < todo.length; i += PUSH_BATCH) {
      const batch = todo.slice(i, i + PUSH_BATCH);
      const wire = await Promise.all(batch.map((it) => toWire(it, keys)));
      const res = await request<PushResult>('POST', '/api/sync/items', { items: wire });
      const kept = new Set([...res.stale, ...(res.refused ?? [])].map((s) => `${s.kind}\u0000${s.id}`));
      for (const it of batch) if (!kept.has(`${it.kind}\u0000${it.id}`)) record(st, it, Boolean(keys));
      out.pushed += batch.length - kept.size;
      out.refused += res.refused?.length ?? 0;
      out.max = res.max ?? out.max;
      // nobody else wrote in between: this device has seen everything up to the new cursor
      if (res.before === st.cursor) st.cursor = res.cursor;
      if (res.stale.length) await applyRemote(res.stale, st, await localIndex(keys?.deviceId), keys);
      stale += res.stale.length;
      await saveState(st);
    }
    if (!stale) break;
  }
  out.locked = Object.keys(st.locked).length;
  await saveState(st);
  return out;
}

/** Watches songs and unplayable marks so a change here is pushed (play counts and pulled records do not count). */
export function watchItemChanges(onChange: () => void): () => void {
  const local = new Set(['playCount', 'lastPlayedAt']);
  const fire = () => {
    if (!applyingItems) onChange();
  };
  function created(): void {
    fire();
  }
  function updated(mods: object): void {
    if (Object.keys(mods).some((k) => !local.has(k))) fire();
  }
  function kvChanged(key: string): void {
    if (key === UNPLAYABLE_KEY) fire();
  }
  function kvUpdated(_mods: object, key: string): void {
    kvChanged(key);
  }
  db.tracks.hook('creating', created);
  db.tracks.hook('updating', updated);
  db.tracks.hook('deleting', created);
  db.kv.hook('creating', kvChanged);
  db.kv.hook('updating', kvUpdated);
  return () => {
    db.tracks.hook('creating').unsubscribe(created);
    db.tracks.hook('updating').unsubscribe(updated);
    db.tracks.hook('deleting').unsubscribe(created);
    db.kv.hook('creating').unsubscribe(kvChanged);
    db.kv.hook('updating').unsubscribe(kvUpdated);
  };
}

/** tests */
export function resetItemSyncSession(): void {
  unsupported = false;
}
