// The download behind "Update now" (install.js): the release's file over https (http only on this computer, tests),
// redirects only to https, at most 600 MB, written into the update's temp folder, then its size and SHA-256 checked
// against the manifest on the file as written. A dropped connection is tried again by itself and goes on where it
// stopped. A wrong file never stays; a failure says why in plain words (REASONS).
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDownloadUrl } from './updates.js';

/** No release file of ours comes near this; a bigger one is refused before anything downloads. */
export const MAX_DOWNLOAD = 600 * 1024 * 1024;
const IDLE_MS = 60_000;
const MAX_REDIRECTS = 5;

/** Why an update did not install, in plain words (the page shows them; "Download instead" is always offered). */
export const REASONS = {
  no_method: 'This copy of Host-Caster updates from the download page.',
  no_checksum: "This release doesn't say how to check its file, so Host-Caster won't install it.",
  too_large: 'The file is larger than an update can be.',
  insecure: 'The download was sent to an address that is not secure.',
  http: "The download server didn't send the file.",
  interrupted: 'The download stopped before the end. Check your connection.',
  size: 'The downloaded file has the wrong size.',
  hash: "The downloaded file isn't the one this release published (its checksum differs).",
  disk: "The file couldn't be saved on this computer.",
  start: "The new version couldn't be started.",
  relaunch: 'The new version is in place: quit Host-Caster and open it again.',
  opener: "Your system's installer couldn't be opened.",
  busy: 'An update is already on its way.',
};

export class UpdateError extends Error {
  constructor(code, detail) {
    super(REASONS[code] ?? REASONS.start);
    this.code = code;
    if (detail) this.detail = String(detail).slice(0, 200);
  }
}

export async function sha256File(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

/** the waits between tries when the connection drops (a slow or busy network: one click is enough) */
const RETRY_DELAYS_MS = [2000, 5000, 10_000, 20_000, 30_000];

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new UpdateError('interrupted', 'cancelled'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(new UpdateError('interrupted', 'cancelled'))), { once: true });
  });

/**
 * GET, redirects only to https (http only on this computer, tests), never from https to http. By hand (Node's fetch),
 * or (`follow`, Electron's net.fetch: the browser's network stack, which works where Node's does not) followed by the
 * fetch and the final address checked. A server error is worth another try ('interrupted'); a missing file is not.
 */
async function request(url, fetchImpl, signal, headers, follow) {
  const answer = async (res, at) => {
    if (res.status >= 500 || res.status === 429) {
      await res.body?.cancel().catch(() => {});
      throw new UpdateError('interrupted', `HTTP ${res.status}`);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new UpdateError('http', `HTTP ${res.status}`);
    }
    if (res.url && res.url !== at && (!isDownloadUrl(res.url) || (url.startsWith('https:') && !res.url.startsWith('https:')))) {
      await res.body?.cancel().catch(() => {});
      throw new UpdateError('insecure');
    }
    return res;
  };
  if (follow) return answer(await fetchImpl(url, { redirect: 'follow', signal, cache: 'no-store', headers }), url);
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(at, { redirect: 'manual', signal, cache: 'no-store', headers });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const loc = res.headers.get('location');
      if (!loc) throw new UpdateError('http', `HTTP ${res.status} without a location`);
      const next = new URL(loc, at).toString();
      if (!isDownloadUrl(next) || (at.startsWith('https:') && !next.startsWith('https:'))) throw new UpdateError('insecure');
      at = next;
      continue;
    }
    return answer(res, at);
  }
  throw new UpdateError('http', 'too many redirects');
}

/**
 * One try: the bytes from `from` on (a Range request when some are on disk already) appended to `part`. A server that
 * ignores the range sends the whole file: it is written from the start. Resolves how many bytes `part` holds.
 */
async function fetchInto({ url, fetchImpl, follow, part, from, size, maxBytes, signal, idleMs, onProgress }) {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  signal?.addEventListener('abort', stop, { once: true });
  let idle = setTimeout(stop, idleMs);
  let fh;
  try {
    let res;
    try {
      res = await request(url, fetchImpl, ctrl.signal, from > 0 ? { Range: `bytes=${from}-` } : undefined, follow);
    } catch (err) {
      if (err instanceof UpdateError) throw err;
      throw new UpdateError('interrupted', err?.cause?.code ?? err?.message);
    }
    let start = 0;
    if (from > 0 && res.status === 206) {
      const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') ?? '');
      if (!m || Number(m[1]) !== from || (m[3] !== '*' && Number(m[3]) !== size)) {
        await res.body.cancel().catch(() => {});
        throw new UpdateError('interrupted', 'the server answered another part of the file');
      }
      start = from;
    }
    const announced = Number(res.headers.get('content-length'));
    if (announced && announced !== size - start) {
      await res.body.cancel().catch(() => {});
      throw new UpdateError(start === 0 && announced > maxBytes ? 'too_large' : 'size', `${announced} bytes announced`);
    }
    try {
      fh = await open(part, start ? 'a' : 'w');
    } catch (err) {
      await res.body.cancel().catch(() => {});
      throw new UpdateError('disk', err?.code);
    }
    let received = start;
    try {
      for await (const chunk of res.body) {
        received += chunk.length;
        if (received > size) throw new UpdateError('size', 'more bytes than the release says');
        try {
          await fh.write(chunk);
        } catch (err) {
          throw new UpdateError('disk', err?.code);
        }
        clearTimeout(idle);
        idle = setTimeout(stop, idleMs);
        onProgress?.(received, size);
      }
      await fh.sync();
    } catch (err) {
      if (err instanceof UpdateError) throw err;
      throw new UpdateError('interrupted', err?.cause?.code ?? err?.code ?? err?.message);
    } finally {
      await fh.close().catch(() => {});
    }
    if (received < size) throw new UpdateError('interrupted', `${received} of ${size} bytes`);
    return received;
  } finally {
    clearTimeout(idle);
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * Downloads the update's file into `dir` and checks it: the size while it comes in, then the size and SHA-256 of the
 * file as written (what will run). When the connection drops it tries again by itself (RETRY_DELAYS_MS) and goes on
 * from the bytes it has (a range request), so a slow or flaky network needs one click, not several. Resolves the
 * file's path; a failure in the end removes the partial file (keepPart: unless the download only stopped, so the next
 * try, also after a restart, goes on from there).
 * @param {{ url: string, sha256?: string, size?: number, dir: string, name: string, fetch?: typeof fetch,
 *   followRedirects?: boolean, onProgress?: (received: number, total: number) => void, onVerify?: () => void,
 *   onRetry?: (attempt: number, received: number, err: UpdateError) => void, retryDelaysMs?: number[],
 *   keepPart?: boolean, maxBytes?: number, signal?: AbortSignal, idleMs?: number }} opts
 */
export async function downloadUpdate(opts) {
  const { url, sha256, size, dir, name, onProgress, onVerify, signal, maxBytes = MAX_DOWNLOAD, idleMs = IDLE_MS } = opts;
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(size) || size <= 0) throw new UpdateError('no_checksum');
  if (size > maxBytes) throw new UpdateError('too_large');
  if (!isDownloadUrl(url)) throw new UpdateError('insecure');
  const file = join(dir, name);
  const part = `${file}.part`;
  try {
    let received = 0;
    try {
      await mkdir(dir, { recursive: true });
      // keepPart: what an earlier try left (a dropped connection, Host-Caster closed) goes on from where it stopped;
      // the SHA-256 at the end still checks every byte
      if (opts.keepPart) received = (await stat(part).catch(() => undefined))?.size ?? 0;
      if (received > size) received = 0;
      if (!received) await rm(part, { force: true });
    } catch (err) {
      throw new UpdateError('disk', err?.code);
    }
    if (received) onProgress?.(received, size);
    for (let attempt = 0; received < size; attempt++) {
      try {
        received = await fetchInto({ url, fetchImpl, follow: opts.followRedirects, part, from: received, size, maxBytes, signal, idleMs, onProgress });
      } catch (err) {
        if (!(err instanceof UpdateError) || err.code !== 'interrupted' || signal?.aborted || attempt >= delays.length) throw err;
        // what is on disk is good up to where it stopped: the next try asks for the rest
        received = (await stat(part).catch(() => undefined))?.size ?? 0;
        if (received > size) received = 0;
        opts.onRetry?.(attempt + 1, received, err);
        await sleep(delays[attempt], signal);
      }
    }
    onVerify?.();
    if ((await stat(part)).size !== size) throw new UpdateError('size');
    if ((await sha256File(part)) !== sha256) throw new UpdateError('hash');
    await rename(part, file);
    return file;
  } catch (err) {
    // keepPart: a download that only stopped keeps its bytes for the next try; a wrong file never stays
    if (!(opts.keepPart && err?.code === 'interrupted')) await rm(part, { force: true }).catch(() => {});
    throw err;
  }
}
