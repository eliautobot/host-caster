// The web app in a browser tab. A tab keeps running the version it opened with until it is reloaded, while the server
// moves on: (1) when the server runs a newer Host-Caster, "A new version is ready" offers Reload (UpdateNotice);
// (2) a screen whose files the new version replaced (a lazy chunk that is gone: vite:preloadError) reloads the page
// once instead of failing to open. The desktop and phone apps carry their own files and are left alone.
import { request } from '@/core/api/client';

/** "0.1.20" < "0.1.21" < "0.2.0"; anything unreadable counts as equal */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10));
  const pb = b.split('.').map((x) => Number.parseInt(x, 10));
  if ([...pa, ...pb].some((x) => !Number.isFinite(x))) return 0;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** the server's version when it is newer than this tab's, else undefined (also when it cannot be reached) */
export async function newerOnServer(current = __APP_VERSION__): Promise<string | undefined> {
  try {
    const h = await request<{ version?: string }>('GET', '/api/health', undefined, { timeoutMs: 8000 });
    return h?.version && compareVersions(h.version, current) > 0 ? h.version : undefined;
  } catch {
    return undefined;
  }
}

const RELOADED_KEY = 'hostcaster:reloaded-for-update';

/**
 * A screen's files are gone (the server was updated while this tab was open): reload once, at most once a minute, so
 * the tab picks up the new version instead of a screen that never opens.
 */
export function reloadOnStaleFiles(win: Window = window, now = () => Date.now()): void {
  win.addEventListener('vite:preloadError', (e) => {
    let last = 0;
    try {
      last = Number(win.sessionStorage.getItem(RELOADED_KEY)) || 0;
    } catch {
      // no session storage: still reload, the minute guard is only a guard
    }
    if (now() - last < 60_000) return;
    try {
      win.sessionStorage.setItem(RELOADED_KEY, String(now()));
    } catch {
      // ignore
    }
    e.preventDefault();
    win.location.reload();
  });
}
