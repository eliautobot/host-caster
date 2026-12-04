// Your devices: whether THIS device is sending songs to another of the person's devices right now (serve.ts counts the
// song requests it answers; stream.ts reports the count here). Work that competes for the same disk, network drive and
// file threads should wait while it is, so the other device's next song does not wait behind it: the music folders'
// automatic look (core/library/device) checks isServingSongs() before it starts, or awaits whenNotServing().
// No imports: cheap to load from anywhere.

let count = 0;
/** when the last song request ended (0: none yet) */
let endedAt = 0;
const listeners = new Set<(serving: boolean) => void>();
const waiters = new Set<() => void>();

/** A song is being sent to another device right now (a song request is open, also the first bytes fetched ahead). */
export function isServingSongs(): boolean {
  return count > 0;
}

/** song requests being answered right now */
export function servingSongs(): number {
  return count;
}

/** How long nothing has been sent (ms): 0 while sending, Infinity when nothing was sent since the app started. */
export function servingQuietMs(now = Date.now()): number {
  if (count > 0) return 0;
  return endedAt ? Math.max(0, now - endedAt) : Infinity;
}

/** cb(true) when the first song starts being sent, cb(false) when the last one ended. Returns the unsubscribe. */
export function onServingChange(cb: (serving: boolean) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Resolves when no song is being sent (at once when none is); also when `signal` aborts. */
export function whenNotServing(signal?: AbortSignal): Promise<void> {
  if (count === 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      waiters.delete(done);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    waiters.add(done);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** @internal stream.ts: the serving side's count of open song requests (Server.onActive) */
export function setServingSongs(n: number, now = Date.now()): void {
  const next = Math.max(0, Math.floor(Number.isFinite(n) ? n : 0));
  const was = count > 0;
  if (count > 0 && next === 0) endedAt = now;
  count = next;
  const is = count > 0;
  if (was === is) return;
  for (const cb of [...listeners]) {
    try {
      cb(is);
    } catch {
      // a listener's problem
    }
  }
  if (!is) for (const w of [...waiters]) w();
}
