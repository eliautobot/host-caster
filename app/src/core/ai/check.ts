// Cheap checks of how this device reaches its local models (contract section 6): when the Brains, Voices or Speech
// to text page opens, and when a device that models run on comes online or goes offline. Each leaves a status
// (status.ts) through the provider's own route (route.ts); at most one check per provider every 15 s.
import { db } from '../db/db';
import { canRunOn, type ModelKind, type PlacedProvider } from './place';
import { checkRoute } from './route';

const EVERY_MS = 15_000;
const last = new Map<string, number>();

/** Checks the local providers of `list` (not more often than every 15 s each, unless `force`). */
export async function checkProviders(kind: ModelKind, list: PlacedProvider[], force = false): Promise<void> {
  const now = Date.now();
  const due = list.filter((p) => canRunOn(kind, p) && (force || now - (last.get(`${kind}:${p.id}`) ?? 0) > EVERY_MS));
  for (const p of due) last.set(`${kind}:${p.id}`, now);
  await Promise.all(due.map((p) => checkRoute(kind, p)));
}

const sttList = (): Promise<PlacedProvider[]> => db.sttProviders.toArray();

/** A device came online or went offline: the providers placed on it are checked again. */
export async function recheckDevice(deviceId: string): Promise<void> {
  const [brains, voices, stt] = await Promise.all([db.brains.toArray(), db.voices.toArray(), sttList()]);
  const on = (p: PlacedProvider) => p.runsOn?.deviceId === deviceId;
  await Promise.all([checkProviders('brain', brains.filter(on), true), checkProviders('voice', voices.filter(on), true), checkProviders('stt', stt.filter(on), true)]);
}

/** After this device joins its links: the providers placed on OTHER devices are checked once (Home's banner). */
export async function checkPlacedElsewhere(me: string): Promise<void> {
  const [brains, voices, stt] = await Promise.all([db.brains.toArray(), db.voices.toArray(), sttList()]);
  const away = (p: PlacedProvider) => Boolean(p.runsOn?.deviceId) && p.runsOn!.deviceId !== me;
  await Promise.all([checkProviders('brain', brains.filter(away)), checkProviders('voice', voices.filter(away)), checkProviders('stt', stt.filter(away))]);
}

/** @internal tests */
export function resetChecks(): void {
  last.clear();
}
