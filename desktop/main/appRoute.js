// Where a request for app://host-caster<path> goes (appProtocol.js). Kept apart from electron so the tests can run it.
// The routing is decided on the RAW path, the way the session's request gate (main.js, webRequest on
// app://host-caster/_remote/*) sees it: a path that only becomes /_remote/ or /_device/ once decoded
// (/_remote%2F<dev>/<song>, /%5Fremote/...) would skip that gate, so it is not found.
import { DEVICE_PREFIX } from './deviceMusic.js';
import { REMOTE_PREFIX } from './remoteStream.js';

/**
 * `rawPath` = url.pathname as it came (still percent-encoded). Returns {kind: 'device' | 'remote' | 'file', path}
 * (path decoded) or {kind: 'bad'} (undecodable: 400) or {kind: 'hidden'} (an encoded prefix: 404).
 */
export function appRoute(rawPath) {
  let path;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return { kind: 'bad' };
  }
  for (const [kind, prefix] of [
    ['device', DEVICE_PREFIX],
    ['remote', REMOTE_PREFIX],
  ]) {
    if (rawPath.startsWith(prefix)) return { kind, path };
    if (path.startsWith(prefix)) return { kind: 'hidden' };
  }
  return { kind: 'file', path };
}
