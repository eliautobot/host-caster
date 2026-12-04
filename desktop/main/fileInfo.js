// The details (size, kind) of the song files being sent right now (deviceMusic.js serveFile), kept while a body of the
// file is open and KEEP_MS after the last one closed: one song is asked for in several ranges (its first bytes ahead
// of time, the rest when it starts, a seek), and each look at a file on a network drive is a trip to that drive on the
// same few file threads the music folders' look uses. Anything else is looked at fresh. No Electron imports (unit
// tested with node --test).
import { stat as fsStat } from 'node:fs/promises';

export const KEEP_MS = 10_000;
const MAX_FILES = 32;

export function createFileInfo({ stat = fsStat, now = Date.now, keepMs = KEEP_MS, max = MAX_FILES } = {}) {
  /** path -> { info, open (bodies being sent), at (when the last one closed, or it was looked at) } */
  const files = new Map();
  const fresh = (e) => e.open > 0 || now() - e.at < keepMs;
  return {
    /** the file's details (fs.Stats), or undefined when it is not a file there */
    async get(path) {
      const have = files.get(path);
      if (have && fresh(have)) return have.info;
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile()) {
        files.delete(path);
        return info;
      }
      const e = files.get(path) ?? { open: 0 };
      e.info = info;
      e.at = now();
      files.delete(path);
      files.set(path, e);
      // the oldest that are not being sent go first
      for (const [k, v] of files) {
        if (files.size <= max) break;
        if (v.open === 0) files.delete(k);
      }
      return info;
    },
    /** a body of `path` is being sent (kept until done()) */
    open(path) {
      const e = files.get(path);
      if (e) e.open++;
    },
    done(path) {
      const e = files.get(path);
      if (!e) return;
      e.open = Math.max(0, e.open - 1);
      e.at = now();
    },
    /** files kept (tests) */
    get size() {
      return files.size;
    },
  };
}

/** the one deviceMusic.js uses */
export const fileInfo = createFileInfo();
