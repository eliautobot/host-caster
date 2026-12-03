// A station's focus on this device (focus.ts): kept in kv `station:focus:<stationId>` until it is cleared (a restart
// keeps it), never synced. Changes are announced (the radio rebuilds what plays next, the UI shows the chips). Also the
// hosts' offer of the whole library ("it's not on this station, but it is in your library: want it?"), which waits for
// the listener's yes on the next turn or the chat's Yes button.
import { kvDelete, kvGet, kvSet } from '../db/kv';
import { createEmitter } from '../util/emitter';
import { withPick, withoutPick, type FocusPick, type StationFocus } from './focus';

const KEY = 'station:focus:';
/** an offer of the whole library waits this long for a yes */
const OFFER_TTL_MS = 15 * 60_000;

export interface FocusChange {
  stationId: string;
  focus?: StationFocus;
  /** set or cleared by the listener; ended = its songs were all gone (removed, their device offline) */
  why: 'set' | 'cleared' | 'ended';
  /** ended: the focus that ended */
  was?: StationFocus;
}

export interface FocusOffer {
  id: string;
  stationId: string;
  pick: FocusPick;
  /** the listener asked to add it ("also ..."), else it replaces the focus */
  add: boolean;
  at: number;
}

export type OfferOutcome = 'yes' | 'no' | 'gone';

const events = createEmitter<{ change: FocusChange; offer: { offer?: FocusOffer; outcome?: { id: string; is: OfferOutcome } } }>();

export const onFocusChange = (cb: (c: FocusChange) => void): (() => void) => events.on('change', cb);
export const onFocusOffer = (cb: (e: { offer?: FocusOffer; outcome?: { id: string; is: OfferOutcome } }) => void): (() => void) => events.on('offer', cb);

function valid(v: unknown): v is StationFocus {
  const f = v as StationFocus | undefined;
  return Boolean(
    f &&
      Array.isArray(f.picks) &&
      f.picks.length > 0 &&
      f.picks.every((p) => (p?.kind === 'artist' || p?.kind === 'album') && typeof p.name === 'string' && p.name.trim()),
  );
}

/** The station's focus and when it was set (undefined: it plays everything). */
export async function getFocusRecord(stationId: string): Promise<{ focus: StationFocus; at: number } | undefined> {
  try {
    const rec = await kvGet<StationFocus>(KEY + stationId);
    if (!rec || !valid(rec.value)) return undefined;
    return { focus: { picks: rec.value.picks, scope: rec.value.scope === 'library' ? 'library' : 'station' }, at: rec.updatedAt };
  } catch {
    return undefined;
  }
}

export const getFocus = async (stationId: string): Promise<StationFocus | undefined> => (await getFocusRecord(stationId))?.focus;

/** one change at a time: two quick picks both stay (each reads what the one before wrote) */
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}

/** Sets the station's focus; none (or no picks) clears it. */
export function setFocus(stationId: string, focus: StationFocus | undefined, why: FocusChange['why'] = focus ? 'set' : 'cleared'): Promise<void> {
  return serial(() => write(stationId, focus, why));
}

async function write(stationId: string, focus: StationFocus | undefined, why: FocusChange['why']): Promise<void> {
  const was = why === 'ended' ? await getFocus(stationId) : undefined;
  if (focus?.picks.length) await kvSet(KEY + stationId, { picks: focus.picks, scope: focus.scope });
  else await kvDelete(KEY + stationId);
  events.emit('change', { stationId, ...(focus?.picks.length ? { focus } : {}), why: focus?.picks.length ? 'set' : why, ...(was ? { was } : {}) });
}

export const clearFocus = (stationId: string, why: 'cleared' | 'ended' = 'cleared'): Promise<void> => setFocus(stationId, undefined, why);

/** Adds a pick (a chip); `scope` 'library' widens the whole focus to the library. */
export function addPick(stationId: string, pick: FocusPick, scope?: StationFocus['scope']): Promise<StationFocus> {
  return serial(async () => {
    const next = withPick(await getFocus(stationId), pick, scope);
    await write(stationId, next, 'set');
    return next;
  });
}

/** Takes a chip away; the last one gone = the station plays everything again. */
export function removePick(stationId: string, pick: FocusPick): Promise<StationFocus | undefined> {
  return serial(async () => {
    const next = withoutPick(await getFocus(stationId), pick);
    await write(stationId, next, next ? 'set' : 'cleared');
    return next;
  });
}

// ------------------------------------------------------------------------------------------------ the library offer

let offer: FocusOffer | undefined;
let seq = 0;

/** The hosts offered the whole library for `pick` (the station has none of it): waits for a yes. */
export function makeOffer(stationId: string, pick: FocusPick, add: boolean, now = Date.now()): FocusOffer {
  if (offer) events.emit('offer', { outcome: { id: offer.id, is: 'gone' } });
  offer = { id: `offer-${now}-${++seq}`, stationId, pick, add, at: now };
  events.emit('offer', { offer });
  return offer;
}

/** The offer still waiting for an answer (none after OFFER_TTL_MS). */
export function currentOffer(now = Date.now()): FocusOffer | undefined {
  if (offer && now - offer.at > OFFER_TTL_MS) dropOffer();
  return offer;
}

function dropOffer(is: OfferOutcome = 'gone'): void {
  if (!offer) return;
  const id = offer.id;
  offer = undefined;
  events.emit('offer', { outcome: { id, is } });
}

/** The listener said yes: the focus is set from the whole library. undefined: no such offer waiting (any more). */
export async function acceptOffer(id?: string, now = Date.now()): Promise<{ offer: FocusOffer; focus: StationFocus } | undefined> {
  const o = currentOffer(now);
  if (!o || (id && o.id !== id)) return undefined;
  offer = undefined;
  const focus = await serial(async () => {
    const f = o.add ? withPick(await getFocus(o.stationId), o.pick, 'library') : { picks: [o.pick], scope: 'library' as const };
    await write(o.stationId, f, 'set');
    return f;
  });
  events.emit('offer', { outcome: { id: o.id, is: 'yes' } });
  return { offer: o, focus };
}

/** The listener said no ('no'), or went on to something else ('gone'): the offer ends. */
export function declineOffer(id?: string, is: 'no' | 'gone' = 'no'): FocusOffer | undefined {
  const o = currentOffer();
  if (!o || (id && o.id !== id)) return undefined;
  dropOffer(is);
  return o;
}

/** tests */
export function resetFocusOffer(): void {
  offer = undefined;
}
