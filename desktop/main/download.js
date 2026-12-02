// The download behind "Update now" (install.js): the release's file over https (http only on this computer, tests),
// redirects followed by hand and only to https, at most 600 MB, written into the update's temp folder, then its size and
// SHA-256 checked against the manifest on the file as written. A failure leaves nothing behind and says why in plain
// words (REASONS).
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

/** GET with redirects followed by hand: only to https (http only on this computer, tests), never from https to http. */
async function request(url, fetchImpl, signal) {
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(at, { redirect: 'manual', signal, cache: 'no-store' });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const loc = res.headers.get('location');
      if (!loc) throw new UpdateError('http', `HTTP ${res.status} without a location`);
      const next = new URL(loc, at).toString();
      if (!isDownloadUrl(next) || (at.startsWith('https:') && !next.startsWith('https:'))) throw new UpdateError('insecure');
      at = next;
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new UpdateError('http', `HTTP ${res.status}`);
    }
    return res;
  }
  throw new UpdateError('http', 'too many redirects');
}

/**
 * Downloads the update's file into `dir` and checks it: the size while it comes in, then the size and SHA-256 of the
 * file as written (what will run). Resolves the file's path; any failure removes the partial file.
 * @param {{ url: string, sha256?: string, size?: number, dir: string, name: string, fetch?: typeof fetch,
 *   onProgress?: (received: number, total: number) => void, onVerify?: () => void, maxBytes?: number,
 *   signal?: AbortSignal, idleMs?: number }} opts
 */
export async function downloadUpdate(opts) {
  const { url, sha256, size, dir, name, onProgress, onVerify, signal, maxBytes = MAX_DOWNLOAD, idleMs = IDLE_MS } = opts;
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(size) || size <= 0) throw new UpdateError('no_checksum');
  if (size > maxBytes) throw new UpdateError('too_large');
  if (!isDownloadUrl(url)) throw new UpdateError('insecure');
  const file = join(dir, name);
  const part = `${file}.part`;
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  signal?.addEventListener('abort', stop, { once: true });
  let idle = setTimeout(stop, idleMs);
  let fh;
  try {
    await mkdir(dir, { recursive: true });
    let res;
    try {
      res = await request(url, fetchImpl, ctrl.signal);
    } catch (err) {
      if (err instanceof UpdateError) throw err;
      throw new UpdateError('interrupted', err?.cause?.code ?? err?.message);
    }
    const announced = Number(res.headers.get('content-length'));
    if (announced && announced !== size) {
      await res.body.cancel().catch(() => {});
      throw new UpdateError(announced > maxBytes ? 'too_large' : 'size', `${announced} bytes announced`);
    }
    try {
      fh = await open(part, 'w');
    } catch (err) {
      await res.body.cancel().catch(() => {});
      throw new UpdateError('disk', err?.code);
    }
    let received = 0;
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
    onVerify?.();
    if ((await stat(part)).size !== size) throw new UpdateError('size');
    if ((await sha256File(part)) !== sha256) throw new UpdateError('hash');
    await rename(part, file);
    return file;
  } catch (err) {
    await rm(part, { force: true }).catch(() => {});
    throw err;
  } finally {
    clearTimeout(idle);
    signal?.removeEventListener('abort', stop);
  }
}
