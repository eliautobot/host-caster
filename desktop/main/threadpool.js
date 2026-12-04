// The Electron main process does its file work on libuv's thread pool: the music folders' look (thousands of file
// checks on what may be a network drive), tag reads, and the song files the person's other devices play from this
// computer (app://host-caster/_device/). The pool has 4 threads unless UV_THREADPOOL_SIZE says otherwise, so a song
// another device asked for waited behind slow network checks. libuv reads the size once, when the pool first starts:
// main.js imports this module before anything else. A size already set in the environment is kept.
// No Electron imports (unit tested with node --test).

export const THREADPOOL_SIZE = 16;

/** Sets UV_THREADPOOL_SIZE in `env` unless it is set already; returns the size in effect (text, as env holds it). */
export function applyThreadpoolSize(env = process.env, size = THREADPOOL_SIZE) {
  if (!String(env.UV_THREADPOOL_SIZE ?? '').trim()) env.UV_THREADPOOL_SIZE = String(size);
  return env.UV_THREADPOOL_SIZE;
}

applyThreadpoolSize();
