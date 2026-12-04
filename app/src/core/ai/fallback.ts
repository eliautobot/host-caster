// When the device a brain or voice runs on cannot be reached (a RouteError, not a model error), the provider's own
// fallback stands in for every device ("When Studio PC can't be reached", synced as fallbackId); without one the
// callers' usual fallback does (the scripted lines, this device's voice, typing). The status remembers it fell back.
import type { ModelKind } from './place';
import { isRouteError } from './route';
import { modelStatus, recordModelStatus } from './status';

/** The fallback id to try for provider `p` after `err`, or undefined (not a route failure, none set, itself). */
export function fallbackIdFor(p: { id: string; fallbackId?: string }, err: unknown): string | undefined {
  if (!isRouteError(err) || !p.fallbackId || p.fallbackId === p.id) return undefined;
  return p.fallbackId;
}

/** The status of provider `id` notes that a call fell back (Home and the card say what stood in). */
export function markFellBack(kind: ModelKind, id: string): void {
  const s = modelStatus(kind, id);
  if (s && !s.fellBack) recordModelStatus(kind, id, { ...s, fellBack: true });
}

/**
 * The first reason stays first: the device's error, then why its backup did not stand in ("Windows PC is offline;
 * Host-Caster AI is not on your plan"). The device's error object is kept (its class and code: the on-air notice's
 * Fix link still opens that device's model).
 */
export function keepFirstReason<E>(err: E, why: string): E {
  if (err instanceof Error && why && !err.message.includes(why)) err.message = `${err.message.replace(/[.\s]+$/, '')}; ${why}`;
  return err;
}

/** The backup was tried and failed too: the device's reason first, then the backup's. A cancel stays a cancel. */
export function backupFailed(err: unknown, backup: { name: string }, backupErr: unknown): unknown {
  if (backupErr instanceof Error && backupErr.name === 'AbortError') return backupErr;
  const why = backupErr instanceof Error ? backupErr.message : String(backupErr);
  return keepFirstReason(err, `${backup.name} did not answer either (${why.replace(/[.\s]+$/, '')})`);
}
