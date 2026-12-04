// Music folders on the computer ("Add a music folder", the app's src/core/library/device/desktop.ts). The person picks
// the folders (the system Music folder is suggested); the app lists the song files in them and plays them from where
// they are at app://host-caster/_device/<folder id>/<path>, with byte ranges for seeking. Only files with a song
// extension inside a picked folder are ever served. No Electron imports (unit tested with node --test).
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileInfo } from './fileInfo.js';

export const AUDIO_MIME = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.webm': 'audio/webm',
  '.weba': 'audio/webm',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.caf': 'audio/x-caf',
};
export const DEVICE_PREFIX = '/_device/';
const MAX_FILES = 50_000;
const MAX_DEPTH = 12;

export const folderId = (path) => createHash('sha256').update(resolve(path)).digest('hex').slice(0, 12);
const isAudio = (name) => Object.hasOwn(AUDIO_MIME, extname(name).toLowerCase());
/**
 * Music files of a kind no browser plays (Windows Media, Monkey's Audio, ...): not songs here, but counted, so the app
 * can say why a folder full of them shows no songs.
 */
export const UNSUPPORTED_AUDIO = new Set(['.wma', '.ape', '.mpc', '.wv', '.tta', '.dsf', '.dff', '.ra', '.rm', '.ac3', '.dts', '.amr', '.mka', '.mid', '.midi', '.kar']);
/** never the synchronous checks: on a network drive that is slow or gone they froze the whole app */
const isDir = async (p) => Boolean((await stat(p).catch(() => undefined))?.isDirectory());
/** file details read at once (a network drive answers each one slowly; the thread pool limits it further) */
const STATS_AT_ONCE = 16;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

/**
 * Song files under `root` (no hidden folders, no links followed): [{ rel ('/' separated), size, modifiedAt }].
 * A folder or file that cannot be read right now (no access, a network drive that does not answer) goes into
 * `problems` as { rel, code } ('' = the folder itself): what is under it is not known, which is not the same as gone.
 */
export async function walk(root, { maxFiles = MAX_FILES, maxDepth = MAX_DEPTH, problems = [], unsupported } = {}) {
  const out = [];
  const visit = async (dir, rel, depth) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      problems.push({ rel, code: err?.code ?? 'unreadable' });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    if (unsupported) {
      for (const e of entries) {
        const ext = extname(e.name).toLowerCase();
        if (e.isFile() && UNSUPPORTED_AUDIO.has(ext)) unsupported.set(ext, (unsupported.get(ext) ?? 0) + 1);
      }
    }
    const shown = entries.filter((e) => !e.name.startsWith('.') && (e.isDirectory() || (e.isFile() && isAudio(e.name))));
    // the files' details all at once (a few at a time), then everything in name order as before
    const files = shown.filter((e) => !e.isDirectory());
    const infos = new Map(
      (await mapLimit(files, STATS_AT_ONCE, (e) => stat(join(dir, e.name)).catch((err) => ({ err })))).map((info, i) => [files[i].name, info]),
    );
    for (const e of shown) {
      if (out.length >= maxFiles) return;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < maxDepth) await visit(join(dir, e.name), path, depth + 1);
        continue;
      }
      const info = infos.get(e.name);
      // gone between the listing and now: really gone; anything else: unknown
      if (info?.err) {
        if (info.err.code !== 'ENOENT') problems.push({ rel: path, code: info.err.code ?? 'unreadable', file: true });
      } else if (info) out.push({ rel: path, size: info.size, modifiedAt: Math.round(info.mtimeMs) });
    }
  };
  await visit(root, '', 0);
  return out;
}

/** "bytes=a-b" | "bytes=a-" | "bytes=-n" -> { start, end }; null = whole file; 'invalid' = outside the file (416) */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start;
  let end;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

/** A song file as an HTTP response, with byte ranges (seeking). The file's details are kept while it is being sent. */
export async function serveFile(request, file) {
  const info = await fileInfo.get(file);
  if (!info?.isFile()) return new Response('Not found', { status: 404 });
  const size = info.size;
  const range = parseRange(request.headers.get('range'), size);
  if (range === 'invalid') return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  const headers = {
    'content-type': AUDIO_MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'accept-ranges': 'bytes',
    'content-length': String(end - start + 1),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
  if (request.method === 'HEAD' || size === 0) return new Response(null, { status: range ? 206 : 200, headers });
  const stream = createReadStream(file, { start, end });
  fileInfo.open(file);
  stream.once('close', () => fileInfo.done(file));
  const body = Readable.toWeb(stream);
  return new Response(body, { status: range ? 206 : 200, headers });
}

/**
 * The music folders, kept in `file` (JSON). `pickFolder()` opens the system folder picker (null = cancelled);
 * `musicDir()` is the system Music folder.
 */
export function createDeviceMusic(file, { pickFolder, musicDir }) {
  let folders;
  const load = async () => {
    if (folders) return folders;
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      folders = Array.isArray(saved.folders) ? saved.folders.filter((f) => typeof f?.path === 'string').map((f) => ({ id: folderId(f.path), path: f.path })) : [];
    } catch {
      folders = [];
    }
    return folders;
  };
  const save = async () => {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify({ folders: folders.map(({ path }) => ({ path })) }, null, 2), { mode: 0o600 });
    await rename(tmp, file);
  };
  const suggested = async () => {
    const dir = musicDir();
    if (!dir || !(await isDir(dir))) return null;
    return (await load()).some((f) => f.id === folderId(dir)) ? null : dir;
  };
  const report = async () => {
    const files = [];
    const problems = [];
    // music files of kinds that do not play here, per folder ([{ folder, ext, count }])
    const unsupported = [];
    for (const f of await load()) {
      // a folder that is not there right now (a network drive, an unplugged disk): its songs are unknown, not gone
      if (!(await isDir(f.path))) {
        problems.push({ folder: f.id, rel: '', code: 'missing' });
        continue;
      }
      const p = [];
      const other = new Map();
      for (const s of await walk(f.path, { problems: p, unsupported: other })) files.push({ folder: f.id, ...s });
      for (const x of p) problems.push({ folder: f.id, ...x });
      for (const [ext, count] of other) unsupported.push({ folder: f.id, ext, count });
    }
    return { files, problems, unsupported };
  };

  return {
    folders: async () => (await load()).map((f) => ({ ...f })),
    suggested,
    /** `path` is accepted only when it is the suggested Music folder; anything else goes through the picker */
    async addFolder(path) {
      const suggestion = await suggested();
      const chosen = path && suggestion && resolve(path) === resolve(suggestion) ? suggestion : await pickFolder();
      if (!chosen || !(await isDir(chosen))) return null;
      const list = await load();
      const id = folderId(chosen);
      const have = list.find((f) => f.id === id);
      if (have) return { ...have };
      const f = { id, path: resolve(chosen) };
      list.push(f);
      await save();
      return { ...f };
    },
    async removeFolder(id) {
      const list = await load();
      folders = list.filter((f) => f.id !== id);
      await save();
    },
    /**
     * The folder moved (another drive, a new network path): the picker chooses where it is now and it takes the old
     * one's place in the list. The app then finds its songs at the new place and keeps them (likes, plays).
     */
    async relocateFolder(id) {
      const list = await load();
      const i = list.findIndex((f) => f.id === id);
      if (i < 0) return null;
      const chosen = await pickFolder();
      if (!chosen || !(await isDir(chosen))) return null;
      const f = { id: folderId(chosen), path: resolve(chosen) };
      // already in the list somewhere else: the old entry just goes
      if (list.some((x, j) => j !== i && x.id === f.id)) list.splice(i, 1);
      else list[i] = f;
      await save();
      return { ...f };
    },
    /** every song file in every folder: [{ folder (id), rel, size, modifiedAt }]; a folder that is not there is skipped */
    async scan() {
      return (await report()).files;
    },
    /** scan() plus what could not be read right now: { files, problems: [{ folder, rel ('' = all of it), code }] } */
    scanReport: report,
    /** app://host-caster/_device/<id>/<rel>: `path` is the decoded URL path */
    async serve(request, path) {
      const rest = path.slice(DEVICE_PREFIX.length);
      const slash = rest.indexOf('/');
      if (slash < 1) return new Response('Not found', { status: 404 });
      const root = (await load()).find((f) => f.id === rest.slice(0, slash));
      const rel = rest.slice(slash + 1);
      if (!root || !rel || !isAudio(rel)) return new Response('Not found', { status: 404 });
      const base = normalize(root.path);
      const target = normalize(join(base, ...rel.split('/')));
      if (!target.startsWith(base.endsWith(sep) ? base : base + sep)) return new Response('Not found', { status: 404 });
      if (rel.split('/').some((part) => part.startsWith('.'))) return new Response('Not found', { status: 404 });
      return serveFile(request, target);
    },
  };
}
